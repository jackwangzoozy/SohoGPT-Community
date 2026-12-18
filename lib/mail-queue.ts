import { isDeliveryProblem, auditDelivery } from "./email-workflow";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { schema, db } from "./db";
import { tenant, httpError, type TenantRepos } from "./tenancy";
import { nextSendAt, type SendWindowOpts } from "./autopilot/send-time";
import type { Pace } from "./autopilot/budget";
import { spacedSendAt } from "./mail-pacing";
import { mandatoryStoredBlock } from "./send-gate";

type Mail = typeof schema.emails.$inferSelect;
type Patch = Partial<typeof schema.emails.$inferInsert>;

async function cursor(t: TenantRepos, smtpId: string, excludeId = "") {
  if (!smtpId) return undefined;
  const rows = await t.emails.list({ where: and(eq(schema.emails.smtpId, smtpId),
    inArray(schema.emails.status, ["queued", "sending", "sent", "unknown"]), sql`${schema.emails.id} <> ${excludeId}`) });
  const last = Math.max(0, ...rows.map(m => Math.max(m.scheduledAt?.getTime() || 0, m.sendingAt?.getTime() || 0)));
  return last ? new Date(last) : undefined;
}

/** Shared preview; actual reservations recheck this cursor under the mailbox row lock. */
export async function plannedDeliveryAt(userId: string, smtpId: string, country: string, timezone: string | null | undefined,
  now: Date, pace: Pace, opts: SendWindowOpts = {}) {
  const t = tenant(userId);
  const box = smtpId ? await t.smtpAccounts.get(smtpId) : undefined;
  const notBefore = new Date(Math.max(opts.notBefore?.getTime() || 0, box?.nextDeliveryAt?.getTime() || 0));
  return spacedSendAt(country, now, pace, { ...opts, timezone, after: await cursor(t, smtpId), notBefore });
}

export async function enqueueEmail(userId: string, expected: Mail, smtpId: string,
  country: string, timezone: string | null | undefined, now: Date, pace: Pace,
  patch: Pick<Patch, "manualApprovedAt" | "recipientRiskApproved" | "campaignId" | "scheduledTaskId" | "origin"> = {},
  opts: SendWindowOpts & { bulkApproval?: boolean } = {}, review?: { revision: number; note: string }) {
  return tenant(userId).atomic(async (t, tx) => {
    if (smtpId) {
      await tx.execute(sql`select id from smtp_accounts where id=${smtpId} and user_id=${userId} for update`);
      const box = await t.smtpAccounts.get(smtpId);
      if (!box || box.paused) throw httpError(409, "发件邮箱不存在或已停用");
      opts = { ...opts, notBefore: new Date(Math.max(opts.notBefore?.getTime() || 0, box.nextDeliveryAt?.getTime() || 0)) };
    }
    const current = await t.emails.get(expected.id);
    if (current && (current.deletedAt || (isDeliveryProblem(current) && (!review || review.revision !== current.deliveryRevision || !review.note.trim())))) throw httpError(409, "请先核对问题邮件，旧核对结果不能再次排队");
    if (review && current && !isDeliveryProblem(current)) throw httpError(409, "问题邮件已处理");
    if (!current || !["draft", "blocked", "unknown"].includes(current.status) || current.status !== expected.status ||
      current.to !== expected.to || current.companyId !== expected.companyId || current.smtpId !== expected.smtpId ||
      current.subject !== expected.subject || current.text !== expected.text || current.signatureText !== expected.signatureText ||
      current.signatureImageId !== expected.signatureImageId) throw httpError(409, "邮件已变更，请刷新后重新确认");
    const at = spacedSendAt(country, now, pace, {
      ...opts,
      timezone,
      after: await cursor(t, smtpId, expected.id),
      /**
       * 0113 上午优先：首封在「当地已经过了上午、今天还没排过信」时推到次日 09:00/09:05。
       * 跟进信不适用 —— 它本来就是补一刀，早半天晚半天影响远小于首封落在收件箱的位置。
       */
      preferMorning: (expected.followUpN ?? 0) === 0,
    });
    const mandatory = await mandatoryStoredBlock(t, { ...current, ...patch }, opts.bulkApproval === true);
    if (mandatory) throw httpError(422, mandatory);
    const reviewHistory = review ? auditDelivery(current, "confirmed_not_sent", review.note.trim()) : current.deliveryHistory;
    const audit = opts.bulkApproval && patch.manualApprovedAt
      ? auditDelivery({ ...current, deliveryHistory: reviewHistory }, "cold_bulk_approval", patch.manualApprovedAt.toISOString())
      : reviewHistory;
    const updated = await t.emails.updateWhere(and(eq(schema.emails.id, expected.id), eq(schema.emails.status, expected.status),
      eq(schema.emails.subject, expected.subject), eq(schema.emails.text, expected.text), eq(schema.emails.to, expected.to),
      eq(schema.emails.signatureText, expected.signatureText), eq(schema.emails.signatureImageId, expected.signatureImageId))!,
      { ...patch, ...(review ? { deliveryIssue: "", deliveryRevision: current.deliveryRevision + 1 } : {}),
        ...((review || opts.bulkApproval) ? { deliveryHistory: audit } : {}), status: "queued", smtpId, scheduledAt: at, error: "" });
    if (!updated) throw httpError(409, "邮件已变更，请刷新后重新确认");
    return at;
  });
}

/**
 * 0127：重排过期队列时，起点改成「现在」，不再接队尾游标。
 *
 * 原来用 `after = cursor(t, smtpId)`（该邮箱整个队列里最晚的一个 scheduledAt）当起点。
 * 队列一旦排得长，过期信就被直接甩到队尾 —— 而队尾本身可能在三周以后，
 * 于是每次重排不但没把信拉回来，反而把日历推得更远。2026-12-01 实测：
 * 189 封待发信被铺成 34 个发送日（排到 2027-01-04），用户看到的是「日上限 80 却排到明年」。
 *
 * 现在从 `now` 起算，同一批过期信仍然互相按 2~15 分钟错开（见下面的 after 传递），
 * 只是不再继承未来计划。未来的时间点依旧不动 —— 这仍然是「只重排过期的工作」。
 */
export async function recoverQueuedDeliveries(now = new Date(), restart = false) {
  /** 0127：到期不到 1 小时的信视为「正准备发」，重排会让队列空转 */
  const JUST_DUE_MS = 60 * 60_000;
  const due = await db.select().from(schema.emails).where(and(eq(schema.emails.status, "queued"),
    sql`${schema.emails.scheduledAt} <= ${now}`)).orderBy(asc(schema.emails.scheduledAt), asc(schema.emails.id));
  const groups = new Map<string, Mail[]>();
  for (const mail of due) {
    const key = `${mail.userId}:${mail.smtpId}`;
    groups.set(key, [...(groups.get(key) || []), mail]);
  }
  let count = 0;
  for (const mails of groups.values()) {
    const { userId, smtpId } = mails[0];
    count += await tenant(userId).atomic(async (t, tx) => {
      if (smtpId) await tx.execute(sql`select id from smtp_accounts where id=${smtpId} and user_id=${userId} for update`);
      const box = smtpId ? await t.smtpAccounts.get(smtpId) : undefined;
      /** 0127：不再从队尾游标续接，只在本批之内传递，避免把过期信甩到队列末尾 */
      let after: Date | undefined = undefined;
      let changed = 0;
      for (const old of mails) {
        const mail = await t.emails.get(old.id);
        if (!mail || mail.deletedAt || isDeliveryProblem(mail) || mail.status !== "queued" || !mail.scheduledAt || mail.scheduledAt > now) continue;
        /**
         * 0127：刚到期（1 小时内）的信不重排，直接交给发信器。
         * 重排的本意是「停机很久之后把积压摊开」，不是把「正准备发的信」推走；
         * 推走会让队列空转 —— 2026-12-01 实测最早那封在 18:06 到点后被推到 18:20，一直发不出去。
         */
        if (now.getTime() - mail.scheduledAt.getTime() < JUST_DUE_MS) continue;
        const lead = await t.customers.find(eq(sql`lower(${schema.customers.email})`, mail.to.toLowerCase()));
        const country = lead?.country || "";
        const timezone = lead?.timezone;
        const openNow = nextSendAt(country, now, "balanced", { timezone }).getTime() === now.getTime();
        if (openNow && (!restart || now.getTime() - mail.scheduledAt.getTime() < 30_000)) continue;
        const at = spacedSendAt(country, now, "balanced", { timezone, after, notBefore: box?.nextDeliveryAt || undefined });
        const updated = await t.emails.updateWhere(and(eq(schema.emails.id, mail.id), eq(schema.emails.status, "queued"),
          eq(schema.emails.scheduledAt, mail.scheduledAt))!, { scheduledAt: at });
        if (updated) { changed++; after = at; }
      }
      return changed;
    });
  }
  return count;
}
