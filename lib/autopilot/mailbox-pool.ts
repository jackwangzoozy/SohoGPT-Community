import { hasDeliveryAttempt } from "../email-queries";
import { tsParam } from "../sql-time";
import { mailboxLimit, mailSafetyConfig } from "../mail-safety";
/**
 * 邮箱池轮发：一个托管任务绑一组发信邮箱。每封信挑“今天还有余量、已用最少”的那个，
 * 停用（退信/失败过多）的不再分配。没配池子时退回 campaigns.smtpId 单邮箱。
 */
import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import { tenant, type TenantRepos } from "@/lib/tenancy";
import { mailboxUsedToday } from "@/lib/send-gate";
import { jsonStringList } from "./budget";

export function poolIds(c: { smtpIds?: string | null; smtpId?: string | null }) {
  const ids = jsonStringList(c.smtpIds ?? "[]");
  const list = ids.length ? ids : c.smtpId ? [c.smtpId] : [];
  return [...new Set(list.filter(Boolean))];
}

export type PoolSlot = { id: string; email: string; used: number; cap: number };

/** 池子里每个可用邮箱今天的已用量和上限（任务的每邮箱上限与邮箱自己的上限取小）。 */
export async function poolSlots(userId: string, c: { smtpIds?: string | null; smtpId?: string | null; dailyCap?: number | null }, at: Date, zone: string) {
  const t = tenant(userId);
  const out: PoolSlot[] = [];
  for (const id of poolIds(c)) {
    const box = await t.smtpAccounts.get(id);
    if (!box || box.paused) continue;
    const caps = [c.dailyCap ?? 0, mailboxLimit(box, at, zone).effectiveLimit].filter((n) => n > 0);
    const cap = caps.length ? Math.min(...caps) : Number.POSITIVE_INFINITY;
    out.push({ id, email: box.email, used: await mailboxUsedToday(userId, id, at, zone), cap });
  }
  return out;
}

/** 挑一个还有余量的邮箱：已用最少的优先，平手按池子顺序。都满了返回 null。 */
export function pickSlot(slots: PoolSlot[]) {
  let best: PoolSlot | null = null;
  for (const slot of slots) {
    if (slot.used >= slot.cap) continue;
    if (!best || slot.used < best.used) best = slot;
  }
  return best;
}

const WEEK = 7 * 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

/** 退信健康线：7 天内发满最低样本数且退信率达阈值，或 24 小时退信数达阈值，就停用这个邮箱。 */
export function mailboxUnhealthy(stats: { sentWeek: number; bouncedWeek: number; bouncedDay: number }) {
  if (stats.bouncedDay >= mailSafetyConfig.dailyBounces) return `24 小时内退信 ${stats.bouncedDay} 封`;
  if (stats.sentWeek >= mailSafetyConfig.minimumWeeklySends && stats.bouncedWeek / stats.sentWeek >= mailSafetyConfig.bounceRate) {
    return `7 天退信率 ${Math.round((stats.bouncedWeek / stats.sentWeek) * 100)}%（${stats.bouncedWeek}/${stats.sentWeek}）`;
  }
  return "";
}

/**
 * 一个发件邮箱的退信体检数据。停用（`checkMailboxHealth`）和自动恢复（`mailbox-recovery`）**必须用同一份口径**，
 * 否则会出现「因为 7 天退信率停用、又按另一套算法认为健康」的来回抖动。
 *
 * `lastBounceAt` 同时充当「最后一次出事的时间」：自动恢复的冷却期从它算起。
 */
export async function mailboxStats(t: TenantRepos, smtpId: string, now = new Date()) {
  const weekAgo = new Date(now.getTime() - WEEK);
  const dayAgo = new Date(now.getTime() - DAY);
  const sentWeek = await t.emails.count(and(eq(schema.emails.smtpId, smtpId),
    hasDeliveryAttempt(),
    sql`coalesce(${schema.emails.sendingAt}, ${schema.emails.createdAt}) >= ${tsParam(weekAgo)}`)!);
  const bounceCount = (since: Date) => t.emails.count(and(eq(schema.emails.smtpId, smtpId),
    eq(schema.emails.status, "received"), gte(schema.emails.bouncedAt, since))!);
  const bouncedWeek = await bounceCount(weekAgo);
  const bouncedDay = await bounceCount(dayAgo);
  const [last] = await t.emails.list({
    where: and(eq(schema.emails.smtpId, smtpId), eq(schema.emails.status, "received"), isNotNull(schema.emails.bouncedAt))!,
    orderBy: desc(schema.emails.bouncedAt),
    limit: 1,
  });
  return { sentWeek, bouncedWeek, bouncedDay, lastBounceAt: last?.bouncedAt ? new Date(last.bouncedAt) : null };
}

/** 有新退信后检查这个邮箱；不健康就停用并写明原因，邮箱池不再给它分配信。 */
export async function checkMailboxHealth(t: TenantRepos, smtpId: string, now = new Date()) {
  if (!smtpId) return "";
  const box = await t.smtpAccounts.get(smtpId);
  if (!box || box.paused) return "";
  const reason = mailboxUnhealthy(await mailboxStats(t, smtpId, now));
  if (reason) await t.smtpAccounts.update(smtpId, { paused: true, pauseReason: `自动停用：${reason}` });
  return reason;
}
