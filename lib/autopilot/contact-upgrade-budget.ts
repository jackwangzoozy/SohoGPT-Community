import { and, eq, gte, like } from "drizzle-orm";
import { schema, tenant, type TenantRepos } from "@/lib/tenancy";
import { CONTACT_CHAIN_VERSION } from "./contact-enrichment";

/** 有收件地址后的追加 actor 预算上限；单次预算至少 0.5，最多两笔最低预算。搜索 credit 单独门控。 */
export const CONTACT_UPGRADE_USD_CAP = 1;

/**
 * 每个任务「一天」最多让多少家线索进入付费找人/补邮箱（自然日，按服务器本地时区切）。
 *
 * 1129「找人优先」把找人从「有邮箱才升级」改成「拿邮箱的第一条路」，单条线索从约 $0.006
 * 涨到约 $0.05。原来只靠 `paidContactUpgrade` 的 80 分门槛压花费，门槛降到合格线之后，
 * 必须补一个按天结算的硬闸门，否则一次积压就能把当天预算打穿。
 *
 * 这里用「条数」而不是「美元」当闸门：单次预占记的是报价上限（最低 $0.5），比真实花费
 * 高一个量级，拿它累加成美元会虚高十倍、把正常量误判成超支。条数更诚实——
 * 300 条 × 约 $0.05 ≈ $15/天。要放量改环境变量 CONTACT_UPGRADE_DAILY_LOOKUPS，不要改这里。
 */
export const CONTACT_UPGRADE_DAILY_DEFAULT = 300;

/**
 * 日名额上限。**每次调用时读环境变量**，不在 import 时快照。
 *
 * 原因有两个：① 运维调参不用重启进程；② 测试里 `process.env` 的赋值语句写在静态 import
 *   之后（ESM 的 import 会被提前求值），import 时快照会永远读不到测试设的值 —— 于是
 *   「日名额 = 1」的用例拿着 300 在跑，看起来全绿，其实一条都没验到。
 */
export function contactUpgradeDailyCap(): number {
  const n = Number(process.env.CONTACT_UPGRADE_DAILY_LOOKUPS);
  return Number.isInteger(n) && n > 0 ? n : CONTACT_UPGRADE_DAILY_DEFAULT;
}

const budgetRunIdPrefix = (campaignId: string) => `contact-budget:${campaignId}:`;

function startOfToday(now: number) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 今天这个任务已经预占过哪些「家」——**唯一口径**（AGENTS §2：同一个数字只在一个地方算）。
 *
 * 展示（`contactUpgradeLookupsToday`）和原子预占（`claimContactUpgrade` 的锁内判断）
 * 都调它，只是后者把事务句柄传进来，保证「数一遍 + 占一个」在同一个临界区。
 *
 * 三个细节都是踩过的坑：
 *   - 排除条件放进 SQL（`channel = contact_budget` + `run_id` 前缀 + 今天），不再先拉 2000 行再在内存里筛
 *     —— 旧写法在超过 2000 行的任务上会少算，家数虚低 → 名额被打穿；
 *   - 只取 `customerId` 一列并去重，避免整行加载；
 *   - `createdAt` 是同日判断的依据（预占行每次续期都会刷新它，仍然属于今天）。
 */
export async function contactUpgradeHouseholds(
  userId: string,
  campaignId: string,
  now = Date.now(),
  tx?: Pick<TenantRepos, "leadSources">,
): Promise<Set<string>> {
  const repo = tx?.leadSources ?? tenant(userId).leadSources;
  const rows = await repo.list({
    where: and(
      eq(schema.leadSources.channel, "contact_budget"),
      gte(schema.leadSources.createdAt, new Date(startOfToday(now))),
      like(schema.leadSources.runId, `${budgetRunIdPrefix(campaignId)}%`),
    )!,
  });
  return new Set(rows.map((row) => row.customerId));
}

/** 今天这个任务已经放出去多少家（同一线索一行，日切后重新计）。只读，给面板与观测用。 */
export async function contactUpgradeLookupsToday(userId: string, campaignId: string, now = Date.now()) {
  return (await contactUpgradeHouseholds(userId, campaignId, now)).size;
}

/**
 * 预占结果。**为什么不能只返回 boolean**（2026-11-29 复核）：
 *
 * 以前只有 true/false，调用方把两种完全不同的情况写成同一条「失败」记录：
 *   - `daily_cap`：今天名额用完了 —— 明天还能做，是**待办**；
 *   - `company_cap` / `mail_locked`：这家的预算花完了 / 信已确认，今天明天都一样。
 *
 * 第一条被写成 `people_lookup` 的失败记录后，`nextPersonStep` 会把它当成「这一步做过了、
 * 没查到」，最后 `markDone` 收尾 —— 明天也不做了。这就是「把忙记成查不到」。
 */
export type UpgradeClaim =
  | { ok: true; reservedUsd: number }
  | { ok: false; reason: "no_job" | "mail_locked" | "company_cap" | "daily_cap" };

/**
 * 在任务行锁内预占，重启、并发调用或启动失败也不反复花掉同一笔机会。
 *
 * 两把锁缺一不可：
 *   1. `campaigns` 行 `FOR UPDATE`：日名额的「数一遍 + 占一个」必须串行。以前是锁外读
 *      （`contactUpgradeLookupsToday`）+ 内存 `dayLeft -= 1`，同一个任务并发跑两轮时
 *      各自读到同一个旧家数，一起放行、一起超上限。
 *   2. `campaign_jobs` 行 `FOR UPDATE`：每家公司 $1 的累加不能被并发覆盖（原本就有）。
 *
 * 「按家数」而不是「按次」：同一家第二次预占（第 8 步 profileUrls）只更新同一行、
 * 家数不变，所以不会被自己的第一阶段挤掉。
 */
export async function claimContactUpgrade(
  userId: string,
  campaignId: string,
  leadId: string,
  usd: number,
  opts: { now?: number } = {},
): Promise<UpgradeClaim> {
  if (!(usd > 0) || !Number.isFinite(usd)) return { ok: false, reason: "company_cap" };
  const now = opts.now ?? Date.now();
  return tenant(userId).atomic(async (s, tx) => {
    // ① 任务级闸门：先把这一行锁住，日名额的计数与落库在同一个临界区里完成
    const [campaign] = await tx
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.userId, userId), eq(schema.campaigns.id, campaignId))!)
      .for("update");
    if (!campaign) return { ok: false, reason: "no_job" };

    // ② 公司级闸门：任务行锁内累加，$1 封顶
    const rows = await tx.select({ id: schema.campaignJobs.id, emailId: schema.campaignJobs.emailId }).from(schema.campaignJobs).where(and(
      eq(schema.campaignJobs.userId, userId), eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.customerId, leadId),
    )).for("update");
    if (!rows.length) return { ok: false, reason: "no_job" };
    if (rows[0]!.emailId) {
      const mail = await s.emails.get(rows[0]!.emailId);
      if (!mail || mail.status !== "draft" || mail.deletedAt || mail.deliveryIssue || mail.manualApprovedAt || mail.scheduledAt) {
        return { ok: false, reason: "mail_locked" };
      }
    }
    const runId = `${budgetRunIdPrefix(campaignId)}${CONTACT_CHAIN_VERSION}`;
    const old = await s.leadSources.find(and(eq(schema.leadSources.customerId, leadId), eq(schema.leadSources.runId, runId))!);
    let used = 0;
    try { used = Math.max(0, Number(JSON.parse(old?.evidence || "{}").reservedUsd) || 0); } catch { /* 旧证据无预算 */ }
    if (used + usd > CONTACT_UPGRADE_USD_CAP + 1e-9) return { ok: false, reason: "company_cap" };

    // ③ 日名额：今天已经占过几「家」。同一家的第二笔不算新家（「按家数」的含义）
    //    口径与展示同一个函数（把事务句柄传进去，计数与落库在同一临界区）
    const claimedToday = await contactUpgradeHouseholds(userId, campaignId, now, s);
    if (!claimedToday.has(leadId) && claimedToday.size >= contactUpgradeDailyCap()) {
      return { ok: false, reason: "daily_cap" };
    }

    const reservedUsd = Math.round((used + usd) * 1e6) / 1e6;
    const evidence = JSON.stringify({ version: CONTACT_CHAIN_VERSION, campaignId, reservedUsd, capUsd: CONTACT_UPGRADE_USD_CAP });
    if (old) await s.leadSources.update(old.id, { evidence, createdAt: new Date(now) });
    else {
      await s.leadSources.insert({
        id: crypto.randomUUID(), customerId: leadId, runId, actorId: "", channel: "contact_budget",
        sourceUrl: "", evidence, fields: "[]", confidence: "high", createdAt: new Date(now),
      });
    }
    return { ok: true, reservedUsd };
  });
}
