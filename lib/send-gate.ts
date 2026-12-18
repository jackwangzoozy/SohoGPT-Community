import { hasDeliveryAttempt } from "./email-queries";
import { isDeliveryProblem, type DeliveryAudit } from "./email-workflow";
import { createHash } from "node:crypto";
import { productCandidates, effectiveProduct } from "./product-lines";
import { FOLLOWUP_DISABLED, isAutomaticFollowUp } from "@/lib/followup";
/**
 * 自动排队和自动发送共用的质量线、占位检查、日上限和错开发送游标。
 * 手动确认过的信不走这里的质量线；自动来源绕不过去。
 */
import { and, eq, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { FollowUpMarker } from "./followup";
import { manualMailboxBlock, resolveCampaignBrand } from "@/lib/company-bind";
import { poolIds } from "@/lib/autopilot/mailbox-pool";
import { resolveAutonomy } from "@/lib/autopilot/budget";
import { resolveUserTimezone, startOfZonedDay } from "@/lib/autopilot/send-time";
import { reviewOutreachEmail, type QualityReview } from "@/lib/email-quality";
import { factCorpus } from "@/lib/fact-corpus";
import { tenant } from "@/lib/tenancy";
import { tsParam } from "@/lib/sql-time";
import { checkOutreachSignature } from "@/lib/outreach-signature";
import { canAutoSend, findUnsendable } from "@/lib/write-email";
import { commercialPolicyIssues } from "./commercial-policy";
import { productClaimIssues } from "./product-catalog";
import type { TenantRepos } from "./tenancy";
import { mustCheckColdRecipient, outreachContactBlock, strictColdRecipientBlock } from "./email-contact-review";
import { isDemoFeedBrand, demofeedV7ResearchBlock } from "./demofeed-v7";
import { hasLinkedHumanReply } from "./inbox";
import { normalizeEmail } from "./email-kind";

/** 排队与实际投递都读取当前品牌政策，人工确认和旧草稿也不能绕过。 */
export async function mandatoryStoredBlock(t: TenantRepos, mail: Pick<MailBits, "companyId" | "subject" | "text"> & { id?: string; to?: string; campaignId?: string; parentId?: string; idempotencyKey?: string; scheduledTaskId?: string; followUpN?: number; origin?: string; salesStrategy?: unknown; manualApprovedAt?: Date | null; deliveryHistory?: DeliveryAudit[] }, bulk = false) {
  const approvalAt = mail.manualApprovedAt?.toISOString();
  bulk ||= !!approvalAt && !!mail.deliveryHistory?.some(event => event.action === "cold_bulk_approval" && event.note === approvalAt);
  const strict = await strictColdRecipientBlock(t, mail, bulk);
  if (strict) return strict;
  const contactBlock = await outreachContactBlock(t, mail);
  if (contactBlock) return contactBlock;
  if (!mail.companyId) return null;
  const company = await t.companies.get(mail.companyId);
  if (!company) return "邮件所属品牌不存在";
  const campaign = mail.campaignId ? await t.campaigns.get(mail.campaignId) : undefined;
  if ((mail.followUpN || 0) > 0 && mail.parentId) {
    const first = await t.emails.get(mail.parentId);
    if (first && await hasLinkedHumanReply(t, { id: first.id, companyId: first.companyId })) return "客户已有真人回复，停止开发序列跟进";
  }
  if (isDemoFeedBrand(company) && (bulk || !mail.manualApprovedAt) &&
      !mail.parentId && !(mail.followUpN || 0) && await mustCheckColdRecipient(t, mail)) {
    const recipients = mail.to ? await t.customers.list({
      where: eq(sql`lower(trim(${schema.customers.email}))`, normalizeEmail(mail.to)), limit: 2,
    }) : [];
    const lead = recipients.length === 1 ? recipients[0] : undefined;
    const job = campaign && mail.id ? await t.campaignJobs.find(and(
      eq(schema.campaignJobs.campaignId, campaign.id), eq(schema.campaignJobs.emailId, mail.id),
    )!) : undefined;
    const binding = lead && mail.to && (!mail.campaignId || job?.customerId === lead.id) ? {
      tenantId: t.userId, recipient: mail.to, subject: mail.subject, body: mail.text,
      companyId: company.id, campaignId: mail.campaignId || "", customerId: lead.id,
    } : undefined;
    const evidenceBlock = demofeedV7ResearchBlock(company, mail.salesStrategy, binding);
    if (evidenceBlock) return evidenceBlock;
  }
  const text = `${mail.subject}\n${mail.text}`;
  return [...commercialPolicyIssues(text, company.commercialPolicy),
    ...productClaimIssues(text, company.productCatalog, effectiveProduct(campaign?.product, company.product))].join("；") || null;
}

export type MailBits = FollowUpMarker & {
  createdAt?: Date;
  parentId?: string;
  id: string;
  to: string;
  subject: string;
  subjects: string;
  text: string;
  companyId?: string;
  campaignId?: string;
  scheduledTaskId?: string;
  origin?: string;
  salesStrategy?: unknown;
  deletedAt?: Date | string | null;
  deliveryIssue?: string;
  deliveryHistory?: DeliveryAudit[];
  status?: string;
  signatureText?: string;
  signatureImageId?: string;
  /** 这封信的目标语言；老数据没有这一列时按英文口径（历史行为） */
  language?: string;
  /**
   * 0111：人工确认时间。跟进信只有在人工点过之后才有值 ——
   * 自动跟进仍然是关闭的，这里只是让「人点了才发」的跟进信能过闸门。
   */
  manualApprovedAt?: Date | null;
};

function subjectList(raw: string, fallback: string) {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const items = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
      if (items.length) return items;
    }
  } catch {
    /* 单标题 */
  }
  return fallback.trim() ? [fallback.trim()] : [];
}

function endOfZonedDay(now: Date, timeZone?: string) {
  const start = startOfZonedDay(now, timeZone);
  return startOfZonedDay(new Date(start.getTime() + 36 * 60 * 60_000), timeZone);
}

/** 已发按发送日计，排队按计划发送日计。排到明天的信不占今天的名额。 */
export async function mailboxUsedToday(userId: string, smtpId: string, now: Date, timeZone?: string | null) {
  if (!smtpId) return 0;
  const zone = resolveUserTimezone(timeZone ?? undefined);
  const start = startOfZonedDay(now, zone);
  const end = endOfZonedDay(now, zone);
  return tenant(userId).emails.count(
    and(
      eq(schema.emails.smtpId, smtpId),
      sql`(
        (${hasDeliveryAttempt()}
          and coalesce(${schema.emails.sendingAt}, ${schema.emails.createdAt}) >= ${tsParam(start)}
          and coalesce(${schema.emails.sendingAt}, ${schema.emails.createdAt}) < ${tsParam(end)})
        or
        (${schema.emails.status} = 'queued'
          and coalesce(${schema.emails.scheduledAt}, ${schema.emails.createdAt}) >= ${tsParam(start)}
          and coalesce(${schema.emails.scheduledAt}, ${schema.emails.createdAt}) < ${tsParam(end)})
      )`,
    ),
  );
}

export async function reviewStoredOutreach(userId: string, mail: MailBits): Promise<QualityReview> {
  const t = tenant(userId);
  const people = await t.customers.list({ limit: 400 });
  const lead = await t.customers.find(sql`lower(${schema.customers.email}) = ${mail.to.toLowerCase()}`);
  // 按这封信所属的品牌评审（以前固定取账号里第一家公司，多品牌时用错了品类）
  const companies = mail.companyId ? [] : await t.companies.list({ limit: 2 });
  const company = mail.companyId ? await t.companies.get(mail.companyId) : companies.length === 1 ? companies[0] : undefined;
  const campaign = mail.campaignId ? await t.campaigns.get(mail.campaignId) : undefined;
  const products = productCandidates(effectiveProduct(campaign?.product, company?.product), campaign?.product ? "" : company?.mainCategories);
  // 只比较同品牌、同任务的历史首封；发送状态变化不会改变批次。排除自己、取消、回复、降级稿。
  const peers = (await t.emails.list({ where: and(eq(schema.emails.companyId, mail.companyId || company?.id || ""), eq(schema.emails.campaignId, mail.campaignId || "")), orderBy: [schema.emails.createdAt, schema.emails.id] }))
    .filter(other => other.id !== mail.id && !other.degraded && !other.parentId && !isAutomaticFollowUp(other)
      && !other.idempotencyKey.startsWith("reply:") && ["draft", "queued", "sending", "sent", "unknown"].includes(other.status)
      && (!mail.createdAt || other.createdAt < mail.createdAt || (other.createdAt.getTime() === mail.createdAt.getTime() && other.id < mail.id)))
    .slice(-40)
    .map(other => ({ id: other.id, company: people.find(c => c.email.toLowerCase() === other.to.toLowerCase())?.companyName || other.to,
      subjects: subjectList(other.subjects, other.subject), body: other.text, signatureText: other.signatureText || company?.signature }));
  const input = {

    subjects: subjectList(mail.subjects, mail.subject),
    body: mail.text,
    signatureText: mail.signatureText || company?.signature,
    signatureImageId: mail.signatureImageId,
    kind: mail.parentId || mail.idempotencyKey?.startsWith("reply:") ? "reply" as const : "first" as const,
    seller: { name: company?.name || "", products, foundedYear: company?.foundedYear ?? null },
    lead: { company: lead?.companyName || "", country: lead?.country || "", business: lead?.notes || "" },
    // 事实语料走统一白名单：档案里填的认证、差异化卖点、交付能力都算「有据」，不再一律判编造
    facts: factCorpus(company ? { ...company, product: effectiveProduct(campaign?.product, company.product), mainCategories: campaign?.product ? "" : company.mainCategories } : company, lead),
    contentExclusions: company?.contentExclusions || "",
    commercialPolicy: company?.commercialPolicy,
    productCatalog: company?.productCatalog,
    productScope: effectiveProduct(campaign?.product, company?.product),
    peers,
    batchCompleted: true,
    language: mail.language,
  };
  const review = reviewOutreachEmail(input);
  if (mail.companyId && !company) {
    review.hard_reasons.push("邮件所属品牌不存在，请重新选择品牌");
    review.hard_fail = true; review.confirmable = false; review.status = "不合格";
  }
  review.input_fingerprint = createHash("sha256").update(JSON.stringify({ input, rules: review.rule_version })).digest("hex");
  return review;
}

async function automaticQualityBlock(userId: string, mail: MailBits): Promise<string | null> {
  // 自动跟进仍然关闭；只有人工确认过的跟进信（manualApprovedAt）才继续往下走质检。
  if (isAutomaticFollowUp(mail) && !mail.manualApprovedAt) return FOLLOWUP_DISABLED;
  const leak = findUnsendable(mail.subject, mail.text, mail.language);
  if (leak) return `不能排队：${leak}`;
  const review = await reviewStoredOutreach(userId, mail);
  await tenant(userId).emails.update(mail.id, { qualityScore: review.final_score, qualityReport: JSON.stringify(review) });
  if (review.confirmable) return null;
  if (review.veto) return `开发信含未核实事实，已留草稿：${review.veto_reasons.join("、")}`;
  if (review.hard_fail) return `未通过硬性校验，已留草稿：${review.hard_reasons.join("、")}`;
  return `质量分 ${review.final_score}，未达 80，已留草稿`;
}

/** 自动排队前，检查内容质量和实际签名。 */
export async function outreachQueueBlock(userId: string, mail: MailBits): Promise<string | null> {
  if (mail.deletedAt || isDeliveryProblem({ status: mail.status || "", deliveryIssue: mail.deliveryIssue })) return "问题或已删除邮件必须人工核对后处理";
  return (await mandatoryStoredBlock(tenant(userId), mail)) || (await automaticQualityBlock(userId, mail)) || (await checkOutreachSignature(tenant(userId), mail)).error;
}

/**
 * 已人工确认的信走人工发送权限。自动来源仍须满足任务和质量条件。
 */
export async function autoSendBlock(
  userId: string,
  mail: MailBits & { origin: string; campaignId: string; scheduledTaskId: string; smtpId: string; followUpN: number; parentId: string; manualApprovedAt: Date | null },
): Promise<string | null> {
  // 0111：跟进信仍是「人点了才发」。没有 manualApprovedAt 的跟进（含将来任何自动触发）一律拦掉。
  if (isAutomaticFollowUp(mail) && !mail.manualApprovedAt) return FOLLOWUP_DISABLED;
  const leak = findUnsendable(mail.subject, mail.text, mail.language);
  if (leak) return `不能发送：${leak}`;
  const t = tenant(userId);
  const mandatory = await mandatoryStoredBlock(t, mail);
  if (mandatory) return mandatory;
  if (mail.manualApprovedAt || !canAutoSend(mail.origin)) return manualMailboxBlock(t, { ...mail, origin: "manual" });
  if (mail.scheduledTaskId) {
    const task = await t.scheduledTasks.get(mail.scheduledTaskId);
    if (!task || task.status !== "active") return "定时任务已暂停，已退回草稿";
  }
  if (!mail.campaignId) return "没有关联运行中的托管任务，已退回草稿";
  const campaign = await t.campaigns.get(mail.campaignId);
  if (!campaign || campaign.status !== "running" || resolveAutonomy(campaign) !== "send") {
    return "来源任务未在运行或不是全托管，已退回草稿";
  }
  const binding = await resolveCampaignBrand(t, campaign);
  if (!binding.company) return binding.reason;
  if (binding.company.id !== mail.companyId) return "草稿与任务品牌不一致，请重新核对";
  if (!poolIds(campaign).includes(mail.smtpId)) return "原发件邮箱不在当前任务邮箱池，请重新核对";
  return automaticQualityBlock(userId, mail);
}

export { plannedDeliveryAt as plannedSendAt } from "./mail-queue";

/** 给用户看的质量问题清单：编造/硬性问题在前，再按扣分多少列出前几条。 */
export function qualityIssues(review: QualityReview, max = 6): string[] {
  const out: string[] = [
    ...review.veto_reasons.map((r) => `含未核实事实：${r}`),
    ...review.hard_reasons.map((r) => `硬性问题：${r}`),
  ];
  const deductions = review.items
    .flatMap((it) => it.deductions.map((d) => ({ points: d.points, text: `${it.name}：${d.reason}（-${d.points}）` })))
    .sort((a, b) => b.points - a.points);
  for (const d of deductions) {
    if (out.length >= max) break;
    if (!out.includes(d.text)) out.push(d.text);
  }
  return out.slice(0, max);
}

/**
 * 手动确认/发送时的质量提示：不达标不再一律拦截，而是让用户看清问题后自己决定。
 * 自动托管仍走 outreachQueueBlock 的硬门槛。
 * 返回 null 表示可以继续；否则返回要给前端的 422 内容。
 */
export function manualQualityCheck(review: QualityReview, override: boolean) {
  if (review.mandatory_reasons?.length) return { error: review.mandatory_reasons.join("；"), score: review.final_score, issues: review.mandatory_reasons, review };
  if (review.confirmable || override) return null;
  const head = review.veto
    ? "这封信里有系统没能核实的说法，发出去可能被客户看出不实"
    : review.hard_fail
      ? "这封信没通过硬性检查"
      : `质量分 ${review.final_score}，低于建议的 80 分`;
  return { error: `${head}。确认仍要发送吗？`, needsConfirm: true as const, score: review.final_score, issues: qualityIssues(review), review };
}
