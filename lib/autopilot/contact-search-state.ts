import { and, desc, eq, inArray } from "drizzle-orm";
import { schema, tenant, type TenantRepos } from "@/lib/tenancy";
import { contactAttemptAllowed, type ContactAttempt } from "./contact-enrichment";

type StoredAttempt = ContactAttempt & { token: string };
function parse(evidence: string): StoredAttempt[] {
  try { const value = JSON.parse(evidence); return Array.isArray(value.attempts) ? value.attempts : []; } catch { return []; }
}
const runKey = (campaignId: string, key: string) => `contact-search:${campaignId}:${key}`;

/**
 * 读这个任务下每家的查询尝试。
 *
 * `since` 是「继续补这批」的水位线（`email_retry` 事件时间）：**只认这之后的尝试**。
 * 不加这个过滤的话，用户点了重开也没用 —— 同一个 key 上那 3 条旧 error 会让
 * `contactAttemptAllowed()` 永远返回 false（3 次用完），于是一条新查询都发不出去。
 * 不传 `since` 就是全部历史（看板、诊断用）。
 */
export async function readContactAttempts(t: TenantRepos, campaignId: string, ids: string[], since = 0) {
  const out = new Map<string, ContactAttempt[]>();
  if (!ids.length) return out;
  const rows = await t.leadSources.list({ where: and(inArray(schema.leadSources.customerId, ids), eq(schema.leadSources.channel, "contact_search"))! });
  for (const row of rows) {
    if (!row.runId.startsWith(`contact-search:${campaignId}:`)) continue;
    const attempts = parse(row.evidence).filter((a) => a.at >= since);
    if (attempts.length) out.set(row.customerId, [...(out.get(row.customerId) || []), ...attempts]);
  }
  return out;
}

/** 查询前在任务行锁内占一次；网络超时或进程中断也按失败冷却，不会每 tick 重放。 */
export async function claimContactSearch(userId: string, campaignId: string, leadId: string, key: string, now = Date.now(), since = 0) {
  return tenant(userId).atomic(async (s, tx) => {
    const jobs = await tx.select({ id: schema.campaignJobs.id, emailId: schema.campaignJobs.emailId }).from(schema.campaignJobs).where(and(eq(schema.campaignJobs.userId, userId), eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.customerId, leadId))).for("update");
    if (!jobs.length) return "";
    if (jobs[0]!.emailId) {
      const mail = await s.emails.get(jobs[0]!.emailId);
      if (!mail || mail.status !== "draft" || mail.manualApprovedAt || mail.scheduledAt || mail.deletedAt || mail.deliveryIssue) return "";
    }
    const runId = runKey(campaignId, key);
    const old = await s.leadSources.find(and(eq(schema.leadSources.customerId, leadId), eq(schema.leadSources.runId, runId))!);
    // 同上：只认水位线之后的尝试，否则「继续补这批」解不开那 3 次旧失败
    const attempts = parse(old?.evidence || "{}").filter((a) => a.at >= since);
    if (!contactAttemptAllowed(key, attempts, now)) return "";
    const token = crypto.randomUUID();
    const evidence = JSON.stringify({ attempts: [...attempts, { key, at: now, outcome: "error", token, pending: true }] });
    if (old) await s.leadSources.update(old.id, { evidence, createdAt: new Date(now) });
    else await s.leadSources.insert({ id: crypto.randomUUID(), customerId: leadId, runId, channel: "contact_search", actorId: "", sourceUrl: "", evidence, fields: "[]", confidence: "high", createdAt: new Date(now) });
    return token;
  });
}

export async function finishContactSearch(t: TenantRepos, campaignId: string, leadId: string, key: string, token: string, outcome: ContactAttempt["outcome"]) {
  const old = await t.leadSources.find(and(eq(schema.leadSources.customerId, leadId), eq(schema.leadSources.runId, runKey(campaignId, key)))!);
  if (!old) return;
  const attempts = parse(old.evidence);
  const last = attempts.at(-1);
  if (!last || last.token !== token) return;
  last.outcome = outcome;
  last.pending = false;
  await t.leadSources.updateWhere(and(eq(schema.leadSources.id, old.id), eq(schema.leadSources.evidence, old.evidence))!, { evidence: JSON.stringify({ attempts }) });
}

/**
 * 「服务故障挂起」的记录键。**和「查不到」分开**：查不到是业务结论（写 no_email），
 * 挂起只是「这次没问成」，明天/人工还能接着来。所以它单独占一个 run_id，
 * 不混进 `attempts` 数组（那数组的语义是「这次查询的结果」，不是「以后别查了」）。
 */
const holdRunId = (campaignId: string) => `contact-hold:${campaignId}`;

export type ContactHold = { key: string; reason: string; at: number };

/** 这个任务下已经挂起的线索。key 变了（换邮箱/姓名/官网）或点了「继续补这批」都不算数。 */
export async function readContactHolds(t: TenantRepos, campaignId: string): Promise<Map<string, ContactHold>> {
  /**
   * 用户点过「继续补这批」（`email_retry` 事件）之后，之前写的挂起记录一律作废 ——
   * 否则重开只会把 job 改回 need_contact，详情页/`judge`/`backlogFor` 仍按挂起算，
   * 三处数字继续打架。这条规则只写在这里，所有调用方自动一致。
   */
  const [retry] = await t.campaignEvents.list({
    where: and(eq(schema.campaignEvents.campaignId, campaignId), eq(schema.campaignEvents.type, "email_retry"))!,
    orderBy: desc(schema.campaignEvents.createdAt),
    limit: 1,
  });
  const since = retry ? new Date(retry.createdAt).getTime() : 0;
  const rows = await t.leadSources.list({ where: eq(schema.leadSources.runId, holdRunId(campaignId)) });
  const out = new Map<string, ContactHold>();
  for (const row of rows) {
    const at = new Date(row.createdAt).getTime();
    if (at < since) continue;
    try {
      const e = JSON.parse(row.evidence) as { key?: string; reason?: string };
      out.set(row.customerId, { key: String(e.key || ""), reason: String(e.reason || ""), at });
    } catch { /* 坏证据当没有 */ }
  }
  return out;
}

/** 记一条挂起（幂等：并发两个 tick 都判该挂起时不会插两条）。 */
export async function holdContactLookup(t: TenantRepos, campaignId: string, leadId: string, key: string, reason: string) {
  const runId = holdRunId(campaignId);
  const evidence = JSON.stringify({ key, reason, at: Date.now() });
  const old = await t.leadSources.find(and(eq(schema.leadSources.customerId, leadId), eq(schema.leadSources.runId, runId))!);
  if (old) {
    await t.leadSources.update(old.id, { evidence, createdAt: new Date() });
    return;
  }
  try {
    await t.leadSources.insert({ id: crypto.randomUUID(), customerId: leadId, runId, actorId: "", channel: "contact_search", sourceUrl: "", evidence, fields: "[]", confidence: "low", createdAt: new Date() });
  } catch { /* 唯一键撞上 = 已经有人写过，等价于挂起成功 */ }
}
