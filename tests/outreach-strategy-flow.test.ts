import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import { POST as settings } from "../app/api/settings/route";
import { POST as customers } from "../app/api/customers/route";
import { tenant } from "../lib/tenancy";
import { composeLeadDraft, draftPersonalized } from "../lib/autopilot/pipeline";
import { generationFixture } from "./autopilot-fixture";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import { STRATEGY_VERSION } from "../lib/outreach-strategy";
import { STYLE_VERSION, outboundBody } from "../lib/write-email";
import { ProductFactSchema } from "../lib/product-catalog";

before(async () => { process.env.LEAD_ENRICH = "off"; await setupDb(); });
after(teardownDb);

test("托管真实写信入口持久化策略，内部选品说明不进入发信正文", async () => {
  const f = await generationFixture();
  const result = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", async messages => JSON.stringify(mockEmailFromMessages(messages)));
  assert.ok(result?.id, JSON.stringify(result));
  const mail = (await f.t.emails.get(result.id))!;
  assert.equal(mail.salesStrategy.version, STRATEGY_VERSION);
  assert.equal(mail.styleVersion, STYLE_VERSION);
  assert.match(mail.personalization, /选品与写信依据/);
  assert.doesNotMatch(outboundBody(mail.text), /选品与写信依据/);
});

test("具体 SKU 资料、客户证据和策略一起进入模型，生成与完整质检认可同一 MOQ", async () => {
  const u = await createUser();
  const product = ProductFactSchema.parse({ sku: "PAW-QX-MS021", name: "22cm Stainless-Steel Slow Bowl", productLine: "Slow feeder bowls", material: "304 stainless steel", wholesaleMoq: 48, sourceDocument: "Catalog", sourcePage: 20, sourceQuote: "MOQ 48 pcs", status: "verified" });
  const saved = await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", name: "Test Brand", product: "Slow feeder bowls", advantage: "Small wholesale orders", signature: "Morgan\nTest Brand", productCatalog: [product], commercialPolicy: { freeSamples: "forbid", sellerRole: "platform" } } });
  const companyId = String(saved.json.id);
  const created = await call(customers, "POST", "/api/customers", { cookie: u.cookie, body: { action: "create", companyName: "Pet Store", country: "US", email: "buyer@buyer.test", notes: "An online retailer selling silicone slow feeder bowls and lick mats.", companyId } });
  const t = tenant(u.id);
  const lead = (await t.customers.get(String((created.json.customer as { id: string }).id)))!;
  const company = (await t.companies.get(companyId))!;
  const r = { business: lead.notes, evidence: [{ channel: "content", sourceUrl: "https://buyer.test/products", excerpt: lead.notes }], contacts: [], social: [], fitScore: 85, fitReasons: [], gaps: [], status: "ready" as const };
  const out = await composeLeadDraft(u.id, lead, company, company.product, r, "", async messages => {
    const data = JSON.parse(messages[1].content);
    assert.equal(data.company.productCatalog[0].wholesaleMoq, 48);
    assert.equal(data.salesStrategy.ctaId, "shortlist");
    return JSON.stringify({ subjects: ["Slow feeder options", "Bowls for your pet store", "Feeding range comparison"], body: "Your store carries silicone slow feeder bowls and lick mats.\n\nTest Brand supplies slow feeder bowls for pet retailers.\n\nMS021 starts at 48 units.\n\nWould a shortlist of designs be useful?", personalization: "根据客户经营慢食碗选择对应型号", follow1: "", follow2: "" });
  });
  assert.equal(out.written.degraded, false, JSON.stringify(out.review));
  assert.equal(out.review?.confirmable, true);
  assert.deepEqual(out.salesStrategy.usedProductSkus, [product.sku]);
});
