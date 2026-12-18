import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeCampaignOutcome, type ReviewMail } from "../lib/autopilot/review-outcome";
import { campaignReviewSample, summarizeCampaignReview } from "../lib/autopilot/review-funnel";

const base: ReviewMail = {
  id: "first", to: "buyer@example.test", from: "", status: "sent", companyId: "brand",
  messageId: "<one@sender.test>", parentId: "", followUpN: 0, deliveryIssue: "",
};
const response: ReviewMail = {
  ...base, id: "inbound", from: "purchasing@example.test", status: "received",
  parentId: "first", replyProcessedAt: new Date(), replyIntent: "询价",
};

test("counts unique accepted first recipients and qualified replies, not follow-ups, autoresponders or unlinked mail", () => {
  const sent = [
    base,
    { ...base, id: "dup", to: " BUYER@example.test ", messageId: "<two@sender.test>" },
    { ...base, id: "draft", to: "draft@example.test", status: "draft", messageId: "" },
    { ...base, id: "follow", to: "other@example.test", followUpN: 1 },
    { ...base, id: "uncertain", to: "unknown@example.test", status: "unknown" },
    { ...base, id: "missing-id", to: "legacy@example.test", messageId: "" },
    { ...base, id: "archived", to: "archived@example.test", status: "cancelled", messageId: "", error: "退信：地址无效",
      deliveryHistory: [{ status: "sent", messageId: "<original@sender.test>" }] },
    { ...base, id: "unsent-dead", to: "dead@example.test", status: "draft", messageId: "", error: "退信：地址无效" },
  ];
  assert.deepEqual(summarizeCampaignOutcome(sent, [
    response, { ...response, id: "second" }, { ...response, parentId: "archived", replyIntent: "自动回复" },
    { ...response, parentId: "archived", companyId: "other" }, { ...response, parentId: "draft" },
    { ...response, parentId: "" }, { ...response, parentId: "archived", replyProcessedAt: null },
  ]), { accepted: 2, unknown: 2, human: 1, positive: 1, bounceMarked: 1 });
});

test("a negative human response is attributed but not reported as positive", () => {
  assert.deepEqual(summarizeCampaignOutcome([base], [{ ...response, replyIntent: "暂不需要" }]),
    { accepted: 1, unknown: 0, human: 1, positive: 0, bounceMarked: 0 });
});

test("30 offline cases expose partial evidence without promoting it to ready", () => {
  const rows = Array.from({ length: 30 }, (_, n) => ({
    contactName: n < 24 ? "Case " + n : "",
    review: { autoContact: n < 12, buyerUrl: n % 2 === 0 ? "https://buyer.test/products/sku" : "",
      productVerified: n % 4 === 0, evidenceReady: n < 12 && n % 4 === 0 },
  }));
  assert.deepEqual(summarizeCampaignReview(rows), { leads: 30, named: 24, contactReady: 12, buyerEvidence: 15, verifiedProduct: 8, reviewReady: 3 });
});

test("review sample is capped, stable and keeps the earliest record for a repeated buying company", () => {
  const items = Array.from({ length: 35 }, (_, n) => ({ id: "row-" + n, foundAt: new Date(n * 1_000).toISOString(),
    website: n === 1 ? "https://shop.buyer0.test" : "https://buyer" + n + ".test", companyName: "Buyers " + n }));
  const ids = campaignReviewSample(items.reverse());
  assert.equal(ids.length, 30);
  assert.deepEqual(ids.slice(0, 3), ["row-0", "row-2", "row-3"]);
  assert.ok(!ids.includes("row-34"));
});
