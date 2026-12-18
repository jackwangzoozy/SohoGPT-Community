/**
 * 批量起草服务端队列（0119）。
 *
 * ## 为什么要有这个文件
 *
 * 原来的批量起草是浏览器 `for` 循环：一家一家调 `/api/drafts`，每家最多轮询 8 次 × 2 秒。
 * 后端单家要跑「抓官网 → 必要时 Apify 补查」，而前端 16 秒就放弃，于是任务停在「处理中」，
 * 必须人工反复点「继续处理」；关掉页面任务就停住。
 *
 * 实测（2026-11-27）20 多家客户从启动到拿到结果都是 3417～3445 秒，但 Apify 平台本身
 * 平均只跑 57.4 秒 —— 那 57 分钟里根本没有人推进。所以瓶颈是调度方式，不是平台速度。
 *
 * ## 现在的分工
 *
 * - 浏览器：建任务、看进度、点停止。
 * - 本文件：把任务拆成逐客户条目，挂在 `lib/engine.ts` 的 tick 上推进。
 * - `batchDraftCustomer()`：仍然是唯一真正干活的地方，这里不重复任何业务判断。
 *
 * `kickBatchDraftWorker()` 故意不 await：`tick()` 里还排着发信队列、托管任务，
 * 起草单家要十几秒，不能把整个 tick 卡住。
 */
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import { db, schema } from "./db";
import { tenant } from "./tenancy";
import { batchDraftCustomer } from "./customer-batch-draft";
import { CUSTOMER_AUTO_MODE, type CustomerResearchMode } from "./customer-research-types";
import { excludedMailboxReason } from "./email-kind";
import { addressTaken } from "./autopilot/pipeline";
import { isSuppressed } from "./mail";
import { log } from "./logger";
import type { completeChat } from "./ai";

/** 单批同时推进几家。名录模式一家约 5～15 秒，2 家并发不会把一轮拉得太长。 */
const ROUND_SIZE = 2;
/** 一次 worker 唤醒最多跑几批，跑完让位给 tick 里的其它任务（发信队列优先）。 */
const ROUNDS = 3;
/**
 * 刚插入的条目要能立刻被捡起；等过一轮还在 pending 的（平台搜索没回来）要隔一会儿再问，
 * 否则每 10 秒一次 tick 都会拿同一家去敲平台。
 *
 * 做法是插入时把 updatedAt 往前拨 60 秒（等于「早就该处理了」），被处理过但仍 pending 的
 * 更新成当前时间，于是自然落进 15 秒的冷却窗口。这样不用给表加 attempts 列。
 */
const NEW_ITEM_BACKDATE_MS = 60_000;
const RETRY_COOLDOWN_MS = 15_000;

let draining = false;

export type BatchDraftJobRow = typeof schema.batchDraftJobs.$inferSelect;
export type BatchDraftItemRow = typeof schema.batchDraftItems.$inferSelect;

export type BatchDraftJobView = {
  id: string;
  companyId: string;
  researchMode: string;
  status: string;
  createdAt: string;
  total: number;
  counts: { pending: number; drafted: number; skipped: number; failed: number };
  items: { customerId: string; status: string; reason: string; mailId: string; researchOutcome: string }[];
};

/**
 * 建任务。入队前先做一次**免费**预筛（不查 MX、不抓网页、不调模型）：
 * 没邮箱、禁止联系、同品牌已写过、用户已判「不是目标」的，直接不进队列。
 *
 * 这些条件在 `batchDraftCustomer()` 里还会再检一次 —— 这里提前剔掉只是为了让进度总数诚实，
 * 不让用户看着「100 家」实际只有 30 家能跑。
 */
export async function createBatchDraftJob(
  userId: string,
  companyId: string,
  customerIds: string[],
  researchMode: CustomerResearchMode = CUSTOMER_AUTO_MODE,
  budgetCapUsd = 0,
  opts: { kick?: boolean } = {},
) {
  const t = tenant(userId);
  if (!(await t.companies.get(companyId))) throw new Error("品牌不存在");

  const wanted = [...new Set(customerIds.filter(Boolean))];
  const accepted: string[] = [];
  let rejected = 0;
  for (const customerId of wanted) {
    const lead = await t.customers.get(customerId);
    if (!lead) { rejected++; continue; }
    const link = await t.customerCompanyLinks.find(and(
      eq(schema.customerCompanyLinks.companyId, companyId),
      eq(schema.customerCompanyLinks.customerId, customerId),
    )!);
    if (!link) { rejected++; continue; }
    if (!lead.email.trim()) { rejected++; continue; }
    if (lead.qualifiedBy === "user_reject") { rejected++; continue; }
    if (excludedMailboxReason(lead.email)) { rejected++; continue; }
    if (await isSuppressed(userId, lead.email)) { rejected++; continue; }
    if (await addressTaken(userId, lead.email, companyId)) { rejected++; continue; }
    accepted.push(customerId);
  }
  if (!accepted.length) return { jobId: "", total: 0, rejected };

  const now = new Date();
  const jobId = crypto.randomUUID();
  await t.atomic(async (s) => {
    await s.batchDraftJobs.insert({
      id: jobId, companyId, researchMode, status: "running",
      budgetCapUsd: Number.isFinite(budgetCapUsd) && budgetCapUsd > 0 ? budgetCapUsd : 0,
      createdAt: now, updatedAt: now,
    });
    for (const customerId of accepted) {
      await s.batchDraftItems.insert({
        id: crypto.randomUUID(), jobId, customerId,
        status: "pending", reason: "", mailId: "", researchOutcome: "",
        updatedAt: new Date(now.getTime() - NEW_ITEM_BACKDATE_MS),
      });
    }
  });
  // `opts.kick` 只给测试用：测试要自己注入桩模型、自己决定什么时候推进，
  // 建任务后立刻在后台跑一遍会把「谁先领走这一家」变成随机。
  if (opts.kick !== false) kickBatchDraftWorker();
  return { jobId, total: accepted.length, rejected };
}

/** 进度查询。只返回当前账号自己的任务。 */
export async function batchDraftJobView(userId: string, jobId: string): Promise<BatchDraftJobView | null> {
  const t = tenant(userId);
  const job = await t.batchDraftJobs.get(jobId);
  if (!job || job.userId !== userId) return null;
  const items = await t.batchDraftItems.list({ where: eq(schema.batchDraftItems.jobId, jobId) });
  const counts = { pending: 0, drafted: 0, skipped: 0, failed: 0 };
  for (const item of items) {
    if (item.status in counts) counts[item.status as keyof typeof counts]++;
  }
  return {
    id: job.id, companyId: job.companyId, researchMode: job.researchMode, status: job.status,
    createdAt: job.createdAt.toISOString(), total: items.length, counts,
    items: items.map((i) => ({ customerId: i.customerId, status: i.status, reason: i.reason, mailId: i.mailId, researchOutcome: i.researchOutcome })),
  };
}

/** 页面刷新后找回最近一个还没跑完的任务，避免用户以为任务丢了又点一次（会重复花钱）。 */
export async function latestOpenBatchDraftJob(userId: string, companyId: string) {
  const t = tenant(userId);
  const rows = await t.batchDraftJobs.list({ where: eq(schema.batchDraftJobs.companyId, companyId) });
  const open = rows.filter((r) => r.status === "running").sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  if (!open.length) return null;
  return batchDraftJobView(userId, open[0]!.id);
}

/** 停止：只改任务状态。已经启动的平台搜索按原规则保留，不重复也不退款。 */
export async function stopBatchDraftJob(userId: string, jobId: string) {
  const t = tenant(userId);
  const job = await t.batchDraftJobs.get(jobId);
  if (!job || job.userId !== userId) return false;
  if (job.status === "running") await t.batchDraftJobs.update(jobId, { status: "stopped", updatedAt: new Date() });
  return true;
}

/** tick 每轮调用；不 await，不阻塞发信队列。 */
export function kickBatchDraftWorker() {
  if (draining) return;
  draining = true;
  void drainBatchDraftJobs()
    .catch((e: unknown) => log.warn("batch draft worker failed", { err: String(e).slice(0, 200) }))
    .finally(() => { draining = false; });
}

/**
 * 推进所有 running 任务。跨租户扫描用系统连接（只读任务表），
 * 落到具体用户仍走 tenant()，与 API 路由同一套 user_id 过滤。
 *
 * `opts.complete` / `opts.jobId` 只给测试用：注入桩模型、把推进限定在本次任务，
 * 避免同一进程里其它测试遗留的 running 任务被一起推进。生产调用不传。
 */
export async function drainBatchDraftJobs(opts: { complete?: typeof completeChat; jobId?: string } = {}) {
  const complete = opts.complete;
  for (let round = 0; round < ROUNDS; round++) {
    const jobs = await db.select().from(schema.batchDraftJobs)
      .where(opts.jobId
        ? and(eq(schema.batchDraftJobs.status, "running"), eq(schema.batchDraftJobs.id, opts.jobId))
        : eq(schema.batchDraftJobs.status, "running"))
      .limit(5);
    if (!jobs.length) return;

    let progressed = false;
    for (const job of jobs) {
      const ready = new Date(Date.now() - RETRY_COOLDOWN_MS);
      const items = await db.select().from(schema.batchDraftItems)
        .where(and(
          eq(schema.batchDraftItems.jobId, job.id),
          eq(schema.batchDraftItems.status, "pending"),
          lte(schema.batchDraftItems.updatedAt, ready),
        ))
        .orderBy(asc(schema.batchDraftItems.updatedAt))
        .limit(ROUND_SIZE);

      if (!items.length) {
        // 没有可跑的条目：要么全跑完了，要么剩下的都在冷却窗口里等平台结果。
        const left = await db.select({ id: schema.batchDraftItems.id }).from(schema.batchDraftItems)
          .where(and(eq(schema.batchDraftItems.jobId, job.id), eq(schema.batchDraftItems.status, "pending")))
          .limit(1);
        if (!left.length) {
          await db.update(schema.batchDraftJobs)
            .set({ status: "done", updatedAt: new Date() })
            .where(and(eq(schema.batchDraftJobs.id, job.id), eq(schema.batchDraftJobs.status, "running")));
        }
        continue;
      }

      await Promise.all(items.map((item) => runBatchDraftItem(job, item, ready, complete)));
      progressed = true;
    }
    if (!progressed) return;
  }
}

/**
 * 推进一家客户。
 *
 * 先做一次**原子领活**（把 updatedAt 从「可捡起」改成「刚刚有人在做」），拿不到就直接退出。
 * 没有这一步时，引擎 tick 的唤醒和建任务后的即时唤醒会同时抓到同一家：
 * 两边都去 `draftPersonalized`，先写的那边把客户归属抢走，后到的那边就拿到
 * 「另一个品牌刚刚拿到这个客户」，然后把刚生成的草稿条目覆盖成 skipped —— 明明写成了却报没写。
 */
async function runBatchDraftItem(job: BatchDraftJobRow, item: BatchDraftItemRow, ready: Date, complete?: typeof completeChat) {
  const t = tenant(job.userId);
  const now = new Date();
  const leased = await t.batchDraftItems.updateWhere(and(
    eq(schema.batchDraftItems.id, item.id),
    eq(schema.batchDraftItems.status, "pending"),
    lte(schema.batchDraftItems.updatedAt, ready),
  )!, { updatedAt: now });
  if (!leased) return;
  try {
    // 用户可能刚刚点了停止，也可能这一家已经被别的路径写过了。
    const fresh = await t.batchDraftJobs.get(job.id);
    if (!fresh || fresh.status !== "running") return;

    const r = await batchDraftCustomer(job.userId, item.customerId, job.companyId, complete, {
      researchMode: job.researchMode as CustomerResearchMode,
    });
    // pending = 平台搜索还没回来：保持 pending，并把时间戳推到当前，进入冷却窗口等下一轮。
    await t.batchDraftItems.update(item.id, {
      status: r.status === "pending" ? "pending" : r.status,
      reason: String(r.reason || "").slice(0, 500),
      mailId: r.id || "",
      researchOutcome: r.research?.outcome || "",
      updatedAt: now,
    });
  } catch (e) {
    await t.batchDraftItems.update(item.id, {
      status: "failed",
      reason: `队列执行失败：${e instanceof Error ? e.message : "未知错误"}`.slice(0, 500),
      updatedAt: now,
    });
  }
}
