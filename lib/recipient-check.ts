import { promises as dns } from "node:dns";
import { domainToASCII } from "node:url";
import { and, desc, eq, sql } from "drizzle-orm";
import { schema, type TenantRepos } from "./tenancy";
import { junkMailboxReason, excludedMailboxReason } from "./email-kind";
import { isCorrespondence } from "./email-contact-review";
import { COLD_RECIPIENT_VERSION, recipientProofTimestamp } from "./outreach-recipient";

type Verification = "valid" | "invalid" | "catch_all" | "unknown";
export type RecipientCheck = { address: string; reason: string; risk: "" | "catch_all" | "unknown"; verified?: true };
export type RecipientVerification = {
  status: Verification | "not_configured" | "not_requested";
  source: "provider" | "cache" | "dns" | "none";
  checkedAt?: string;
  providerCalled?: boolean;
};
export type ReviewedRecipient = RecipientCheck & { verification: RecipientVerification };
const proofInflight = new Map<string, Promise<ReviewedRecipient>>();
const HOUR = 60 * 60_000;
const CACHE_MS: Record<Verification, number> = { valid: 7 * 24 * HOUR, invalid: 24 * HOUR, catch_all: 24 * HOUR, unknown: 15 * 60_000 };

async function verify(address: string): Promise<Verification | undefined> {
  const url = process.env.EMAIL_VERIFY_URL;
  if (!url) return undefined;
  try {
    const response = await fetch(url, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", ...(process.env.EMAIL_VERIFY_TOKEN ? { Authorization: "Bearer " + process.env.EMAIL_VERIFY_TOKEN } : {}) },
      body: JSON.stringify({ email: address }),
    });
    if (!response.ok) return "unknown";
    const { status } = await response.json();
    return ["valid", "invalid", "catch_all", "unknown"].includes(status) ? status : "unknown";
  } catch {
    return "unknown";
  }
}

async function mxProblem(address: string) {
  const rawDomain = address.slice(address.lastIndexOf("@") + 1);
  const domain = domainToASCII(rawDomain);
  const labels = domain.split(".");
  if (!/^[^@\s]+@[^@\s]+$/.test(address) || /[/:?#\\%]/.test(rawDomain) || domain.length > 253 ||
      labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    return "邮箱域名无效";
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const records = await Promise.race([
      dns.resolveMx(domain),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("DNS timeout")), 5000); }),
    ]);
    return records.some((record) => record.exchange && record.exchange !== ".") ? "" : "邮箱域名无效";
  } catch (error) {
    return ["ENODATA", "ENOTFOUND"].includes((error as NodeJS.ErrnoException).code || "")
      ? "邮箱域名无效" : "MX 查询暂时失败，请稍后重试";
  } finally {
    clearTimeout(timer);
  }
}

/** Only a definitive rejection labels the matching current customer address. Temporary DNS failures are retryable. */
export async function checkRecipient(t: TenantRepos, raw: string, options: { externalVerification?: boolean } = {}): Promise<RecipientCheck> {
  const address = raw.trim().toLowerCase();
  /**
   * 结构性垃圾先拦：compose / revise / 换收件人这几条路不经过 excludedMailboxReason，
   * 只看 MX 会让 `facebook@…`、`emailhello@…` 一路走到发送。这类地址连验证服务都不用问。
   */
  const junk = junkMailboxReason(address);
  let reason = junk || (await mxProblem(address));
  // 官网优先的手动背调只做 DNS/MX；未知不能冒充邮箱已存在。
  const status = reason ? undefined : options.externalVerification === false ? "unknown" : await verify(address);
  if (status === "invalid") reason = "邮箱验证无效";
  const verified = status === "valid";
  if (junk || !reason || reason === "邮箱域名无效" || status === "invalid") {
    await t.customers.updateWhere(and(eq(sql`lower(trim(${schema.customers.email}))`, address),
      sql`(${schema.customers.emailIssue} <> ${reason} OR ${schema.customers.issueAddress} <> ${reason ? address : ""} OR (${verified} AND ${schema.customers.emailConfidence} <> 'verified'))`)!, {
      emailIssue: reason, issueAddress: reason ? address : "",
      ...(verified ? { emailConfidence: "verified" } : {}),
    });
  }
  return { address, reason, risk: status === "catch_all" || status === "unknown" ? status : "", ...(verified ? { verified: true } : {}) };
}

function reviewedOutcome(address: string, verification: RecipientVerification, issue = ""): ReviewedRecipient {
  const status = verification.status;
  return { address, reason: issue || (status === "invalid" ? "邮箱验证无效" : ""),
    risk: status === "unknown" || status === "catch_all" ? status : "",
    ...(status === "valid" ? { verified: true as const } : {}), verification };
}

async function latestRecipientProof(t: TenantRepos, customerId: string, address: string) {
  const rows = await t.leadSources.list({ where: and(eq(schema.leadSources.customerId, customerId),
    eq(schema.leadSources.channel, "recipient_verify"))!, orderBy: desc(schema.leadSources.createdAt), limit: 50 });
  const exact = rows.flatMap((row) => {
    try {
      const proof = JSON.parse(row.evidence);
      return proof?.version === COLD_RECIPIENT_VERSION && String(proof.address || "").trim().toLowerCase() === address &&
        ["valid", "invalid", "catch_all", "unknown"].includes(proof.status) && Number.isFinite(recipientProofTimestamp(proof.checkedAt))
        ? [{ ...proof, checkedAt: recipientProofTimestamp(proof.checkedAt) }] : [];
    } catch { return []; }
  }).sort((a, b) => b.checkedAt - a.checkedAt)[0] as {status: Verification; checkedAt: number; method?: string; issue?: string} | undefined;
  return exact;
}

/** Explicit, role-independent mailbox check. It never finds a person or triggers a send. */
export async function verifyRecipientForContact(t: TenantRepos, customerId: string, raw: string, options: { force?: boolean } = {}): Promise<ReviewedRecipient> {
  const address = raw.trim().toLowerCase();
  if (!process.env.EMAIL_VERIFY_URL) return reviewedOutcome(address, { status: "not_configured", source: "none" });
  const getUnique = () => t.customers.list({
    where: eq(sql`lower(trim(${schema.customers.email}))`, address), limit: 2,
  });
  const current = await getUnique();
  if (current.length !== 1 || current[0]?.id !== customerId)
    return reviewedOutcome(address, { status: "unknown", source: "none" }, "当前邮箱未唯一绑定此客户，未调用验证服务");
  const key = customerId + ":" + address;
  const active = proofInflight.get(key);
  if (active) {
    const shared = await active;
    return { ...shared, verification: { ...shared.verification, source: "cache", providerCalled: false } };
  }
  const lookup = (async () => {
    const proof = options.force ? undefined : await latestRecipientProof(t, customerId, address);
    if (proof?.method === "configured_provider" && Date.now() - proof.checkedAt >= 0 &&
      Date.now() - proof.checkedAt <= CACHE_MS[proof.status]) {
      return reviewedOutcome(address, { status: proof.status, source: "cache", checkedAt: new Date(proof.checkedAt).toISOString(), providerCalled: false }, proof.issue);
    }
    const junk = excludedMailboxReason(address) || junkMailboxReason(address);
    const mx = junk || await mxProblem(address);
    const providerCalled = !mx;
    const status: Verification = mx ? (junk || mx === "邮箱域名无效" ? "invalid" : "unknown") : (await verify(address)) || "unknown";
    const issue = mx || (status === "invalid" ? "邮箱验证无效" : "");
    const at = new Date();
    const latest = await getUnique();
    if (latest.length !== 1 || latest[0]?.id !== customerId) {
      return reviewedOutcome(address, { status: "unknown", source: providerCalled ? "provider" : "dns", providerCalled },
        "验证期间收件地址已变化，未沿用旧地址结果");
    }
    await t.leadSources.insert({
      id: crypto.randomUUID(), customerId, runId: crypto.randomUUID(), actorId: providerCalled ? "configured/mailbox-verifier" : "self/mx",
      channel: "recipient_verify", sourceUrl: "", fields: "[]",
      evidence: JSON.stringify({ version: COLD_RECIPIENT_VERSION, address, status, checkedAt: at.getTime(), issue,
        method: providerCalled ? "configured_provider" : "dns", providerCalled }),
      confidence: status === "valid" ? "high" : "low", createdAt: at,
    });
    await t.customers.updateWhere(and(eq(schema.customers.id, customerId), eq(sql`lower(trim(${schema.customers.email}))`, address))!, {
      emailIssue: status === "invalid" ? issue : "", issueAddress: status === "invalid" ? address : "",
      emailConfidence: status === "valid" ? "verified" : status === "catch_all" ? "accept_all" : "unknown",
    });
    return reviewedOutcome(address, { status, source: providerCalled ? "provider" : "dns", checkedAt: at.toISOString(), providerCalled }, issue);
  })();
  proofInflight.set(key, lookup);
  try { return await lookup; }
  finally { if (proofInflight.get(key) === lookup) proofInflight.delete(key); }
}

/** Old drafts and queued mail predate write-time validation. Validate them before their first delivery. */
export async function checkStoredRecipient(t: TenantRepos, mail: { id: string; to: string; recipientCheckedAddress: string; parentId?: string; idempotencyKey?: string }) {
  // 已缓存的是连通性结果，不能跳过后来新增的用途限制。
  const purposeBlock = !isCorrespondence(mail) && excludedMailboxReason(mail.to);
  if (purposeBlock) return purposeBlock;
  if (mail.recipientCheckedAddress && mail.recipientCheckedAddress === mail.to.trim().toLowerCase()) return "";
  const recipient = await checkRecipient(t, mail.to);
  if (recipient.reason) return recipient.reason;
  await t.emails.update(mail.id, { recipientCheckedAddress: recipient.address, recipientRisk: recipient.risk, recipientRiskApproved: false });
  return recipient.risk ? "收件邮箱有风险，请重新确认" : "";
}
