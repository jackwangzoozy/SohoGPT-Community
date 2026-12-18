import { isCampaignDeliveryAccepted, type CampaignOutcome } from "./review-funnel";
import { canonicalMessageId } from "../reply-attribution";
import { normalizeEmail } from "../email-kind";

type Audit = { status: string; messageId: string; error?: string };
export type ReviewMail = {
  id: string; to: string; from: string; status: string; companyId: string;
  messageId: string; followUpN: number; parentId: string; deliveryIssue: string;
  error?: string; replyIntent?: string; replyProcessedAt?: Date | null;
  deliveryHistory?: readonly Audit[];
};
const positive = new Set(["询价", "要样品", "要目录", "感兴趣"]);
const accepted = (m: ReviewMail) => isCampaignDeliveryAccepted(m.status, m.messageId, m.deliveryHistory);
const unknown = (m: ReviewMail) => m.status === "unknown" || m.deliveryIssue === "unknown"
  || m.status === "sent" && !canonicalMessageId(m.messageId);

/** First messages only; an SMTP acknowledgement does not prove inbox placement. */
export function summarizeCampaignOutcome(outbound: readonly ReviewMail[], replies: readonly ReviewMail[]): CampaignOutcome {
  const first = outbound.filter(m => !m.from && m.followUpN === 0 && normalizeEmail(m.to));
  const firstById = new Map(first.filter(accepted).map(m => [m.id, m]));
  const reached = new Set([...firstById.values()].map(m => normalizeEmail(m.to)));
  const bounced = new Set(first.filter(m => accepted(m) && (m.error?.startsWith("退信：") ||
    m.deliveryHistory?.some(event => event.error?.startsWith("退信：")))).map(m => normalizeEmail(m.to)));
  const uncertain = new Set(first.filter(m => !accepted(m) && unknown(m) && !reached.has(normalizeEmail(m.to))).map(m => normalizeEmail(m.to)));
  const human = new Set<string>(), interested = new Set<string>();
  for (const mail of replies) {
    if (mail.status !== "received" || !mail.from || !mail.replyProcessedAt || !mail.replyIntent || mail.replyIntent === "自动回复") continue;
    const parent = firstById.get(mail.parentId);
    if (!parent || !parent.companyId || parent.companyId !== mail.companyId) continue;
    const address = normalizeEmail(parent.to);
    human.add(address);
    if (positive.has(mail.replyIntent)) interested.add(address);
  }
  return { accepted: reached.size, unknown: uncertain.size, human: human.size, positive: interested.size, bounceMarked: bounced.size };
}
