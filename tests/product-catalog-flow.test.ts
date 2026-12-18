import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";
import { POST as settings, GET as getSettings } from "../app/api/settings/route";
import { POST as emails } from "../app/api/emails/route";
import { ProductFactSchema } from "../lib/product-catalog";
import { tenant } from "../lib/tenancy";
import { reviewStoredOutreach, manualQualityCheck, mandatoryStoredBlock } from "../lib/send-gate";

before(setupDb);
after(teardownDb);
const p = ProductFactSchema.parse({ sku: "PAW-QX-MS021", name: "22cm Stainless-Steel Slow Bowl", productLine: "Slow feeder bowls", material: "304 stainless steel", wholesaleMoq: 48, sourceDocument: "Catalog", sourcePage: 20, sourceQuote: "MOQ 48 pcs", status: "verified" });

test("产品资料经公司保存入口落库，错误 MOQ 不能人工覆盖，更新条件使旧草稿失效", async () => {
  const u = await createUser();
  const saved = await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", name: "Test Brand", product: "Slow feeder bowls", signature: "Morgan\nTest Brand", productCatalog: [p] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const companyId = String(saved.json.id);
  const t = tenant(u.id);
  const smtpId = await createTestMailbox(u, companyId);
  const response = await call(emails, "POST", "/api/emails", { cookie: u.cookie, body: { action: "compose", companyId, smtpId, to: "buyer@buyer.test", subject: "Feeding range", text: "MS021 starts at 4 units." } });
  assert.equal(response.status, 200);
  const mail = (await t.emails.get(String(response.json.id)))!;
  const review = await reviewStoredOutreach(u.id, mail);
  assert.match(manualQualityCheck(review, true)!.error, /MOQ/);
  assert.match((await mandatoryStoredBlock(t, mail))!, /MOQ/);
  const corrected = { ...mail, text: "MS021 starts at 48 units." };
  assert.equal(await mandatoryStoredBlock(t, corrected), null);
  await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", id: companyId, name: "Test Brand", product: "Slow feeder bowls", productCatalog: [{ ...p, status: "needs_review" }] } });
  assert.match((await mandatoryStoredBlock(t, corrected))!, /尚未核实/);
  const other = await createUser();
  const foreign = await call(getSettings, "GET", "/api/settings", { cookie: other.cookie });
  assert.deepEqual(foreign.json.companies, []);
});

test("缺来源、重复 SKU 和错误字段类型不能进入产品库，旧客户端不清空资料", async () => {
  const u = await createUser();
  for (const productCatalog of [[{ ...p, sourceDocument: "" }], [p, p], [{ ...p, wholesaleMoq: "48" }]]) {
    const response = await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", name: "Test Brand", productCatalog } });
    assert.equal(response.status, 400);
  }
  const saved = await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", name: "Test Brand", productCatalog: [p] } });
  await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", id: saved.json.id, name: "Renamed Brand" } });
  assert.deepEqual((await tenant(u.id).companies.get(String(saved.json.id)))?.productCatalog, [p]);
});
