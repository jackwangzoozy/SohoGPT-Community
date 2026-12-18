import { and, eq, sql } from "drizzle-orm";
import { schema, tenant, httpError, type TenantRepos } from "@/lib/tenancy";
import type { completeChat } from "@/lib/ai";
import type { ResearchDraft } from "@/lib/research";
import { resolveCampaignBrand } from "@/lib/company-bind";
import { isSuppressed } from "@/lib/mail";
import { checkRecipient } from "@/lib/recipient-check";
import { claimCustomer } from "@/lib/brand-claim";
import { spendCredits } from "@/lib/billing";
import { effectiveProduct } from "@/lib/product-lines";
import { STYLE_VERSION } from "@/lib/write-email";
import { CREDIT_PER_LEAD, writeBudgetIssue } from "./budget";
import { campaignCreditsToday } from "./draft-accounting";
import { composeLeadDraft } from "./pipeline";
import { appendEvent } from "./events";

import { WRITE_LEASE_MS } from "./write-lease";

async function prepaidDraft(t: TenantRepos, campaignId: string, emailId: string) {
  // 旧版失败信也产生 lead_drafted、被收费；不能因修复而再收一次。
  return Boolean(await t.campaignEvents.find(and(eq(schema.campaignEvents.campaignId, campaignId),
    eq(schema.campaignEvents.type, "lead_drafted"), sql`${schema.campaignEvents.payload}::jsonb ->> 'emailId' = ${emailId}`)!));
}

export async function storedResearch(t: TenantRepos, mail: typeof schema.emails.$inferSelect, customerId: string): Promise<ResearchDraft> {
  try {
    const r = JSON.parse(mail.researchSnapshot) as ResearchDraft;
    if (typeof r.business === "string" && [r.contacts, r.evidence, r.gaps, r.social, r.fitReasons].every(Array.isArray)) return r;
  } catch { /* 历史草稿没有快照时，回读已有背调，不重新采集或评分。 */ }
  const row = await t.leadResearches.find(eq(schema.leadResearches.customerId, customerId));
  if (!row) throw httpError(422, "没有已保存的背调，请先补全背调再重写");
  return { business: row.business, fitScore: row.fitScore, status: row.status === "ready" ? "ready" : "partial",
    contacts: JSON.parse(row.contacts), evidence: JSON.parse(row.evidence), social: JSON.parse(row.social),
    gaps: JSON.parse(row.gaps), fitReasons: JSON.parse(row.fitReasons) };
}

async function checkBudget(t: TenantRepos, c: typeof schema.campaigns.$inferSelect, prepaid: boolean) {
  if (prepaid) return;
  const user = await t.me();
  const issue = writeBudgetIssue(c, user?.credits ?? 0, await campaignCreditsToday(t, c.id, new Date(), user?.timezone));
  if (issue === "daily_credit_cap") throw httpError(409, "今日积分上限已到，明天再重写");
  if (issue) throw httpError(402, "剩余预算或积分不足，原失败记录已保留");
}

/** 只重写失败记录；不恢复任务、不找新公司、不重新背调、不自动排发。 */
export async function rewriteFailedDraft(userId: string, campaignId: string, customerId: string, emailId: string, revision: number,
  complete?: typeof completeChat) {
  const t = tenant(userId);
  const campaign = await t.campaigns.get(campaignId);
  const lead = await t.customers.get(customerId);
  const mail = await t.emails.get(emailId);
  const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.customerId, customerId))!);
  if (!campaign || !lead || !mail || !job || job.emailId !== emailId || mail.campaignId !== campaignId)
    throw httpError(404, "任务或失败记录不存在");
  if (job.writeRevision !== revision) throw httpError(409, "记录已变化，请刷新后再试");
  if (mail.deletedAt || mail.deliveryIssue || !mail.degraded || mail.status !== "draft" || job.qualified !== true)
    throw httpError(409, "只能重写尚未确认的生成失败记录");
  const { company } = await resolveCampaignBrand(t, campaign);
  if (!company || company.id !== mail.companyId) throw httpError(409, "品牌绑定已变化，请先检查任务品牌");
  if (!lead.email.trim() || lead.email.trim().toLowerCase() !== mail.to.toLowerCase())
    throw httpError(409, "收件邮箱已变化，请先核对客户资料");
  const prepaid = await prepaidDraft(t, campaignId, emailId);
  await checkBudget(t, campaign, prepaid);
  const research = await storedResearch(t, mail, customerId);
  const token = crypto.randomUUID();
  const claimed = await t.campaignJobs.updateWhere(and(eq(schema.campaignJobs.id, job.id), eq(schema.campaignJobs.writeRevision, revision),
    eq(schema.campaignJobs.emailId, emailId), sql`(${schema.campaignJobs.writeToken} = '' OR ${schema.campaignJobs.writeStartedAt} < ${new Date(Date.now() - WRITE_LEASE_MS)})`)!,
    { writeToken: token, writeStartedAt: new Date(), status: "rewriting" });
  if (!claimed) throw httpError(409, "正在重写，请稍候");
  try {
    if (await isSuppressed(userId, mail.to)) throw httpError(409, "这个客户禁止联系，不能重写");
    const recipient = await checkRecipient(t, mail.to);
    if (recipient.reason) throw httpError(422, recipient.reason);
    const other = await t.emails.find(and(sql`${schema.emails.id} <> ${emailId}`, eq(schema.emails.to, mail.to),
      eq(schema.emails.companyId, company.id), sql`${schema.emails.status} in ('draft','queued','sending','sent','unknown','blocked')`)!);
    if (other) throw httpError(409, "这个邮箱已有同品牌的其他开发信，请先检查");
    const claim = await claimCustomer(t, lead.id, company.id);
    if (!claim.ok) throw httpError(409, claim.reason);
    const out = await composeLeadDraft(userId, lead, company, effectiveProduct(campaign.product, company.product), research, campaignId, complete, mail.id);
    return await t.atomic(async (s, tx) => {
      // 事务中重新核对租约、邮箱和品牌；重启后过期请求不能覆盖新结果。
      const [current] = await tx.select().from(schema.campaignJobs).where(and(eq(schema.campaignJobs.userId, userId), eq(schema.campaignJobs.id, job.id))).for("update");
      const [live] = await tx.select().from(schema.campaigns).where(and(eq(schema.campaigns.userId, userId), eq(schema.campaigns.id, campaignId))).for("update");
      const currentMail = await s.emails.get(emailId);
      const currentLead = await s.customers.get(customerId);
      if (current?.writeToken !== token || !live || !currentMail?.degraded || currentMail.status !== "draft" ||
          !currentLead || currentLead.email.trim().toLowerCase() !== mail.to.toLowerCase() || !(await s.companies.get(company.id)) ||
          (await resolveCampaignBrand(s, live)).company?.id !== company.id)
        throw httpError(409, "记录已变化，请刷新后再试");
      const alreadyPaid = await prepaidDraft(s, campaignId, emailId);
      if (!out.written.degraded && !alreadyPaid) {
        await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId)).for("update");
        await checkBudget(s, live, false);
        if (!await spendCredits(userId, CREDIT_PER_LEAD, "托管写信", tx)) throw httpError(402, "积分不足，原失败记录已保留");
        await s.campaigns.update(campaignId, { creditsSpent: live.creditsSpent + CREDIT_PER_LEAD });
        await appendEvent(s, tx, campaignId, "lead_drafted", { leadId: customerId, emailId, company: lead.companyName, degraded: false, held: true });
      }
      await s.emails.update(emailId, {
        subject: out.written.subject, subjects: JSON.stringify(out.written.subjects), ...out.signed,
        subjectVariant: out.written.subjectVariant,
        degraded: out.written.degraded, personalization: out.personalization, language: out.language, styleVersion: STYLE_VERSION,
        salesStrategy: out.salesStrategy,
        follow1: out.written.follow1, follow2: out.written.follow2, followPlan: out.written.followPlan ? JSON.stringify(out.written.followPlan) : "",
        status: "draft", scheduledAt: null, manualApprovedAt: null, qualityScore: out.review?.final_score ?? null, qualityReport: out.review ? JSON.stringify(out.review) : "",
        recipientCheckedAddress: recipient.address, recipientRisk: recipient.risk, recipientRiskApproved: false,
        error: out.written.degraded ? out.written.reason.slice(0, 200) : "",
      });
      await s.campaignJobs.update(job.id, { status: out.written.degraded ? "generation_failed" : "drafted",
        error: out.written.degraded ? out.written.reason.slice(0, 200) : "", writeToken: "", writeStartedAt: null, writeRevision: revision + 1 });
      await appendEvent(s, tx, campaignId, out.written.degraded ? "generation_failed" : "draft_rewritten", {
        leadId: customerId, emailId, reason: out.written.degraded ? out.written.reason : "", prepaid: alreadyPaid,
      });
      return { emailId, degraded: out.written.degraded, reason: out.written.degraded ? out.written.reason : "", revision: revision + 1 };
    });
  } finally {
    // 外部服务报错或预算变化时保留旧失败说明，释放本次租约。
    await t.campaignJobs.updateWhere(and(eq(schema.campaignJobs.id, job.id), eq(schema.campaignJobs.writeToken, token))!,
      { status: "generation_failed", writeToken: "", writeStartedAt: null });
  }
}

/**
 * 邮件管理里「再次生成」：按**邮件 id** 直接重写，用户不用先找回任务再点进去。
 *
 * 降级草稿（正文是「AI 未生成 …」那份说明）本来就不能发，以前只能去任务详情里重写 ——
 * 但任务跑完（status=done）后，很多人是从「草稿」列表看到这封信的，绕不回去。
 *
 * 这里只做「找到任务线索 → 复用 rewriteFailedDraft」这一件事，判据、收费、租约、
 * 品牌/邮箱一致性校验全部沿用同一条路径，不另写一套。
 */
export async function regenerateFailedDraft(userId: string, emailId: string, complete?: typeof completeChat) {
  const t = tenant(userId);
  const mail = await t.emails.get(emailId);
  if (!mail || mail.deletedAt) throw httpError(404, "邮件不存在");
  if (mail.status !== "draft" || !mail.degraded) throw httpError(409, "只有「AI 未生成」的草稿需要再次生成");
  if (!mail.campaignId) throw httpError(409, "这封草稿不属于任何任务，请到客户看板重新写信");
  // 同一任务里 email_id 唯一，按它取回线索，避免前端再传 customerId/revision 造出不一致的组合
  const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, mail.campaignId), eq(schema.campaignJobs.emailId, emailId))!);
  if (!job) throw httpError(404, "找不到这条线索的记录，请到任务详情里重写");
  return rewriteFailedDraft(userId, mail.campaignId, job.customerId, emailId, job.writeRevision, complete);
}
