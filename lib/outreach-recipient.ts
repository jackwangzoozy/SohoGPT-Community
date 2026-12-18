import { emailPurpose, excludedMailboxReason, normalizeEmail, sharedMailbox } from "./email-kind";
import { baseDomainOf, emailDomainOf, freeMailbox } from "./lead-identity";

export const COLD_RECIPIENT_VERSION = "cold-recipient-v1";
const DAY = 86_400_000;

type Dict = Record<string, unknown>;
type ColdMail = { campaignId?: string; scheduledTaskId?: string; parentId?: string; idempotencyKey?: string; followUpN?: number; origin?: string };
export type RecipientEvidence = { channel: string; evidence: string; sourceUrl: string };
export type RecipientLead = { email: string; contactName?: string; website?: string; companyName?: string; emailConfirmedAt?: Date | string | null };
export type RecipientEligibility = {
  code: "eligible" | "contact_missing" | "excluded" | "company_domain_mismatch" | "mailbox_unverified" | "person_unproven" | "purpose_unproven" | "single_purpose_review";
  reason: string; autoEligible: boolean; manualEligible: boolean;
};

export function isColdOutreach(mail: ColdMail) {
  const key = mail.idempotencyKey || "";
  // A cold follow-up may have a parent. A real threaded reply must not inherit cold prospect rules.
  if (key.startsWith("reply:")) return false;
  if (key.startsWith("follow:") || (mail.followUpN || 0) > 0) return true;
  if (mail.parentId) return false;
  return !!(mail.campaignId || mail.scheduledTaskId || key.startsWith("lead:") ||
    key.startsWith("tavily-batch:") || mail.origin === "autopilot" || mail.origin === "scheduled");
}

function hostOf(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const u = new URL(/^https?:\/\//i.test(value.trim()) ? value.trim() : "https://" + value.trim());
    return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password ? u.hostname.toLowerCase().replace(/\.+$/, "") : "";
  } catch { return ""; }
}

export function onCompanySite(source: unknown, website: string) {
  const site = baseDomainOf(hostOf(website)), host = hostOf(source);
  return !!(site && host && (host === site || host.endsWith("." + site)));
}

export function isRelevantProcurementRole(title: string) {
  return !!title.trim() && !/\b(?:former|retired|ex[- ]|previous)\b|(?:前任|曾任|退休)/i.test(title) &&
    /\b(?:buyer|buying|procurement|purchasing|sourcing|category (?:lead|manager|director|head)|merchandising|founder|co-owner|owner|chief executive|ceo|managing director)\b|采购|寻源|品类负责人|创始人|店主/i.test(title);
}

const obj = (value: unknown): Dict => value && typeof value === "object" && !Array.isArray(value) ? value as Dict : {};
const str = (value: unknown) => typeof value === "string" ? value.trim() : "";
const norm = (value: unknown) => str(value).normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
function evidenceOf(source: RecipientEvidence) {
  try { return obj(JSON.parse(source.evidence)); } catch { return {}; }
}
export function recipientProofTimestamp(at: unknown): number {
  if (typeof at === "number") return Number.isFinite(at) ? at : Number.NaN;
  const value = str(at);
  if (/^\d{13}$/.test(value)) return Number(value);
  return /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : Number.NaN;
}
function recent(at: unknown, days: number, now: number) {
  const n = recipientProofTimestamp(at);
  return Number.isFinite(n) && n <= now && now - n <= days * DAY;
}

export function recipientProofVerified(proof: Dict, address: string, now = Date.now()) {
  return proof.version === COLD_RECIPIENT_VERSION && normalizeEmail(str(proof.address)) === normalizeEmail(address) &&
    proof.status === "valid" && recent(proof.checkedAt, 30, now);
}

export function decideColdRecipient(input: {
  address: string; website: string; hasContact: boolean; personProven: boolean; mailboxVerified: boolean; manuallyReviewed: boolean;
}): RecipientEligibility {
  const result = (code: RecipientEligibility["code"], reason: string, autoEligible = false, manualEligible = false) =>
    ({ code, reason, autoEligible, manualEligible });
  const excluded = excludedMailboxReason(input.address);
  if (excluded) return result("excluded", excluded);
  if (!input.hasContact) return result("contact_missing", "精准开发收件未核对：没有唯一匹配的客户档案");
  const toDomain = baseDomainOf(emailDomainOf(input.address)), siteDomain = baseDomainOf(hostOf(input.website));
  if (!toDomain || !siteDomain || toDomain !== siteDomain || freeMailbox(input.address))
    return result("company_domain_mismatch", "精准开发收件未核对：邮箱与客户官网归属不一致或不明");
  if (!input.mailboxVerified) return result("mailbox_unverified", "精准开发收件未核对：缺少 30 天内有效的逐地址验证；MX、全收域与未知状态不算");
  if (sharedMailbox(input.address) || emailPurpose(input.address).purpose !== "person") {
    if (!input.manuallyReviewed) return result("purpose_unproven", "共享或部门邮箱需要官网用途依据，并逐封人工确认；不能批量或自动发送");
    return result("single_purpose_review", "已记录共享邮箱用途与来源，仅允许逐封人工确认", false, true);
  }
  if (!input.personProven) return result("person_unproven", "精准开发收件未核对：缺少能证明此邮箱对应当前采购相关负责人的来源");
  return result("eligible", "", true, true);
}

function latestExactRecipientProof(entries: { source: RecipientEvidence; data: Dict }[], address: string) {
  return entries.filter(({ source, data }) => source.channel === "recipient_verify" &&
    normalizeEmail(str(data.address)) === normalizeEmail(address) && data.version === COLD_RECIPIENT_VERSION &&
    Number.isFinite(recipientProofTimestamp(data.checkedAt)))
    .sort((a, b) => recipientProofTimestamp(b.data.checkedAt) - recipientProofTimestamp(a.data.checkedAt))[0];
}

export function recipientVerificationView(address: string, sources: RecipientEvidence[], configured: boolean, now = Date.now()) {
  const proof = latestExactRecipientProof(sources.map(source => ({ source, data: evidenceOf(source) })), address)?.data;
  if (!configured || !proof) return { status: configured ? "not_requested" : "not_configured", at: null, method: "", fresh: false };
  const status = ["valid","invalid","catch_all","unknown"].includes(str(proof.status)) ? str(proof.status) : "unknown";
  const timestamp = recipientProofTimestamp(proof.checkedAt);
  return { status, at: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null, method: str(proof.method),
    fresh: recipientProofVerified(proof, address, now) };
}

/** Only the newest exact-address proof is authoritative; a later invalid, unknown or catch-all check supersedes a valid one. */
export function recipientEligibility(lead: RecipientLead | undefined, address: string, sources: RecipientEvidence[],
  verifierConfigured: boolean, now = Date.now()): RecipientEligibility {
  const email = normalizeEmail(address), website = lead?.website || "";
  const hasContact = !!lead && normalizeEmail(lead.email) === email;
  const entries = sources.map(source => ({ source, data: evidenceOf(source) }));
  const mostRecentCheck = latestExactRecipientProof(entries, email);
  const mailboxVerified = verifierConfigured && !!mostRecentCheck && recipientProofVerified(mostRecentCheck.data, email, now);
  const confirmed = lead?.emailConfirmedAt ? new Date(lead.emailConfirmedAt).getTime() : Number.NaN;
  const manuallyReviewed = entries.some(({ source, data }) => source.channel === "email_review" &&
    normalizeEmail(str(data.address)) === email && data.purpose === emailPurpose(address).purpose &&
    str(data.note).length >= 8 && Date.parse(str(data.reviewedAt)) === confirmed &&
    recent(data.reviewedAt, 90, now) && onCompanySite(source.sourceUrl, website));
  const personProven = !!norm(lead?.contactName) && entries.some(({ source, data }) => {
    if (source.channel !== "contact_identity" || data.version !== COLD_RECIPIENT_VERSION ||
      Date.parse(str(data.observedAt)) !== confirmed || !recent(data.observedAt, 90, now)) return false;
    return normalizeEmail(str(data.address)) === email && norm(data.name) === norm(lead?.contactName) &&
      norm(data.companyName) === norm(lead?.companyName) && !!norm(data.companyName) &&
      isRelevantProcurementRole(str(data.role)) && onCompanySite(source.sourceUrl, website);
  });
  return decideColdRecipient({ address, website, hasContact, personProven, mailboxVerified, manuallyReviewed });
}
