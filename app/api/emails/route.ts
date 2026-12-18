import { mailFolders, isDeliveryProblem, auditDelivery } from "@/lib/email-workflow";
import { markReviewedSent, deleteDraft } from "@/lib/email-resolution";
import { FOLLOWUP_DISABLED, isAutomaticFollowUp } from "@/lib/followup";
import { checkRecipient, checkStoredRecipient } from "@/lib/recipient-check";
import { followUpSource, followUpIdentity } from "@/lib/followup-identity";
import { manualMailboxBlock, resolveCampaignBrand } from "@/lib/company-bind";
import { authed, schema, safeErrorResponse } from "@/lib/tenancy";
import type { TenantRepos } from "@/lib/tenancy";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { formatRejectReason, REJECT_REASONS } from "@/lib/writing-lessons";
import { enqueueEmail } from "@/lib/mail-queue";
import { planDailySlots } from "@/lib/mail-pacing";
import { reviewStoredOutreach, manualQualityCheck } from "@/lib/send-gate";
import { getSmtp, isSuppressed, sendEmailNow, syncInbox, smtpTransport } from "@/lib/mail";
import { splitPersonalization, withPersonalization } from "@/lib/personalization-note";
import { applyCompanySignature, checkOutreachSignature } from "@/lib/outreach-signature";
import { emailNeedsHumanReview, neutralizeGreeting } from "@/lib/write-email";
import { regenerateFailedDraft } from "@/lib/autopilot/rewrite";
import { refreshCompanySignatures, signatureSyncMessage } from "@/lib/signature-sync";
import { emailConfidenceLabel, type EmailConfidence } from "@/lib/search/types";
import { isCorrespondence, mustCheckColdRecipient, readEmailContactView } from "@/lib/email-contact-review";
import { followTodoFromRows, queueFollowUp } from "@/lib/follow-todo";
import { INBOX_ATTRIBUTION_REVIEW } from "@/lib/inbox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 邮箱可信度闸门（人工路径）：Hunter 额度用完后走 Tavily 兜底，拿到的是 public_found，
 * 这种地址能发但不能保证投递，必须由用户确认一次（customers.email_confirmed_at）才放行。
 * 返回 null 表示可以继续。
 */
async function emailConfirmBlock(t: TenantRepos, mail: Pick<typeof schema.emails.$inferSelect, "id" | "companyId" | "to" | "campaignId" | "scheduledTaskId" | "parentId" | "idempotencyKey" | "followUpN" | "origin">, bulk = false) {
  const { to, campaignId } = mail;
  const correspondence = isCorrespondence(mail);
  const address = String(to || "").trim().toLowerCase();
  if (!address) return null;
  const candidates = await t.customers.list({ where: eq(sql`lower(trim(${schema.customers.email}))`, address), limit: 2 });
  const cold = await mustCheckColdRecipient(t, mail);
  const lead = cold && candidates.length !== 1 ? undefined : candidates[0];
  if (!lead) return cold ? Response.json({ error: "没有唯一匹配的客户档案，不能排期精准开发信" }, { status: 422 }) : null;
  const contact = await readEmailContactView(t, lead, to);
  if (cold && !(bulk ? contact.coldRecipient?.autoEligible : contact.coldRecipient?.manualEligible)) {
    return Response.json({ error: contact.coldRecipient?.reason || "缺少精准收件证据", needsEmailConfirm: !bulk,
      needsColdRecipientProof: true, leadId: lead.id, emailContact: contact }, { status: 422 });
  }
  if (campaignId && !correspondence && contact.needsReview) return Response.json({ error: "先核对邮箱来源和用途，说明适合采购合作或转交联系的依据", needsEmailConfirm: true,
    needsPurposeReview: true, leadId: lead.id, emailContact: contact }, { status: 422 });
  if (!emailNeedsHumanReview(lead.emailConfidence, lead.emailConfirmedAt)) return null;
  const label = emailConfidenceLabel(lead.emailConfidence as EmailConfidence) || "未验证";
  return Response.json(
    {
      error: `收件邮箱${label}，系统不自动发。先确认这个邮箱可以用，再排发这封信`,
      needsEmailConfirm: true,
      leadId: lead.id,
      emailConfidence: lead.emailConfidence,
      emailConfirmLabel: label,
    },
    { status: 422 },
  );
}

export const GET = authed(async ({ t, req }) => {
  const query = new URL(req.url).searchParams;
  const sourceId = query.get("followUpSource");
  if (sourceId) {
    const mail = await t.emails.get(sourceId);
    if (!mail) return Response.json({ error: "邮件不存在" }, { status: 404 });
    const source = await followUpSource(t, mail.to);
    const reason = source.error || (await followUpIdentity(t, mail)).error;
    return Response.json({ warning: reason ? "跟进暂停：" + reason : "" });
  }
  const tab = query.get("tab") ?? "drafts";
  const companyId = query.get("companyId") ?? "";
  if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });

  const all = await t.emails.list({
    ...(companyId ? { where: eq(schema.emails.companyId, companyId) } : {}),
    orderBy: desc(schema.emails.createdAt),
  });

  const folders = mailFolders(all);
  const mailById = new Map(all.map((mail) => [mail.id, mail]));
  const filtered = folders[tab as keyof typeof folders] || folders.drafts;

  const people = await t.customers.list({ limit: 500 });
  const byEmail = new Map(people.filter((c) => c.email).map((c) => [c.email.toLowerCase(), c.companyName]));
  /**
   * 跟进待办（0111）：用已经取回来的邮件和客户直接算，不再额外查库。
   * 角标数字和「跟进」页签必须来自这一份结果，口径见 lib/follow-todo.ts。
   */
  const follow = followTodoFromRows(all, people.map((c) => ({ email: c.email, companyName: c.companyName, replyIntent: c.replyIntent })));
  const queuedFollow = new Map<string, { 1?: string; 2?: string }>();
  for (const child of all) {
    if (!child.parentId || child.deletedAt || !["queued", "sending", "sent", "unknown"].includes(child.status)) continue;
    const slot = queuedFollow.get(child.parentId) ?? {};
    if (child.followUpN === 1 || child.followUpN === 2) slot[child.followUpN as 1 | 2] = child.scheduledAt?.toISOString() || child.status;
    queuedFollow.set(child.parentId, slot);
  }
  const counts = {
    drafts: folders.drafts.length,
    inbox: folders.inbox.length,
    sent: folders.sent.length,
    tasks: folders.tasks.filter(m => m.status === "queued").length,
    follow: follow.summary.todo,
  };
  if (tab === "follow") {
    return Response.json({ follow: follow.items, followSummary: follow.summary, emails: [], counts });
  }
  return Response.json({
    emails: filtered.map((m) => ({
      ...m, researchSnapshot: undefined,
      customerName: byEmail.get((m.status === "received"
        ? mailById.get(m.parentId)?.to || m.from
        : m.to).toLowerCase()) || "",
      replyNeedsAttributionReview: m.status === "received" && m.replyIntentDetail.startsWith(INBOX_ATTRIBUTION_REVIEW),
      followQueued: queuedFollow.get(m.id),
    })),
    counts,
  });
});

function storedSubjects(selected: string, extra?: string[]) {
  const out: string[] = [];
  for (const item of [selected, ...(extra ?? [])]) {
    const text = item.replace(/\s+/g, " ").trim();
    if (!text || /[\r\n]/.test(item)) continue;
    if (out.some((s) => s.toLowerCase() === text.toLowerCase())) continue;
    out.push(text.slice(0, 200));
    if (out.length === 3) break;
  }
  return out;
}

const Body = z.object({
  action: z.enum(["compose", "queue", "cancel", "send", "verify", "sync", "suppress", "revise", "neutralize_greeting", "reject", "follow-sent", "queue-follow", "refresh-signature", "refresh-signatures", "retry", "mark-sent", "delete", "regenerate", "reschedule"]),
  id: z.string().optional(),
  /** reschedule：每天铺多少封（默认 80）；今天允许排到 24 点前 */
  perDay: z.number().int().min(1).max(500).optional(),
  todayEndHour: z.number().int().min(0).max(24).optional(),
  tzOffsetMinutes: z.number().int().min(-720).max(840).optional(),
  revision: z.number().int().nonnegative().optional(),
  reviewNote: z.string().trim().max(1000).optional(),
  to: z.string().optional(),
  subject: z.string().max(200).optional(),
  subjects: z.array(z.string().max(200)).max(3).optional(),
  text: z.string().max(20000).optional(),
  smtpId: z.string().optional(),
  companyId: z.string().optional(),
  /** compose 时：这封新草稿替换哪封旧草稿（邮件管理里编辑）。服务端接回个性化说明和来源，并撤销旧草稿 */
  replaces: z.string().optional(),
  when: z.string().optional(),
  /** 默认按收件人当地工作时间排队；显式 false 才用 when 或立即发送 */
  localTime: z.boolean().optional(),
  confirm: z.boolean().optional(),
  bulkApproval: z.boolean().optional(),
  /** 质量分不达标时，用户看过问题后仍坚持发送 */
  overrideQuality: z.boolean().optional(),
  email: z.string().optional(),
  reason: z.string().max(500).optional(),
  /** 退回分类：语气不对 / 信息不准 / 不是目标客户 / 太长 / 其他。之后写信会避开 */
  category: z.enum(REJECT_REASONS).optional(),
  /** follow-sent：标记第 1 还是第 2 封跟进（跟进信是人工复制发出的，没有系统发送记录） */
  follow: z.union([z.literal(1), z.literal(2)]).optional(),
  /** follow-sent：false = 撤销「已发」标记（点错了能改回来） */
  sent: z.boolean().optional(),
});

export const POST = authed(async ({ t, uid, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const b = parsed.data;

  try {
    if (b.action === "delete" || b.action === "mark-sent") {
      if (!b.id || b.confirm !== true) return Response.json({ error: "请明确确认本次操作" }, { status: 400 });
      if (b.action === "delete") return Response.json(await deleteDraft(uid, b.id));
      if (b.revision === undefined || !b.reviewNote?.trim()) return Response.json({ error: "请填写核对依据并刷新问题记录" }, { status: 400 });
      return Response.json(await markReviewedSent(uid, b.id, b.revision, b.reviewNote));
    }
    if (b.action === "regenerate") {
      // 邮件管理里对「AI 未生成」的草稿再生成一次：判据、收费、租约全部复用任务重写那条路。
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      const result = await regenerateFailedDraft(uid, b.id);
      return Response.json({
        ok: !result.degraded, ...result,
        message: result.degraded ? `还是没生成成功：${result.reason}。未扣写信积分，可以再试。` : "已重新生成，留在草稿里由你决定发不发；这次没重复扣积分。",
      });
    }
    if (b.action === "compose") {
      if (!b.to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.to)) return Response.json({ error: "收件邮箱无效" }, { status: 400 });
      if (!b.subject?.trim() || !b.text?.trim()) return Response.json({ error: "主题和正文不能为空" }, { status: 400 });
      if (/[\r\n]/.test(b.subject) || /[\r\n]/.test(b.to)) return Response.json({ error: "主题或收件人包含非法换行" }, { status: 400 });
      const id = crypto.randomUUID();
      const subject = b.subject.trim();
      // 邮件管理里编辑：编辑框只有正文，旧草稿的个性化说明、任务、品牌、写作版本要接到新草稿上（0059）
      const old = b.replaces ? await t.emails.get(b.replaces) : null;
      if (b.replaces && !old) return Response.json({ error: "要替换的草稿不存在" }, { status: 404 });
      if (old && !["draft", "queued", "blocked"].includes(old.status)) return Response.json({ error: "该状态不能修改" }, { status: 400 });
      if (old && (old.deletedAt || isDeliveryProblem(old))) return Response.json({ error: "问题邮件请在原记录中修改并先核对发送结果" }, { status: 409 });
      if (old && isAutomaticFollowUp(old)) return Response.json({ error: FOLLOWUP_DISABLED }, { status: 409 });
      const edited = splitPersonalization(b.text);
      const note = edited.note || (old ? splitPersonalization(old.text).note : "");
      const smtpId = b.smtpId || old?.smtpId || "";
      const companyId = old?.companyId || b.companyId || "";
      if (companyId && !old?.companyId) {
        const binding = await resolveCampaignBrand(t, { companyId, smtpId });
        if (!binding.company) return Response.json({ error: binding.reason }, { status: 409 });
      }
      const company = companyId ? await t.companies.get(companyId) : null;
      const text = withPersonalization(edited.body, note);
      const signed = company ? applyCompanySignature(company, text, old?.signatureText) : { text };

      const recipient = await checkRecipient(t, b.to);
      if (recipient.reason) return Response.json({ error: recipient.reason }, { status: 422 });
      await t.emails.insert({
          recipientCheckedAddress: recipient.address,
          recipientRisk: recipient.risk,
          id,
          smtpId, companyId,
          ...(b.companyId && !old ? { origin: "manual" } : {}),
          to: b.to.toLowerCase(),
          subject,
          subjects: JSON.stringify(storedSubjects(subject, b.subjects)),
          ...signed,
          salesStrategy: {},
          status: "draft",
          createdAt: new Date(),
          ...(old
            ? {
                origin: old.origin,
                personalization: old.personalization,
                researchId: old.to.trim().toLowerCase() === recipient.address ? old.researchId : "",
                researchSnapshot: old.to.trim().toLowerCase() === recipient.address ? old.researchSnapshot : "",
                campaignId: old.campaignId,
                scheduledTaskId: old.scheduledTaskId,
                parentId: old.parentId,
                followUpN: old.followUpN,
                styleVersion: old.styleVersion,
              }
            : {}),
        });
      if (old) {
        await t.emails.update(old.id, { status: "cancelled" });
        // 托管任务行指向旧草稿：改指新草稿，详情页不会把它显示成“已撤销”
        const job = await t.campaignJobs.find(eq(schema.campaignJobs.emailId, old.id));
        if (job) await t.campaignJobs.update(job.id, { emailId: id });
      }
      return Response.json({ ok: true, id });
    }

    /**
     * 标记跟进信已发 / 撤销标记（0032）。
     *
     * 跟进信不自动发：用户在详情里复制正文，用自己的邮箱发出去。没有这个标记就会重复发同一封，
     * 而重复跟进是客户最反感的行为之一。系统不判断「到底发没发」，只记用户点没点。
     */
    if (b.action === "follow-sent") {
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      if (b.follow !== 1 && b.follow !== 2) return Response.json({ error: "要标记第几封跟进？" }, { status: 400 });
      const m = await t.emails.get(b.id);
      if (!m) return Response.json({ error: "邮件不存在" }, { status: 404 });
      if (!(b.follow === 1 ? m.follow1 : m.follow2)?.trim()) {
        return Response.json({ error: `这封信没有第 ${b.follow} 封跟进` }, { status: 400 });
      }
      const at = b.sent === false ? null : new Date();
      await t.emails.update(m.id, b.follow === 1 ? { follow1SentAt: at } : { follow2SentAt: at });
      return Response.json({
        ok: true,
        follow: b.follow,
        sentAt: at ? at.toISOString() : null,
        follow1SentAt: (b.follow === 1 ? at : m.follow1SentAt)?.toISOString() ?? null,
        follow2SentAt: (b.follow === 2 ? at : m.follow2SentAt)?.toISOString() ?? null,
      });
    }

    if (b.action === "refresh-signature") {
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      const m = await t.emails.get(b.id);
      if (!m) return Response.json({ error: "邮件不存在" }, { status: 404 });
      if (m.deletedAt) return Response.json({ error: "邮件已删除" }, { status: 409 });
      if (isAutomaticFollowUp(m)) return Response.json({ error: FOLLOWUP_DISABLED }, { status: 409 });
      if (!["draft", "queued", "blocked"].includes(m.status)) return Response.json({ error: "该状态不能更新签名" }, { status: 409 });
      const company = m.companyId ? await t.companies.get(m.companyId) : null;
      if (!company) return Response.json({ error: "找不到邮件所属的公司档案" }, { status: 422 });
      const signed = applyCompanySignature(company, m.text, m.signatureText);
      const check = await checkOutreachSignature(t, { ...m, ...signed });
      if (check.error) return Response.json({ error: check.error }, { status: 422 });
      if (signed.text === m.text && signed.signatureText === m.signatureText && signed.signatureImageId === m.signatureImageId) {
        return Response.json({ ok: true, mail: { ...signed, status: m.status, scheduledAt: m.scheduledAt, error: m.error } });
      }
      const changed = await t.emails.updateWhere(
        and(eq(schema.emails.id, m.id), eq(schema.emails.status, m.status), eq(schema.emails.text, m.text),
          eq(schema.emails.signatureText, m.signatureText), eq(schema.emails.signatureImageId, m.signatureImageId))!,
        { ...signed, status: "draft", scheduledAt: null, manualApprovedAt: null, qualityReport: "", qualityScore: null, error: isDeliveryProblem(m) ? m.error : "",
          ...(isDeliveryProblem(m) ? { deliveryRevision: m.deliveryRevision + 1, deliveryHistory: auditDelivery(m, "signature_refreshed", "更新签名，原发送问题仍需核对") } : {}) },
      );
      if (!changed) return Response.json({ error: "邮件已变更，请刷新后重试" }, { status: 409 });
      return Response.json({ ok: true, mail: { ...signed, status: "draft", scheduledAt: null, error: isDeliveryProblem(m) ? m.error : "" } });
    }

    if (b.action === "refresh-signatures") {
      // 批量把某公司所有未发邮件的签名对齐到当前档案（草稿箱 + 任务中心）。
      if (!b.companyId) return Response.json({ error: "缺少公司" }, { status: 400 });
      const report = await refreshCompanySignatures(uid, b.companyId);
      return Response.json({ ok: true, ...report, message: signatureSyncMessage(report) });
    }

    if (b.action === "queue-follow") {
      if (!b.id) return Response.json({ error: "缺少首封 id" }, { status: 400 });
      if (b.confirm !== true) return Response.json({ error: "请先看清收件人和第几封跟进再排队" }, { status: 400 });
      if (b.follow !== 1 && b.follow !== 2) return Response.json({ error: "请指定第 1 封还是第 2 封跟进" }, { status: 400 });
      const queued = await queueFollowUp(uid, b.id, b.follow);
      return Response.json({ ok: true, ...queued });
    }

    if (b.action === "queue" || b.action === "retry") {
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      if (b.confirm !== true) return Response.json({ error: "请确认发送内容与收件人" }, { status: 400 });
      const m = await t.emails.get(b.id);
      if (!m) return Response.json({ error: "邮件不存在" }, { status: 404 });
      if (m.deletedAt) return Response.json({ error: "邮件已删除" }, { status: 409 });
      if (b.action === "retry") {
        if (!isDeliveryProblem(m) || b.revision !== m.deliveryRevision) return Response.json({ error: "问题记录已变化，请刷新后重新核对" }, { status: 409 });
        if (!b.reviewNote?.trim()) return Response.json({ error: "请填写确认未发送的核对依据" }, { status: 400 });
      } else if (isDeliveryProblem(m)) return Response.json({ error: "请先核对问题邮件，并选择确认未发送后重新排队" }, { status: 409 });
      if (!["draft", "blocked", "unknown"].includes(m.status)) return Response.json({ error: "该邮件不能重复排队" }, { status: b.action === "retry" ? 409 : 400 });
      // 0111：跟进信只有人工点过确认的才放行（重试同一封也一样），自动来源仍然被拦。
      if (isAutomaticFollowUp(m) && !m.manualApprovedAt) return Response.json({ error: FOLLOWUP_DISABLED }, { status: 409 });
      const recipientBlock = await checkStoredRecipient(t, m);
      if (recipientBlock) return Response.json({ error: recipientBlock }, { status: 422 });
      const emailBlock = await emailConfirmBlock(t, m, b.bulkApproval === true);
      if (emailBlock) return emailBlock;
      const smtpId = b.smtpId || m.smtpId;

      const brandError = await manualMailboxBlock(t, { ...m, smtpId, origin: "manual" });
      if (brandError) return Response.json({ error: brandError }, { status: 409 });
      if (smtpId && !(await t.smtpAccounts.get(smtpId))) return Response.json({ error: "发信邮箱不存在" }, { status: 404 });
      if (await isSuppressed(uid, m.to)) return Response.json({ error: "邮箱无效或已禁止联系" }, { status: 400 });
      const review = await reviewStoredOutreach(uid, m);
      const override = b.overrideQuality === true;
      await t.emails.update(m.id, { qualityScore: review.final_score, qualityReport: JSON.stringify(override && !review.confirmable ? { ...review, overriddenAt: new Date().toISOString() } : review) });
      const gate = manualQualityCheck(review, override);
      if (gate) return Response.json(gate, { status: 422 });
      const check = await checkOutreachSignature(t, m);
      if (check.error) return Response.json({ error: check.error, needsSignatureRefresh: true }, { status: 422 });
      const [lead] = await t.customers.list({ where: eq(sql`lower(${schema.customers.email})`, m.to.toLowerCase()), limit: 1 });
      const notBefore = b.when ? new Date(b.when) : undefined;
      if (notBefore && (!Number.isFinite(notBefore.getTime()) || notBefore.getTime() < Date.now() - 60_000)) {
        return Response.json({ error: "请选择未来的发送时间" }, { status: 400 });
      }
      const scheduledAt = await enqueueEmail(uid, m, smtpId, lead?.country || "", lead?.timezone, new Date(), "balanced",
        { manualApprovedAt: new Date(), recipientRiskApproved: Boolean(m.recipientRisk) }, { notBefore, bulkApproval: b.bulkApproval === true },
        b.action === "retry" ? { revision: b.revision!, note: b.reviewNote! } : undefined);
      return Response.json({ ok: true, scheduledAt: scheduledAt.toISOString() });
    }

    if (b.action === "reschedule") {
      /**
       * 0127：把整个待发队列按「每天 perDay 封」重新铺一遍。
       * 只动 status=queued 且未删除的信；保持原有的先后顺序（按当前 scheduledAt 升序），
       * 所以「先排的仍先发」。不发信、不改内容、不动已发和草稿。
       */
      if (b.confirm !== true) return Response.json({ error: "请确认重新排期" }, { status: 400 });
      const perDay = b.perDay ?? 80;
      const rows = (await t.emails.list({
        where: and(eq(schema.emails.status, "queued"), eq(schema.emails.userId, uid)),
        orderBy: asc(schema.emails.scheduledAt),
      })).filter((m) => !m.deletedAt && (!b.smtpId || m.smtpId === b.smtpId));
      if (!rows.length) return Response.json({ ok: true, count: 0, note: "队列里没有待发的信" });
      const slots = planDailySlots(rows.length, {
        perDay,
        todayEndHour: b.todayEndHour ?? 24,
        tzOffsetMinutes: b.tzOffsetMinutes ?? 480,
      });
      let changed = 0;
      for (let i = 0; i < rows.length; i++) {
        const ok = await t.emails.updateWhere(
          and(eq(schema.emails.id, rows[i].id), eq(schema.emails.status, "queued"))!,
          { scheduledAt: slots[i] },
        );
        if (ok) changed += 1;
      }
      const local = (d: Date) => new Date(d.getTime() + (b.tzOffsetMinutes ?? 480) * 60_000).toISOString().slice(0, 16).replace("T", " ");
      const byDay = new Map<string, number>();
      for (const s of slots) byDay.set(local(s).slice(0, 10), (byDay.get(local(s).slice(0, 10)) || 0) + 1);
      return Response.json({
        ok: true, count: changed, perDay,
        first: local(slots[0]), last: local(slots[slots.length - 1]),
        byDay: Object.fromEntries([...byDay.entries()].sort()),
      });
    }

    if (b.action === "cancel") {
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      const m = await t.emails.get(b.id);
      if (!m) return Response.json({ error: "邮件不存在" }, { status: 404 });
      if (m.deletedAt) return Response.json({ error: "邮件已删除" }, { status: 409 });
      if (!["draft", "queued", "blocked"].includes(m.status)) return Response.json({ error: "该状态不能撤销" }, { status: 400 });
      await t.emails.update(m.id, { status: "cancelled" });
      return Response.json({ ok: true });
    }

    if (b.action === "revise") {
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      const m = await t.emails.get(b.id);
      if (!m) return Response.json({ error: "邮件不存在" }, { status: 404 });
      if (!["draft", "queued", "blocked"].includes(m.status)) return Response.json({ error: "该状态不能修改" }, { status: 400 });
      if (m.deletedAt) return Response.json({ error: "邮件已删除" }, { status: 409 });
      if (m.deliveryIssue === "unknown" && ((b.to && b.to.toLowerCase() !== m.to.toLowerCase()) || (b.smtpId && b.smtpId !== m.smtpId))) return Response.json({ error: "结果未知时不能更换发件和收件地址，请先核对投递结果" }, { status: 409 });
      const to = (b.to || m.to).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return Response.json({ error: "收件邮箱无效" }, { status: 400 });
      const smtpId = b.smtpId || m.smtpId;
      const mailboxError = smtpId !== m.smtpId ? await manualMailboxBlock(t, { ...m, smtpId, origin: "manual" }) : null;
      if (mailboxError) return Response.json({ error: mailboxError }, { status: 409 });
      const subject = b.subject?.trim() || m.subject;
      // 编辑框里只有正文；原来的个性化说明接回去（只给自己看，发送时去掉）
      const kept = splitPersonalization(m.text).note;
      const edited = b.text?.trim() ? splitPersonalization(b.text) : null;
      const text = edited ? withPersonalization(edited.body, edited.note || kept) : m.text;
      const company = m.companyId && edited ? await t.companies.get(m.companyId) : null;
      const signed = company ? applyCompanySignature(company, text, m.signatureText) : { text };

      const recipient = await checkRecipient(t, to);
      if (recipient.reason) return Response.json({ error: recipient.reason }, { status: 422 });
      const revised = await t.emails.updateWhere(
        and(eq(schema.emails.id, m.id), eq(schema.emails.status, m.status), eq(schema.emails.text, m.text),
          eq(schema.emails.signatureText, m.signatureText), eq(schema.emails.signatureImageId, m.signatureImageId),
          eq(schema.emails.deliveryRevision, m.deliveryRevision), sql`${schema.emails.deletedAt} is null`)!, {
        to, smtpId,
        ...(isDeliveryProblem(m) ? { deliveryRevision: m.deliveryRevision + 1, deliveryHistory: auditDelivery(m, "edited_problem", "修改问题草稿，保留原发送问题，仍需人工核对") } : {}),
        recipientCheckedAddress: recipient.address,
        recipientRisk: recipient.risk,
        recipientRiskApproved: false,
        subject,
        ...signed,
        salesStrategy: {},
        subjects: JSON.stringify(storedSubjects(subject, b.subjects)),
        status: "draft",
        scheduledAt: null,
        manualApprovedAt: null,
        qualityScore: null,
        qualityReport: "",
        error: isDeliveryProblem(m) ? m.error : "",
      });
      if (!revised) return Response.json({ error: "邮件已变更，请刷新后重试" }, { status: 409 });
      return Response.json({ ok: true, id: m.id, status: "draft" });
    }

    if (b.action === "neutralize_greeting") {
      /**
       * 0106：把「Hi Monica,」改成「Dear X team,」。
       *
       * 待确认页会标出「点名发公共信箱」，但改称呼的新闸门只管新写的信 ——
       * 已经躺在待确认里的草稿（以及邮箱后来从个人信箱换成公共信箱的）需要一个一键修好的入口，
       * 否则用户只能自己编辑正文，还容易把退订句、签名一起改坏。
       */
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      const m = await t.emails.get(b.id);
      if (!m) return Response.json({ error: "邮件不存在" }, { status: 404 });
      if (!["draft", "queued", "blocked"].includes(m.status)) return Response.json({ error: "该状态不能修改" }, { status: 400 });
      if (m.deletedAt) return Response.json({ error: "邮件已删除" }, { status: 409 });
      const lead = await t.customers.find(sql`lower(${schema.customers.email}) = ${m.to.toLowerCase()}`);
      const parts = splitPersonalization(m.text);
      const body = neutralizeGreeting(parts.body, lead?.companyName || "", m.language);
      const updated = await t.emails.updateWhere(
        and(eq(schema.emails.id, m.id), eq(schema.emails.status, m.status), eq(schema.emails.text, m.text))!,
        {
          text: withPersonalization(body, parts.note),
          // 改过正文就是新的一封信：旧质量分和人工确认都不再成立
          status: "draft",
          scheduledAt: null,
          manualApprovedAt: null,
          qualityScore: null,
          qualityReport: "",
        },
      );
      if (!updated) return Response.json({ error: "邮件已变更，请刷新后重试" }, { status: 409 });
      return Response.json({ ok: true, id: m.id, text: withPersonalization(body, parts.note) });
    }

    if (b.action === "reject") {
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      const m = await t.emails.get(b.id);
      if (!m) return Response.json({ error: "邮件不存在" }, { status: 404 });
      if (!["draft", "queued", "blocked"].includes(m.status)) return Response.json({ error: "该状态不能退回" }, { status: 400 });
      // 统一存成“分类：备注”。老调用只给 reason 时归到“其他”。
      const reason = formatRejectReason(b.category ?? "其他", b.reason ?? "");
      // 退回原因按品牌（emails.company_id）汇总给后续写信。信上没记品牌时，从它所属的托管任务补上，
      // 否则这条原因永远进不了“AI 已记住的偏好”。跟进信、旧数据都可能缺这两个字段。
      const job = await t.campaignJobs.find(eq(schema.campaignJobs.emailId, m.id));
      const campaignId = m.campaignId || job?.campaignId || "";
      const companyId = m.companyId || (campaignId ? (await t.campaigns.get(campaignId))?.companyId || "" : "");
      await t.emails.update(m.id, {
        status: "rejected",
        scheduledAt: null,
        error: reason,
        ...(companyId && !m.companyId ? { companyId } : {}),
        ...(campaignId && !m.campaignId ? { campaignId } : {}),
      });
      // “不是目标客户”：这家客户标为不合格，看板和托管里都不再当合格线索
      if (b.category === "不是目标客户") {
        if (job) {
          await t.campaignJobs.update(job.id, { qualified: false, reason: `你退回：不是目标客户${b.reason ? `（${b.reason.slice(0, 100)}）` : ""}` });
          await t.customers.update(job.customerId, { qualified: false, updatedAt: new Date() });
        }
      }
      return Response.json({ ok: true, status: "rejected" });
    }

    if (b.action === "send") {
      if (b.bulkApproval) return Response.json({ error: "批量确认只能经过排队审核" }, { status: 400 });
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      const pending = await t.emails.get(b.id);
      if (!pending) return Response.json({ error: "邮件不存在" }, { status: 404 });
      if (pending.deletedAt || isDeliveryProblem(pending)) return Response.json({ error: "问题或已删除邮件不能直接发送，请先核对处理" }, { status: 409 });
      /*
       * 0126：这里原来一刀切拦掉所有自动跟进，比系统其它地方都严：
       * sendEmailNow（lib/mail.ts）和 send-gate.ts 的口径都是「未审批才拦」。
       * 结果是人工在「跟进」页签点过排队、已经写进 manual_approved_at 的跟进信，
       * 也能排队却发不出去。改成同一口径：审批过的放行，未审批的仍由那两层拦住。
       */
      if (isAutomaticFollowUp(pending) && !pending.manualApprovedAt) return Response.json({ error: FOLLOWUP_DISABLED }, { status: 409 });
      if (pending.status === "draft" || pending.status === "blocked") {
        if (b.confirm !== true) return Response.json({ error: "请先确认草稿" }, { status: 400 });
        if (await isSuppressed(uid, pending.to)) return Response.json({ error: "邮箱无效或已禁止联系" }, { status: 400 });
        const emailBlock = await emailConfirmBlock(t, pending);
        if (emailBlock) return emailBlock;
        const review = await reviewStoredOutreach(uid, pending);
        const override = b.overrideQuality === true;
        await t.emails.update(pending.id, { qualityScore: review.final_score, qualityReport: JSON.stringify(override && !review.confirmable ? { ...review, overriddenAt: new Date().toISOString() } : review) });
        const gate = manualQualityCheck(review, override);
        if (gate) return Response.json(gate, { status: 422 });
        const check = await checkOutreachSignature(t, pending);
        if (check.error) return Response.json({ error: check.error, needsSignatureRefresh: true }, { status: 422 });
        const approved = await t.emails.updateWhere(
          and(eq(schema.emails.id, pending.id), eq(schema.emails.status, pending.status), eq(schema.emails.text, pending.text), eq(schema.emails.subject, pending.subject),
            eq(schema.emails.signatureImageId, pending.signatureImageId), eq(schema.emails.signatureText, pending.signatureText))!,
          { manualApprovedAt: new Date(), recipientRiskApproved: Boolean(pending.recipientRisk) },
        );
        if (!approved) return Response.json({ error: "邮件已变更，请刷新后重新确认" }, { status: 409 });
      }
      const r = await sendEmailNow(uid, b.id);
      return Response.json(r);
    }

    if (b.action === "verify") {
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      const box = await getSmtp(uid, b.id);
      if (!box) return Response.json({ error: "邮箱不存在" }, { status: 404 });
      const t = await smtpTransport(box);
      try {
        await t.verify();
        return Response.json({ ok: true });
      } finally {
        t.close();
      }
    }

    if (b.action === "sync") {
      if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
      return Response.json(await syncInbox(uid, b.id));
    }

    // suppress
    const address = (b.email || "").toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return Response.json({ error: "邮箱格式无效" }, { status: 400 });
    const exists = await t.suppressed.count(eq(schema.suppressed.email, address));
    if (!exists) {
      await t.suppressed.insert({ id: crypto.randomUUID(), email: address, createdAt: new Date() });
    }
    await t.emails.updateWhere(
      and(eq(schema.emails.to, address), inArray(schema.emails.status, ["queued"]))!,
      { status: "cancelled", error: "地址被禁止联系" },
    );
    return Response.json({ ok: true });
  } catch (e) {
    return safeErrorResponse(e, 500);
  }
});
