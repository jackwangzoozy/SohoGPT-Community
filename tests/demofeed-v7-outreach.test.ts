import { test } from "node:test";
import assert from "node:assert/strict";
import { withPersonalization } from "../lib/personalization-note";
import { bindDemoFeedV7Draft, demofeedV7, demofeedV7Evidence, demofeedV7ResearchBlock, demofeedV7Candidates } from "../lib/demofeed-v7";

const brand = { name: "DEMOFEED", website: "https://demo-pet.example/" };
const scope = "Pet water fountains";
const website = "https://buyer.example";
const now = new Date("2026-12-17T00:00:00Z");
const listing = {
  channel: "content",
  capturedAt: "2026-12-16T00:00:00Z",
  sourceUrl: "https://buyer.example/products/4l-wireless-stainless-steel-pet-fountain",
  excerpt: "4 L Wireless Stainless Steel Pet Water Fountain. $49.99. Add to cart."
};

test("V7.0 preserves 285 distinct variants, PDF pages and commercial states without prices", () => {
  assert.equal(demofeedV7.records.length, 285);
  assert.equal(new Set(demofeedV7.records.map(p => p.sku)).size, 285);
  assert.equal(new Set(demofeedV7.records.map(p => p.series)).size, 14);
  assert.equal(demofeedV7.records.filter(p => p.kind === "core").length, 87);
  assert.equal(demofeedV7.records.filter(p => p.kind === "rfq").length, 198);
  assert.ok(demofeedV7.records.every(p => p.page >= 1 && p.page <= 105));
  assert.ok(demofeedV7.records.filter(p => p.kind === "rfq").every(p => p.websiteUrl.endsWith("/pages/contact") && !p.material));
});
test("fresh buyer-owned listing with concrete matching variant becomes an evidence card", () => {
  const result = demofeedV7Evidence(scope, website, [listing], now);
  assert.ok(result?.product?.sku);
  assert.match(result.product.name, /4\s*L/i);
  assert.equal(result.product.price, null);
  assert.equal(result.product.wholesaleMoq, null);
  assert.equal(result.card.buyerUrl, listing.sourceUrl);
  const draft = { recipient: "buyer@buyer.example", companyId: "org", campaignId: "campaign", customerId: "customer", tenantId: "tenant", subject: "Water fountain", body: "Hi Buyer,\n\nYou carry a 4 L wireless stainless steel water fountain.\n\nWe make model " + result.product.sku + ".\n\nWould a short spec comparison help?" };
  const strategy = { evidenceCard: result.card, usedProductSkus: [result.product.sku] };
  assert.ok(demofeedV7ResearchBlock(brand, strategy, draft, now)); // local catalog alone is only a review candidate
  const proof = {
    web: { source: "demofeed-website" as const, sku: result.product.sku, url: result.product.productUrl, checkedAt: now.toISOString() },
    kb: { source: "demofeed-kb-b" as const, sku: result.product.sku, officialUrl: result.product.productUrl, knowledgeBaseId: "kb", documentId: "doc", checkedAt: now.toISOString() },
  };
  const confirmed = { ...strategy, corroboration: proof, draftBinding: bindDemoFeedV7Draft(result.card, proof, draft) };
  assert.equal(demofeedV7ResearchBlock(brand, confirmed, draft, now), null);
  assert.ok(demofeedV7ResearchBlock(brand, confirmed, { ...draft, customerId: "wrong" }, now));
  assert.ok(demofeedV7ResearchBlock(brand, confirmed, { ...draft, tenantId: "wrong" }, now));
  assert.ok(demofeedV7ResearchBlock(brand, confirmed, { ...draft, recipient: "different@buyer.example" }, now));
  const noteOnly = { ...draft, body: withPersonalization("A different offer", result.product.sku) };
  assert.ok(demofeedV7ResearchBlock(brand, { ...confirmed, draftBinding: bindDemoFeedV7Draft(result.card, proof, noteOnly) }, noteOnly, now));
  const generic = { ...draft, body: "Hi Buyer,\n\nWe make " + result.product.sku + ". Interested?" };
  assert.ok(demofeedV7ResearchBlock(brand, { ...confirmed, draftBinding: bindDemoFeedV7Draft(result.card, proof, generic) }, generic, now));
  const unsupported = { ...draft, body: draft.body + " price USD 19.99." };
  assert.ok(demofeedV7ResearchBlock(brand, { ...confirmed, draftBinding: bindDemoFeedV7Draft(result.card, proof, unsupported) }, unsupported, now));
  assert.ok(demofeedV7ResearchBlock(brand, confirmed, { ...draft, body: draft.body + "\nEdited" }, now));
  assert.ok(demofeedV7ResearchBlock(brand, confirmed, draft, new Date("2026-12-18T01:00:00Z")));
});
test("home/category, stale, snippet, unavailable, unrelated and off-domain evidence never qualify", () => {
  for (const candidate of [
    { ...listing, sourceUrl: "https://buyer.example/collections/pet-water-fountains" },
    { ...listing, sourceUrl: "https://buyer.example.evil.invalid/products/4l-wireless-stainless-steel-pet-fountain" },
    { ...listing, capturedAt: "2026-09-01T00:00:00Z" },
    { ...listing, channel: "search" },
    { ...listing, excerpt: "4 L Wireless Stainless Steel Pet Water Fountain. Currently unavailable. $49.99." },
    { ...listing, excerpt: "4 L Pet Food Storage. $49.99. Add to cart." },
  ]) assert.equal(demofeedV7Evidence(scope, website, [candidate], now), null);
  assert.ok(demofeedV7ResearchBlock(brand, undefined, undefined, now));
  assert.equal(demofeedV7ResearchBlock({ name: "Another Company", website: "https://different.example" }, undefined, undefined, now), null);
});
test("RFQ rows are recognized for review, never verified products or send evidence", () => {
  const result = demofeedV7Candidates("Pet puzzle feeders");
  assert.ok(result.some(p => p.kind === "rfq"));
  assert.equal(demofeedV7ResearchBlock(brand, { evidenceCard: { provider: "DEMOFEED-V7.0", sku: result.find(p => p.kind === "rfq")?.sku } }, undefined, now) !== null, true);
});
