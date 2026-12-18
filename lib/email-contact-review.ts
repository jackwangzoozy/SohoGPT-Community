import { desc, eq, sql } from "drizzle-orm";
import { schema, type TenantRepos } from "./tenancy";
import { emailPurpose, excludedMailboxReason, normalizeEmail } from "./email-kind";
import { COLD_RECIPIENT_VERSION, isColdOutreach, recipientEligibility, recipientVerificationView, type RecipientEligibility, type RecipientLead } from "./outreach-recipient";

export const EMAIL_CONTACT_REVIEW_VERSION = "0108-purpose-v1";
type Lead = { id: string; email: string; emailConfidence: string; emailProvider: string; emailConfirmedAt: Date | string | null } & RecipientLead;
type Source = { channel: string; sourceUrl: string; evidence: string };
export type EmailContactView = {
  address: string; purpose: string; explanation: string; blockedReason: string;
  needsReview: boolean; reviewed: boolean; reviewNote: string; sourceUrls: string[];
  provider: string; verification: string;
  coldRecipient?: RecipientEligibility;
  recipientVerification?: ReturnType<typeof recipientVerificationView>;
};

function evidenceOf(source: Source): Record<string, unknown> {
  try { const value = JSON.parse(source.evidence); return value && typeof value === "object" && !Array.isArray(value) ? value : {}; } catch { return {}; }
}
function httpUrl(value: unknown): string {
  try { const url = new URL(String(value)); return ["http:", "https:"].includes(url.protocol) ? url.href : ""; } catch { return ""; }
}

/** 仅使用明确包含当前地址的证据。旧地址的验证、来源和人工确认不能冒充新地址。 */
export function emailContactView(lead: Lead | undefined, address: string, sources: Source[] = []): EmailContactView {
  const email = normalizeEmail(address), policy = emailPurpose(email);
  const matches = !!lead && normalizeEmail(lead.email) === email;
  const at = matches && lead.emailConfirmedAt ? new Date(lead.emailConfirmedAt).getTime() : 0;
  const entries = sources.map(s => ({ source: s, evidence: evidenceOf(s) }));
  const review = entries.find(({ source, evidence }) => source.channel === "email_review"
    && evidence.version === EMAIL_CONTACT_REVIEW_VERSION && evidence.address === email
    && evidence.purpose === policy.purpose && typeof evidence.note === "string" && evidence.note.trim().length >= 8
    && at > 0 && new Date(String(evidence.reviewedAt)).getTime() === at)?.evidence;
  const sourceUrls = [...new Set(entries.flatMap(({ source, evidence }) => {
    const addresses = JSON.stringify(evidence).match(/[^\s"<>\\]+@[^\s"<>\\]+/g) || [];
    if (!addresses.some(a => normalizeEmail(a.replace(/[,;)]$/, "")) === email)) return [];
    return [source.sourceUrl, ...(Array.isArray(evidence.sources) ? evidence.sources : [])].map(httpUrl).filter(Boolean);
  }))].slice(0, 6);
  const proof = recipientVerificationView(email, sources, Boolean(process.env.EMAIL_VERIFY_URL));
  const provider = matches ? lead.emailProvider : "";
  return { address: email, purpose: policy.label, explanation: policy.explanation, blockedReason: policy.blockedReason,
    needsReview: policy.needsReview && !review, reviewed: !!review, reviewNote: String(review?.note || ""), sourceUrls,
    coldRecipient: recipientEligibility(matches ? lead : undefined, email, sources, !!process.env.EMAIL_VERIFY_URL),
    provider: provider === "website" ? "官网采集" : provider === "tavily" ? "网页搜索（Tavily）" : provider || "来源未记录",
    recipientVerification: proof,
    verification: proof.fresh ? "逐地址独立核验有效；不保证最终送达"
      : proof.status === "catch_all" ? "全收域名，个人地址有效性仍不确定"
        : proof.status === "invalid" ? "独立核验未通过"
          : proof.status === "valid" ? "逐地址核验已过期"
            : proof.status === "not_configured" ? "未配置逐地址独立核验"
              : "未记录有效的逐地址独立核验" };
}

export async function readEmailContactView(t: TenantRepos, lead: Lead | undefined, address: string) {
  const sources = lead ? await t.leadSources.list({ where: eq(schema.leadSources.customerId, lead.id), orderBy: desc(schema.leadSources.createdAt), limit: 100 }) : [];
  return emailContactView(lead, address, sources);
}

export function isCorrespondence(mail: { parentId?: string; idempotencyKey?: string }) {
  return !!mail.parentId || !!mail.idempotencyKey?.startsWith("reply:");
}

/** 冷开发用途限制：队列入口与真正发送共用；正常往来回复沿用原流程。 */
export async function outreachContactBlock(t: TenantRepos, mail: { to?: string; campaignId?: string; parentId?: string; idempotencyKey?: string }) {
  if (!mail.to || isCorrespondence(mail)) return null;
  const blocked = excludedMailboxReason(mail.to);
  if (blocked) return blocked;
  if (!mail.campaignId || !emailPurpose(mail.to).needsReview) return null;
  const lead = await t.customers.find(eq(sql`lower(trim(${schema.customers.email}))`, normalizeEmail(mail.to)));
  const contact = await readEmailContactView(t, lead, mail.to);
  return contact.needsReview ? "收件邮箱用途待确认：请核对来源及采购合作或转交依据，再确认这个地址" : null;
}

type ColdRecipientMail = Parameters<typeof isColdOutreach>[0] & { id?: string; to?: string; companyId?: string; manualApprovedAt?: Date | null };

export async function mustCheckColdRecipient(t: TenantRepos, mail: ColdRecipientMail) {
  if (isColdOutreach(mail)) return true;
  if (isCorrespondence(mail) || !mail.id || !mail.companyId) return false;
  return !!await t.batchMemberships.find(eq(schema.batchMemberships.emailId, mail.id));
}
/** Used by every queue and delivery route; a content/quality override is never a recipient override. */
export async function strictColdRecipientBlock(t: TenantRepos, mail: ColdRecipientMail, bulk = false) {
  if (!(await mustCheckColdRecipient(t, mail))) return null;
  if (!mail.to) return "精准开发收件未核对：没有邮箱";
  const address = normalizeEmail(mail.to);
  const candidates = await t.customers.list({ where: eq(sql`lower(trim(${schema.customers.email}))`, address), limit: 2 });
  const contact = await readEmailContactView(t, candidates.length === 1 ? candidates[0] : undefined, address);
  const eligible = contact.coldRecipient!;
  return (!bulk && mail.manualApprovedAt ? eligible.manualEligible : eligible.autoEligible) ? null
    : eligible.reason || "精准开发收件未核对";
}

/** A human records employment/responsibility and ownership, never mailbox delivery. */
export async function saveColdContactIdentity(t: TenantRepos, lead: Lead, role: string, note: string, sourceUrl: string, at: Date) {
  await t.leadSources.insert({ id: crypto.randomUUID(), customerId: lead.id, runId: crypto.randomUUID(),
    actorId: "manual/contact-identity", channel: "contact_identity", sourceUrl: httpUrl(sourceUrl),
    evidence: JSON.stringify({ version: COLD_RECIPIENT_VERSION, address: normalizeEmail(lead.email), name: lead.contactName,
      companyName: lead.companyName, role, note, observedAt: at.toISOString() }), fields: JSON.stringify(["contactName"]), confidence: "manual", createdAt: at });
}

/** 必须在客户行锁内调用，和 emailConfirmedAt 一起落库。 */
export async function saveEmailContactReview(t: TenantRepos, lead: Lead, note: string, sourceUrl: string, at: Date) {
  await t.leadSources.insert({ id: crypto.randomUUID(), customerId: lead.id, runId: crypto.randomUUID(),
    actorId: "manual/email-review", channel: "email_review", sourceUrl: httpUrl(sourceUrl),
    evidence: JSON.stringify({ version: EMAIL_CONTACT_REVIEW_VERSION, address: normalizeEmail(lead.email), purpose: emailPurpose(lead.email).purpose,
      note: note.trim(), reviewedAt: at.toISOString() }), fields: JSON.stringify(["emailConfirmedAt"]), confidence: "manual", createdAt: at });
}
