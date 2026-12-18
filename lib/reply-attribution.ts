/** Conservative attribution of a buyer using another address in an existing outbound thread. */
import { emailDomainOf, freeMailbox } from "./lead-identity";

const MAX_IDS = 16;
const MAX_AGE_MS = 180 * 24 * 60 * 60_000;
const MAX_DRIFT_MS = 5 * 60_000;
const ID = /^[^<>@\s\x00-\x1f\x7f]+@[^<>@\s\x00-\x1f\x7f]+$/;

export function canonicalMessageId(value: string): string {
  const id = value.trim().replace(/^<([^<>]+)>$/, "$1").trim();
  return id.length <= 320 && ID.test(id) ? id : "";
}

export function threadMessageIds(inReplyTo: unknown, references: unknown): string[] {
  const parse = (header: unknown) => (Array.isArray(header) ? header.slice(-MAX_IDS) : [header])
    .flatMap((value) => {
      if (typeof value !== "string") return [];
      const source = value.slice(0, 16_384);
      const bracketed = [...source.matchAll(/<([^<>\r\n]+)>/g)].map((m) => m[1]!);
      return (bracketed.length ? bracketed : [source]).map(canonicalMessageId).filter(Boolean);
    });
  // RFC References lists oldest first. Prefer the direct parent, then newest references.
  return [...new Set([...parse(inReplyTo), ...parse(references).reverse()])].slice(0, MAX_IDS);
}

export interface ThreadOutbound {
  id: string;
  messageId: string;
  to: string;
  companyId: string;
  smtpId: string;
  status: string;
  from: string;
  parentId: string;
  sentAt: Date;
}

export interface ThreadInbound {
  sender: string;
  /** IDs of tenant SMTP boxes using the same verified receiving address. */
  accountIds: readonly string[];
  /** Allowed sending brands from the receiving account binding. */
  companyIds: readonly string[];
  receivedAt: Date;
  ids: readonly string[];
}

const normalizedAddress = (email: string) => email.trim().toLowerCase();
const sameBuyerMailbox = (first: string, second: string) => {
  const a = normalizedAddress(first);
  const b = normalizedAddress(second);
  if (a && a === b) return true;
  // Exact host, not arbitrary suffix or public registrable-domain guessing.
  const host = emailDomainOf(a);
  return Boolean(host && host === emailDomainOf(b) && !freeMailbox(a) && !freeMailbox(b));
};

export function linkedReplyOutbound<T extends ThreadOutbound>(inbound: ThreadInbound, candidates: readonly T[]): T | null {
  const order = new Map(inbound.ids.map((id, index) => [id, index]));
  const now = inbound.receivedAt.getTime();
  if (!Number.isFinite(now)) return null;
  const eligible = candidates.filter((mail) => {
    const age = now - mail.sentAt.getTime();
    return order.has(canonicalMessageId(mail.messageId)) && mail.status === "sent" && !mail.from &&
      Boolean(mail.companyId) && inbound.accountIds.includes(mail.smtpId) &&
      (!inbound.companyIds.length || inbound.companyIds.includes(mail.companyId)) &&
      age >= -MAX_DRIFT_MS && age <= MAX_AGE_MS && sameBuyerMailbox(inbound.sender, mail.to);
  });
  // A conflicting eligible header cannot link two customers or brands.
  const scopes = new Set(eligible.map((mail) => `${mail.companyId}\0${normalizedAddress(mail.to)}`));
  if (scopes.size !== 1) return null;
  eligible.sort((a, b) => order.get(canonicalMessageId(a.messageId))! - order.get(canonicalMessageId(b.messageId))!);
  return eligible[0] ?? null;
}
