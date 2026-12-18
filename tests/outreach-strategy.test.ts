import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseOutreachStrategy, salesAdvantages } from "../lib/outreach-strategy";
import { ProductCatalogSchema } from "../lib/product-catalog";
import packageData from "./fixtures/catalog.json";
import type { ResearchDraft } from "../lib/research";

const research = (business: string): ResearchDraft => ({ business, evidence: [{ channel: "content", sourceUrl: "https://buyer.test/products", excerpt: business }], contacts: [], social: [], fitScore: 80, fitReasons: [], gaps: [], status: "ready" });
const base = { product: "慢食碗", advantage: "Low-MOQ small wholesale orders; Private-label customization workflow; Our own factory has huge capacity", commercialPolicy: { sellerRole: "platform" as const }, catalog: ProductCatalogSchema.parse(packageData.productCatalog) };

test("卖点根据买家经营事实选择，不按调用次数轮换，任务范围不扩张", () => {
  const input = { ...base, research: research("An online retailer selling silicone slow feeder bowls and lick mats.") };
  const a = chooseOutreachStrategy(input);
  const b = chooseOutreachStrategy(input);
  assert.deepEqual(a, b);
  assert.match(a.strategy.advantage, /Low-MOQ/);
  assert.equal(a.strategy.ctaId, "shortlist");
  assert.ok(a.products.every(p => p.productLine === "Slow feeder bowls"));
  assert.ok(a.products.some(p => p.material === "silicone"));
  assert.equal(a.strategy.customerEvidence?.sourceUrl, "https://buyer.test/products");
  const brand = chooseOutreachStrategy({ ...base, research: research("We are a private-label brand selling slow feeder bowls.") });
  assert.match(brand.strategy.advantage, /Private-label/);
  assert.equal(brand.strategy.ctaId, "specs");
});

test("新品新闻不压过真实产品原文；薄证据不编采购机会", () => {
  const r = research("We distribute slow feeder bowls to pet stores.");
  r.evidence.unshift({ channel: "news", sourceUrl: "https://buyer.test/news", excerpt: "We opened a new office last week and welcomed our team." });
  const out = chooseOutreachStrategy({ ...base, research: r });
  assert.equal(out.strategy.customerEvidence?.sourceUrl, "https://buyer.test/products");
  assert.equal(out.strategy.ctaId, "pricing");
  const thin = chooseOutreachStrategy({ ...base, research: { ...r, business: "Buyer", evidence: [] } });
  assert.equal(thin.strategy.customerEvidence, null);
  assert.match(thin.strategy.opportunity, /不声称/);
});

test("编号优势的标题和说明不被拆成无关条目", () => {
  assert.deepEqual(salesAdvantages("01. Low MOQ\nSmall wholesale orders reduce initial inventory.\n02. Private label\nA verified customization workflow."), ["Low MOQ: Small wholesale orders reduce initial inventory.", "Private label: A verified customization workflow."]);
});
