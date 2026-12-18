/**
 * 收件分类：退信已由 detectBounce 处理；客户回复按意图推进阶段。
 * 拒绝 / 退订进入禁止联系；报价中、成交不降级。
 */
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import { addressesOf, recordCustomerEvent } from "@/lib/customers";
import { classifyReply, stageForIntent, type ReplyIntent } from "@/lib/intent";
import { tenant, type TenantRepos } from "@/lib/tenancy";
import { detectBounce, type BounceInput } from "@/lib/bounce";

const DAEMON = /^(mailer-daemon|mail-daemon|mailerdaemon|postmaster|mdaemon|bounce[s]?)@/i;
const AUTO_SUBJECT = /out of office|automatic reply|auto-?reply|automatische antwort|自动回复|外出自动|不在办公室/i;

function headerValue(mail: BounceInput, name: string): string {
  const v = mail.headers?.get(name);
  if (!v) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(String).join(",");
  return String(v);
}

export const INBOX_ATTRIBUTION_REVIEW = "待核对回复归属";

/** New received rows keep parentId only for validated, non-ambiguous thread replies. */
export async function hasLinkedHumanReply(s: TenantRepos, first: { id: string; companyId?: string }) {
  return Boolean(await s.emails.find(and(eq(schema.emails.parentId, first.id),
    eq(schema.emails.status, "received"), isNotNull(schema.emails.replyProcessedAt),
    first.companyId ? eq(schema.emails.companyId, first.companyId) : undefined,
    sql`${schema.emails.replyIntent} not in ('', '自动回复')`)!));
}

const norm = (a: string) => a.trim().replace(/^<|>$/g, "").toLowerCase();

export function isAutoReply(mail: BounceInput): boolean {
  const auto = headerValue(mail, "auto-submitted").trim();
  if (auto && auto.toLowerCase() !== "no") return true;
  if (/^(bulk|junk|list)$/i.test(headerValue(mail, "precedence").trim())) return true;
  return AUTO_SUBJECT.test(mail.subject ?? "");
}

/** 客户本人的回信地址；退信、自动回复、自己的邮箱返回 null。 */
export function replySender(mail: BounceInput, ownAddresses: string[] = []): string | null {
  if (detectBounce(mail, ownAddresses)) return null;
  if (isAutoReply(mail)) return null;
  const addr = norm(mail.from?.value?.[0]?.address ?? "");
  if (!addr || DAEMON.test(addr)) return null;
  const own = new Set(ownAddresses.map(norm));
  if (own.has(addr)) return null;
  return addr;
}

export type ReplyHit = {
  from: string;
  subject?: string;
  text?: string;
  emailId?: string;
  intent?: ReplyIntent;
  detail?: string;
};

function asHit(item: string | ReplyHit): ReplyHit {
  return typeof item === "string" ? { from: item } : item;
}

async function applyReplyCustomers(
  s: TenantRepos,
  matched: { id: string; stage: string }[],
  address: string,
  classified: { intent: ReplyIntent; detail: string },
  emailId: string,
  outreach?: { to: string; companyId: string },
) {
  for (const c of matched) {
    const fresh = await s.customers.get(c.id);
    if (!fresh) continue;
    // A delayed out-of-office notice cannot clear a threaded human response or reopen follow-ups.
    if (classified.intent === "自动回复" && fresh.replyIntent && fresh.replyIntent !== "自动回复") continue;
    const decided = stageForIntent(fresh.stage, classified.intent);
    const patch: { stage?: string; updatedAt: Date; replyIntent: string; lastContactAt: Date } = {
      updatedAt: new Date(),
      replyIntent: classified.intent,
      lastContactAt: new Date(),
    };
    if (decided.stage !== fresh.stage) patch.stage = decided.stage;
    await s.customers.update(c.id, patch);
    await recordCustomerEvent(s, c.id, "reply_intent", {
      intent: classified.intent,
      detail: classified.detail,
      from: address,
      emailId,
    });
    if (decided.stage !== fresh.stage) {
      await recordCustomerEvent(s, c.id, "stage_changed", {
        from: fresh.stage,
        to: decided.stage,
        reason: "reply",
        intent: classified.intent,
        detail: address,
      });
    }
  }
  if (classified.intent === "自动回复") return;
  const to = norm(outreach?.to || address);
  // A genuine opt-out must apply to its sender even without a unique CRM record.
  // Only a positively attributed thread may also cancel or suppress a different address.
  if (matched.length || outreach) await s.emails.updateWhere(
    and(eq(sql`lower(${schema.emails.to})`, to),
      outreach?.companyId ? eq(schema.emails.companyId, outreach.companyId) : undefined,
      inArray(schema.emails.followUpN, [1, 2]), inArray(schema.emails.status, ["queued", "draft"]))!,
    { status: "cancelled", error: "客户已经回复，已停止未发送跟进" },
  );
  if (classified.intent === "拒绝" || classified.intent === "退订") {
    const recipients = [...new Set([address, to])];
    for (const recipient of recipients) {
      if (!(await s.suppressed.count(eq(schema.suppressed.email, recipient)))) {
        await s.suppressed.insert({ id: crypto.randomUUID(), email: recipient, createdAt: new Date() });
      }
    }
    await s.emails.updateWhere(
      and(inArray(sql`lower(${schema.emails.to})`, recipients), inArray(schema.emails.status, ["queued", "draft"]))!,
      { status: "cancelled", error: classified.intent === "退订" ? "客户退订" : "客户拒绝，已停止联系" },
    );
  }
}

/** 收到客户回复：按意图改阶段，写入邮件字段和客户事件。只给地址时按「其他」处理。 */
export async function applyReplies(userId: string, input: Array<string | ReplyHit>) {
  const hits = input.map(asHit).filter((h) => norm(h.from));
  if (!hits.length) return [];
  const t = tenant(userId);
  const updated: { customerId: string; from: string; email: string; intent: ReplyIntent; stage: string }[] = [];
  const customers = await t.customers.list();
  for (const hit of hits) {
    const address = norm(hit.from);
    const classified = hit.intent
      ? { intent: hit.intent, detail: hit.detail || "" }
      : await classifyReply(hit.subject || "", hit.text || "");
    const emailId = hit.emailId;
    const existingMail = emailId ? await t.emails.get(emailId) : undefined;
    if (emailId && (!existingMail || existingMail.status !== "received" || norm(existingMail.from) !== address)) continue;
    if (existingMail?.replyProcessedAt) continue;
    const parent = existingMail?.parentId ? await t.emails.get(existingMail.parentId) : undefined;
    const outreach = parent?.status === "sent" && !parent.from && parent.companyId === existingMail?.companyId
      ? parent
      : undefined;
    const matches = customers.filter((c) => addressesOf(c).emails.includes(norm(outreach?.to ?? address)));
    const aliasCollision = outreach && norm(outreach.to) !== address && customers.some((c) =>
      !matches.some((match) => match.id === c.id) && addressesOf(c).emails.includes(address));
    // Legacy exact-address attribution remains; do not guess between candidates or alternate addresses.
    const matched = matches.length === 1 && !aliasCollision ? matches : [];
    const review = !matched.length && classified.intent !== "自动回复";
    const detail = review ? INBOX_ATTRIBUTION_REVIEW + (classified.detail ? "；" + classified.detail : "") : classified.detail;
    if (emailId && existingMail) {
      let claimed = false;
      await t.atomic(async (s) => {
        const won = await s.emails.updateWhere(
          and(eq(schema.emails.id, emailId), isNull(schema.emails.replyProcessedAt))!,
          { replyIntent: classified.intent, replyIntentDetail: detail, replyProcessedAt: new Date(),
            ...(review ? { parentId: "" } : {}) },
        );
        if (!won) return;
        claimed = true;
        await applyReplyCustomers(s, matched, address, classified, emailId, (!review ? outreach : undefined) ??
          (existingMail.companyId ? { to: address, companyId: existingMail.companyId } : undefined));
      });
      if (!claimed) continue;
    } else {
      await t.atomic(async (s) => {
        await applyReplyCustomers(s, matched, address, classified, "");
      });
    }
    for (const c of matched) {
      const next = stageForIntent(c.stage, classified.intent);
      updated.push({ customerId: c.id, from: c.stage, email: address, intent: classified.intent, stage: next.stage });
    }
  }
  return updated;
}
