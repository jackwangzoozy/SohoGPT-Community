import { holdDeliveryProblem } from "./email-resolution";
import { recoverQueuedDeliveries } from "./mail-queue";
/**
 * 后台引擎。跨租户的“扫描”（到期任务、运行中的托管、待发邮件、租约）直接用系统连接 db；
 * 针对某个用户的读写一律走 lib/tenancy（应用层 user_id 过滤 + RLS），与 API 路由同一套保护。
 */
import { db, schema } from "@/lib/db";
import { pollActorRuns } from "@/lib/actors/runs";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { tenant } from "@/lib/tenancy";
import { nextSendAt, startOfZonedDay } from "@/lib/autopilot/send-time";
import { sendEmailNow } from "@/lib/mail";
import { log } from "@/lib/logger";
import { runDueScheduledTasks } from "@/lib/scheduler";
import { syncDueInboxes } from "@/lib/inbox-sync";
import { addEvent } from "@/lib/autopilot/events";
import { draftPersonalized } from "@/lib/autopilot/pipeline";
import { runCampaigns } from "@/lib/autopilot/tick";
import { recoverAutoPausedMailboxes } from "@/lib/autopilot/mailbox-recovery";
import { refreshAvailability } from "@/lib/api-center/runtime";
import { autoVerifyPending } from "@/lib/api-center/auto-verify";
import { kickBatchDraftWorker } from "@/lib/batch-draft-queue";
import { kickBatchResearchWorkers } from "@/lib/batch-research-queue";

export { addEvent };

let started = false;
let running = false;
let recoverQueueOnStart = true;

/** 背调后用模型写开发信。同一地址已有草稿、已发或被拦截的信时不再生成。 */
export async function draftForLead(userId: string, leadId: string, campaignId = "") {
  const draft = await draftPersonalized(userId, leadId, campaignId, campaignId ? "autopilot" : "scheduled");
  return draft?.id ?? null;
}

/* ---------------- 单实例保证：数据库租约 ---------------- */

const LEASE = "engine";
const LEASE_MS = 60_000;
const holder = `${process.env.HOSTNAME || "local"}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;

/**
 * 抢占/续期租约：只有当前持有者或租约已过期时才能拿到。
 * 多个 worker（或 app 与 worker 同时误开）时，同一时刻只有一个能执行 tick。
 */
export async function acquireLease(name = LEASE, me = holder, ttlMs = LEASE_MS) {
  const expires = new Date(Date.now() + ttlMs);
  const rows = await db
    .insert(schema.workerLeases)
    .values({ name, holder: me, expiresAt: expires })
    .onConflictDoUpdate({
      target: schema.workerLeases.name,
      set: { holder: me, expiresAt: expires },
      setWhere: sql`${schema.workerLeases.holder} = ${me} or ${schema.workerLeases.expiresAt} < now()`,
    })
    .returning({ holder: schema.workerLeases.holder });
  return rows[0]?.holder === me;
}

export async function releaseLease(name = LEASE, me = holder) {
  await db
    .delete(schema.workerLeases)
    .where(and(eq(schema.workerLeases.name, name), eq(schema.workerLeases.holder, me)));
}

export async function tick() {
  if (running) return;
  running = true;
  try {
    if (!(await acquireLease())) return;
    // API管理中心：把「哪些供应商现在有可用账户」刷进进程内快照（每 tick 一次）。
    // 搜索层/采集层的 readiness 判断只读这个快照，不去连库 —— 否则会绕成循环依赖，
    // 而且每个 tick 几十次同步判断各查一次库会把吞吐拖垮。后台增删账户时会立即刷新一次，不必等 tick。
    await refreshAvailability().catch((e: unknown) => log.warn("api availability refresh failed", { err: String(e).slice(0, 160) }));
    // API管理中心：待验证的、以及额度周期已经重置的账户，系统自己去验一遍（只打免费接口，
    // 同一账户 30 分钟内不重复）。以前这些账户全靠管理员手动点「验证」，红点会一直挂着。
    await autoVerifyPending({ trigger: "tick" }).catch((e: unknown) => log.warn("api auto verify failed", { err: String(e).slice(0, 160) }));
    await recoverStuckSending();
    // 发件邮箱被退信健康线自动停用后，没人会把它打开（以前只能人工去设置页点恢复，
    // 一停就是整条发件队列跟着停）。够条件就在这里自动恢复，队列与任务下一轮自然续上。
    await recoverAutoPausedMailboxes().catch((e: unknown) => log.warn("mailbox recovery failed", { err: String(e).slice(0, 160) }));
    if (recoverQueueOnStart) { await recoverQueuedDeliveries(new Date(), true); recoverQueueOnStart = false; }
    await syncDueInboxes().catch((e: unknown) => log.error("inbox sync scan failed", e));
    await runDueScheduledTasks();
    await runCampaigns();
    await runMailQueue();
    // 动态 actor 采集：刷新运行中的任务，结束的自动导入（任务包 #5）
    await pollActorRuns().catch((e: unknown) => log.error("poll actor runs failed", e));
    /**
     * 批量起草服务端队列（0119）：故意不 await。
     * 单家起草要十几秒，若在这里等，会拖慢同一轮的发信队列与托管任务。
     * 内部自带防重入，下一次 tick 不会再叠一个 worker。
     */
    kickBatchDraftWorker();
    // 人工批量背调：遍历所有有活跃任务的租户，不阻塞发信 tick
    kickBatchResearchWorkers().catch(() => {});
  } catch (e) {
    log.error("engine tick failed", e);
  } finally {
    running = false;
  }
}

export const STUCK_SENDING_MS = 10 * 60_000;

/**
 * 队列自愈（任务 7）：进程在 SMTP 发送过程中崩溃/重启，邮件会永远停在 sending。
 * 超过 10 分钟仍是 sending 的标回 unknown——我们不知道对方是否收到，所以**不自动重发**，
 * 由用户核对发件箱后手动处理（unknown 不会被 runMailQueue 选中）。
 */
export async function recoverStuckSending(now = new Date()) {
  const cutoff = new Date(now.getTime() - STUCK_SENDING_MS);
  const rows = await db.select().from(schema.emails).where(and(eq(schema.emails.status, "sending"),
    lte(sql`coalesce(${schema.emails.sendingAt}, ${schema.emails.scheduledAt}, ${schema.emails.createdAt})`, cutoff.toISOString())));
  for (const mail of rows) await holdDeliveryProblem(mail.userId, mail.id, "unknown", "发送过程中断（超过 10 分钟未确认结果），请核对投递记录后处理");
  if (rows.length) log.info("recovered stuck sending emails", { count: rows.length });
  return rows.length;
}

/**
 * 补发到期的 queued 邮件（worker 重启后自然续上，不会漏发）。
 * 失败时：若还没真正连上 SMTP 发送（被禁止联系、超日限额、授权码缺失等），状态仍为 queued → 标 blocked 并写原因；
 *         若已尝试投递（sendEmailNow 已标 unknown）→ 保持 unknown，不覆盖、不重发，避免重复投递。
 */
export async function runMailQueue() {
  /**
   * 0127：这里不再调 `recoverQueuedDeliveries()`。
   *
   * 原来每一轮 tick（10 秒）都先重排一次到期队列，再发信 —— 顺序刚好错了：
   * 重排把「已经到点」的信按收件人当地窗口往后推，`runMailQueue` 随后就再也找不到到期项。
   * 结果是一条永远在跑、却永远发不出去的队列：2026-12-01 实测 185 封待发、连续三天一封未发，
   * 最早的一封在 18:06 到点后被推到 18:20，如此循环。
   *
   * 现在到期就发（窗口对齐只发生在排期那一刻，见 lib/mail-pacing.ts），
   * 重排只在进程启动时做一次（下面 tick 里的 recoverQueueOnStart），用来防止重启后一口气倾泻；
   * 发送节奏仍然由 sendEmailNow 的同邮箱 2~15 分钟间隔与日配额闸门保证。
   */
  const due = await db
    .select()
    .from(schema.emails)
    .where(and(eq(schema.emails.status, "queued"), lte(schema.emails.scheduledAt, new Date())))
    .orderBy(asc(schema.emails.scheduledAt))
    .limit(200);

  const groups = new Map<string, typeof due>();
  for (const m of due) {
    const key = `${m.userId}:${m.smtpId}`;
    const group = groups.get(key) ?? [];
    group.push(m); groups.set(key, group);
  }
  await Promise.all([...groups.values()].map(async group => {
    for (const m of group) {
      try {
        await sendEmailNow(m.userId, m.id);
        break;
      } catch (e) {
        const fresh = await tenant(m.userId).emails.get(m.id);
        if (!fresh || fresh.status !== "queued") continue;
        const status = (e as { status?: number }).status;
        if (status === 425) break;
        if (status === 429) {
          const me = await tenant(m.userId).me();
          const people = await tenant(m.userId).customers.list({ limit: 400 });
          const lead = people.find(c => c.email.toLowerCase() === m.to.toLowerCase());
          const tomorrow = new Date(startOfZonedDay(new Date(), me?.timezone).getTime() + 26 * 60 * 60_000);
          const at = nextSendAt(lead?.country || "", tomorrow, "balanced", { timezone: lead?.timezone });
          await tenant(m.userId).emails.updateWhere(
            and(eq(schema.emails.id, m.id), eq(schema.emails.status, "queued"))!,
            { scheduledAt: at, error: "已达今日上限，顺延到下一个发送窗口" },
          );
          continue;
        }
        await holdDeliveryProblem(m.userId, m.id, "blocked", (e as Error).message);
      }
    }
  }));
}

/**
 * 是否在当前进程内启动 worker：
 * - WORKER_MODE=inline：在 Next.js 进程里跑（本地默认，保持 npm start 原有行为）
 * - WORKER_MODE=off：不跑（docker compose 的 app 服务；由独立 worker 服务负责）
 */
export function inlineWorkerEnabled() {
  return (process.env.WORKER_MODE || "inline") === "inline";
}

export function startEngine(intervalMs = 10_000) {
  if (started) return () => {};
  started = true;
  const t = setInterval(() => {
    void tick();
  }, intervalMs);
  if (typeof t.unref === "function") t.unref();
  void tick();
  log.info("engine started", { holder });
  return () => {
    clearInterval(t);
    started = false;
    recoverQueueOnStart = true;
  };
}
