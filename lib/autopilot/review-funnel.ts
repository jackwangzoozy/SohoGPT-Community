import { canonicalMessageId } from "../reply-attribution";
import { baseDomainOf } from "../lead-identity";

export type CampaignOutcome = { accepted: number; unknown: number; human: number; positive: number; bounceMarked: number };
export type CampaignReviewSummary = { leads: number; named: number; contactReady: number; buyerEvidence: number; verifiedProduct: number; reviewReady: number };
type ReviewLead = { contactName?: string; review: { autoContact: boolean; buyerUrl: string; productVerified: boolean; evidenceReady: boolean } };
export function summarizeCampaignReview(rows: readonly ReviewLead[]): CampaignReviewSummary {
  return {
    leads: rows.length,
    named: rows.filter(l => l.contactName?.trim()).length,
    contactReady: rows.filter(l => l.review.autoContact).length,
    buyerEvidence: rows.filter(l => l.review.buyerUrl).length,
    verifiedProduct: rows.filter(l => l.review.productVerified).length,
    reviewReady: rows.filter(l => l.review.evidenceReady).length,
  };
}

export function isCampaignDeliveryAccepted(status: string, messageId: string, history?: readonly { status: string; messageId: string }[]) {
  return status === "sent" && !!canonicalMessageId(messageId) ||
    !!history?.some(event => event.status === "sent" && canonicalMessageId(event.messageId));
}

/** Stable cohort for a no-send review: earliest discovered unique companies, not just the successful drafts. */
export function campaignReviewSample(rows: readonly { id: string; website: string; companyName: string; foundAt: string }[], limit = 30): string[] {
  const seen = new Set<string>(), ids: string[] = [];
  for (const row of [...rows].sort((a, b) => a.foundAt.localeCompare(b.foundAt) || a.id.localeCompare(b.id))) {
    if (ids.length >= limit) break;
    let domain = "";
    try { domain = baseDomainOf(new URL(/^https?:/i.test(row.website) ? row.website : "https://" + row.website).hostname); } catch { /* not a verified website */ }
    const name = row.companyName.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
    const key = domain ? "domain:" + domain : name ? "name:" + name : "id:" + row.id;
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(row.id);
  }
  return ids;
}
