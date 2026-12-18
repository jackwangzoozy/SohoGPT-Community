import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { after, before, test } from "node:test";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import { resolveCampaignBrand } from "../lib/company-bind";
import { tenant } from "../lib/tenancy";
import { POST as settings } from "../app/api/settings/route";
import { POST as campaigns } from "../app/api/autopilot/campaigns/route";
import { POST as action } from "../app/api/autopilot/campaigns/[id]/route";
import { GET as preflight } from "../app/api/autopilot/preflight/route";
import { POST as customers } from "../app/api/customers/route";
import { sendEmailNow } from "../lib/mail";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import { runCampaigns } from "../lib/autopilot/tick";

before(setupDb);
after(teardownDb);

// Run the operator's exact SELECT inside a real read-only transaction.
async function checkAudit(id: string, empty: boolean, dangling: boolean, conflict: boolean) {
  if (!process.env.TEST_DATABASE_URL) return;
  const sql = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  try {
    const rows = await sql.begin("read only", (tx) => tx.unsafe(readFileSync("scripts/brand-binding-audit.sql", "utf8")));
    const row = rows.find((r) => r.task_id === id);
    assert.ok(row);
    assert.deepEqual(Object.keys(row).sort(), [
      "task_id", "tenant_id", "brand_id", "brand_name", "mailbox_brand_ids",
      "is_empty", "is_dangling", "multi_brand_conflict",
    ].sort(), "the audit must disclose only the requested task fields");
    assert.deepEqual([row.is_empty, row.is_dangling, row.multi_brand_conflict], [empty, dangling, conflict]);
  } finally {
    await sql.end();
  }
}

for (const names of [["Linen", "Fire"], ["Fire", "Linen"]]) {
  test(`旧任务不能猜品牌，品牌创建顺序 ${names.join("/")}`, async () => {
    const u = await createUser();
    const t = tenant(u.id);
    const save = (body: object) => call(settings, "POST", "/api/settings", { cookie: u.cookie, body });
    const brands: Record<string, string> = {};
    for (const name of names) {
      const r = await save({ action: "company.save", name, product: name + " supplies", advantage: "short production runs", signature: "Signed " + name });
      assert.equal(r.status, 200);
      brands[name] = String(r.json.id);
    }
    const box = { action: "smtp.save", email: "test@example.org", user: "test", host: "smtp.example.org", port: 465, secretEnv: "TEST_MAIL", dailyLimit: 20 };
    const saved = await save({ ...box, companyIds: [brands.Linen] });
    assert.equal(saved.status, 200);
    const smtpId = String(saved.json.id);
    const body = { countries: ["沙特"], buyerTypes: ["分销商"], smtpId };
    const make = (extra: object) => call(campaigns, "POST", "/api/autopilot/campaigns", { cookie: u.cookie, body: { ...body, ...extra } });
    const draft = await make({});
    assert.equal(draft.status, 200);
    const id = String(draft.json.id);
    const start = () => call(action, "POST", "/api/autopilot/campaigns/" + id, { cookie: u.cookie, params: { id }, body: { action: "start" } });
    assert.equal((await t.campaigns.get(id))?.companyId, "");
    assert.equal((await start()).status, 409, "a unique mailbox brand still needs explicit selection");
    const customer = await call(customers, "POST", "/api/customers", { cookie: u.cookie, body: {
      action: "create", companyName: "Palace Hotel", email: "buyer@hotel.test", country: "沙特",
      notes: "Palace Hotel needs Fire supplies for a documented purchasing program covering 200 hotel rooms",
    } });
    assert.equal(customer.status, 200);
    const leadId = (customer.json.customer as { id: string }).id;
    const other = await createUser();
    const foreign = await call(settings, "POST", "/api/settings", { cookie: other.cookie, body: { action: "company.save", name: "Foreign" } });
    const foreignId = String(foreign.json.id);
    const foreignBox = await call(settings, "POST", "/api/settings", { cookie: other.cookie, body: { ...box, companyIds: [foreignId] } });
    assert.equal(foreignBox.status, 200);
    assert.equal((await make({ companyId: brands.Linen, smtpIds: [smtpId, foreignBox.json.id] })).status, 400);
    assert.equal((await make({ companyId: foreignId })).status, 400);
    assert.equal((await save({ ...box, id: smtpId, companyIds: [foreignId] })).status, 400);

    const second = await save({ ...box, email: "second@example.org", companyIds: [brands.Fire] });
    const pool = [smtpId, String(second.json.id)];
    assert.equal((await make({ companyId: brands.Linen, smtpIds: pool })).status, 400);
    const conflict = await call(preflight, "GET", "/api/autopilot/preflight", {
      cookie: u.cookie, query: { companyId: brands.Linen, smtpIds: JSON.stringify(pool), smtpId },
    });
    assert.match(JSON.stringify(conflict.json.blocks), /共同品牌/);
    await t.campaigns.update(id, { smtpIds: JSON.stringify(pool) }); // historical conflicting pool
    await checkAudit(id, true, false, true);
    assert.equal((await start()).status, 409);
    // A dangling task reference does not make the disjoint mailbox pool compatible.
    await t.campaigns.update(id, { companyId: foreignId });
    await checkAudit(id, false, true, true);
    assert.equal((await start()).status, 409);
    await t.campaigns.update(id, { companyId: "", smtpIds: JSON.stringify([smtpId]) });
    // Recreate a historical broken reference by deleting the once-valid mailbox brand.
    await save({ action: "company.delete", id: brands.Linen });
    await checkAudit(id, true, true, false);
    assert.equal(await draftPersonalized(u.id, leadId, id), null);
    assert.equal((await start()).status, 409);
    await t.campaigns.update(id, { status: "running" });
    await runCampaigns();
    assert.equal((await t.campaigns.get(id))?.status, "paused");
    assert.equal(await t.emails.count(), 0);
    assert.equal(await t.campaignJobs.count(), 0);
    assert.equal((await t.me())?.credits, 1000);
    const pre = await call(preflight, "GET", "/api/autopilot/preflight", { cookie: u.cookie, query: { smtpId } });
    assert.equal(pre.json.ready, false);
    assert.match(JSON.stringify(pre.json.blocks), /品牌/);
    assert.equal((await save({ ...box, id: smtpId, companyIds: [brands.Linen] })).status, 400);
    assert.equal((await make({ companyId: brands.Fire })).status, 400);
    assert.equal((await save({ ...box, id: smtpId, companyIds: [brands.Fire] })).status, 200);
    const alternative = await save({ action: "company.save", name: "Replacement Linen", signature: "Other signer" });
    assert.equal(alternative.status, 200);
    assert.equal((await save({ ...box, id: smtpId, companyIds: [alternative.json.id, brands.Fire] })).status, 200);
    assert.equal((await start()).status, 409);
    const resumed = await call(action, "POST", "/api/autopilot/campaigns/" + id, {
      cookie: u.cookie, params: { id }, body: { action: "resume", companyId: brands.Fire },
    });
    assert.equal(resumed.status, 200);
    await checkAudit(id, false, false, false);
    const result = await draftPersonalized(u.id, leadId, id, "autopilot", async (messages) => {
      const mail = mockEmailFromMessages(messages);
      assert.ok(mail);
      assert.match(JSON.stringify(messages), /Fire supplies/);
      return JSON.stringify(mail);
    });
    assert.ok(result?.id, JSON.stringify(result));
    const mail = await t.emails.get(result.id);
    assert.equal(mail?.companyId, brands.Fire);
    assert.equal(mail?.smtpId, smtpId);
    const research = await t.leadResearches.get(mail!.researchId);
    const snapshot = JSON.parse(mail!.researchSnapshot);
    assert.equal(snapshot.business, research?.business);
    await t.leadResearches.update(mail!.researchId, { business: "Later research" });
    assert.deepEqual(JSON.parse((await t.emails.get(result.id))!.researchSnapshot), snapshot);
    assert.match(mail?.text ?? "", /Signed Fire/);
    await t.campaigns.update(id, { autonomy: "send" });
    await t.emails.update(result.id, { status: "queued" });
    await save({ ...box, id: smtpId, companyIds: [alternative.json.id] });
    await assert.rejects(sendEmailNow(u.id, result.id), /共同品牌/);
    assert.equal((await t.emails.get(result.id))?.status, "draft");
  });
}


test("历史邮箱地址和品牌绑定都为空时，也必须重新选品牌", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const save = (body: object) => call(settings, "POST", "/api/settings", { cookie: u.cookie, body });
  const brand = await save({ action: "company.save", name: "Explicit brand" });
  const box = await save({ action: "smtp.save", email: "test@example.org", user: "test", host: "smtp.example.org",
    port: 465, secretEnv: "TEST_MAIL", dailyLimit: 20, companyIds: [] });
  assert.equal(brand.status, 200);
  assert.equal(box.status, 200);
  const smtpId = String(box.json.id);
  await t.smtpAccounts.update(smtpId, { email: "" }); // A legacy row the current settings form does not create.
  const binding = await resolveCampaignBrand(t, { companyId: String(brand.json.id), smtpId });
  assert.equal(binding.company, null);
  assert.match(binding.reason, /未绑定品牌/);
});
