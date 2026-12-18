import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createUser, createTestBrand, setupDb, teardownDb } from "./helpers";
import { POST as customers } from "../app/api/customers/route";
import { POST as drafts } from "../app/api/drafts/route";
import { batchDraftCustomer, draftNullNote } from "../lib/customer-batch-draft";
import { batchDraftSummary } from "../lib/customer-batch-summary";
import { tenant } from "../lib/tenancy";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";

before(async () => { process.env.MAIL_SEND_MODE = "redirect"; process.env.LEAD_ENRICH = "off"; await setupDb(); });
after(teardownDb);

async function fixture(email = `buyer@${crypto.randomUUID()}.test`) {
  const user = await createUser(); const companyId = await createTestBrand(user); const t = tenant(user.id);
  await t.companies.update(companyId, { product: "hotel linen", advantage: "short hotel runs", buyerPersonas: '["hotel"]' });
  const created = await call(customers, "POST", "/api/customers", { cookie: user.cookie, body: { action: "create", companyId,
    companyName: "Palace Hotel Supply", email, country: "US", notes: "hotel linen rooms for a documented purchasing program" } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  return { user, t, companyId, id: (created.json.customer as { id: string }).id };
}

test("批量入口没有邮箱时明确跳过，不产生草稿或发送计划", async () => {
  const f = await fixture("");
  const r = await call(drafts, "POST", "/api/drafts", { cookie: f.user.cookie, body: { customerId: f.id, companyId: f.companyId, batch: true } });
  assert.equal(r.status, 200); assert.equal(r.json.status, "skipped"); assert.match(String(r.json.reason), /没有收件邮箱/);
  assert.equal((await f.t.emails.list()).length, 0);
});

test("批量起草沿用正式写信引擎，只保存草稿，重复点击跳过而不造第二封", async () => {
  const f = await fixture();
  // 人工判断也必须保留，并且仍经过正式写信、质量检查和幂等写入。
  await f.t.customers.update(f.id, { qualifiedBy: "user", qualified: true });
  const r = await batchDraftCustomer(f.user.id, f.id, f.companyId, async m => JSON.stringify(mockEmailFromMessages(m)));
  assert.equal(r.status, "drafted", JSON.stringify(r)); assert.ok(r.id);
  const [mail] = await f.t.emails.list();
  assert.equal(mail.status, "draft"); assert.equal(mail.companyId, f.companyId); assert.equal(mail.campaignId, "");
  assert.equal(mail.manualApprovedAt, null); assert.equal(mail.scheduledAt, null); assert.equal(mail.origin, "manual");
  const again = await batchDraftCustomer(f.user.id, f.id, f.companyId, async () => { throw new Error("不应再次调模型"); });
  assert.equal(again.status, "skipped"); assert.equal((await f.t.emails.list()).length, 1);
  assert.deepEqual(batchDraftSummary([r, again]), { drafted: 1, skipped: 1, failed: 0, pending: 0 });
});

test("批量入口拦住跨账号客户、跨账号品牌及未关联品牌，禁止联系也不能起草", async () => {
  const f = await fixture(); const other = await createUser(); const otherBrand = await createTestBrand(other);
  const foreignCustomer = await call(drafts, "POST", "/api/drafts", { cookie: other.cookie, body: { customerId: f.id, companyId: otherBrand, batch: true } });
  assert.equal(foreignCustomer.status, 404);
  const foreignBrand = await call(drafts, "POST", "/api/drafts", { cookie: f.user.cookie, body: { customerId: f.id, companyId: otherBrand, batch: true } });
  assert.equal(foreignBrand.status, 404);
  const unlinkedBrand = await createTestBrand(f.user);
  assert.equal((await call(drafts, "POST", "/api/drafts", { cookie: f.user.cookie, body: { customerId: f.id, companyId: unlinkedBrand, batch: true } })).status, 409);
  const c = (await f.t.customers.get(f.id))!;
  await f.t.suppressed.insert({ id: crypto.randomUUID(), email: c.email, createdAt: new Date() });
  const r = await batchDraftCustomer(f.user.id, f.id, f.companyId, async () => { throw new Error("禁止联系不调写信模型"); });
  assert.equal(r.status, "skipped"); assert.equal((await f.t.emails.list()).length, 0);
});

/**
 * 2026-11-27 P0：名录模式。
 *
 * 展会/海关名单里的客户通常只有公司名和邮箱，没有官网。以前一律走「官网优先 → Apify 补查」，
 * 每家要两轮平台搜索（单轮实测约 1 分钟），而且抓回来的候选页多为 403 或纯 JS 空壳，
 * 最后还判「身份依据不足」。名录模式直接按已知资料写，不再抓、不再搜。
 */
test("名录模式：没有官网也直接起草，且一次平台搜索都不发起", async () => {
  const f = await fixture();
  assert.equal((await f.t.customers.get(f.id))!.website, "", "这家客户本来就没有官网");
  const r = await batchDraftCustomer(f.user.id, f.id, f.companyId, async m => JSON.stringify(mockEmailFromMessages(m)), { researchMode: "directory" });
  assert.equal(r.status, "drafted", JSON.stringify(r));
  assert.match(String(r.reason), /名单资料/);
  assert.equal((await f.t.actorRuns.list()).length, 0, "名录模式不得调用 Apify");
  const [mail] = await f.t.emails.list();
  assert.equal(mail.status, "draft");
  assert.equal(mail.manualApprovedAt, null, "草稿仍需人工确认");
  assert.equal(mail.scheduledAt, null);
});

test("自动模式：没有官网的客户直接写，不落到 Apify 排队", async () => {
  const f = await fixture();
  const r = await batchDraftCustomer(f.user.id, f.id, f.companyId, async m => JSON.stringify(mockEmailFromMessages(m)), { researchMode: "auto" });
  assert.equal(r.status, "drafted", JSON.stringify(r));
  assert.equal((await f.t.actorRuns.list()).length, 0);
});

test("名录模式仍然拦住禁止联系地址，不放宽硬性排除", async () => {
  const f = await fixture();
  const c = (await f.t.customers.get(f.id))!;
  await f.t.suppressed.insert({ id: crypto.randomUUID(), email: c.email, createdAt: new Date() });
  const r = await batchDraftCustomer(f.user.id, f.id, f.companyId, async () => { throw new Error("禁止联系不得调模型"); }, { researchMode: "directory" });
  assert.equal(r.status, "skipped", JSON.stringify(r));
  assert.match(String(r.reason), /禁止联系/);
  assert.equal((await f.t.emails.list()).length, 0);
});

/**
 * 生成降级时的结算备注必须带上原因。
 *
 * 2026-12-01 的真实 SSE E2E 里两条都只留下 `draft_null:degraded`，`onDiagnostic` 传来的
 * detail（可能是「正文 111 词，超过 50」这种能直接定位问题的信息）被丢掉了，排查只能靠猜。
 */
test("降级备注：保留 detail，不只留 code", () => {
  assert.equal(draftNullNote(null), "draft_null");
  assert.equal(draftNullNote({ code: "degraded" }), "draft_null:degraded");
  assert.equal(
    draftNullNote({ code: "degraded", detail: "  正文 111 词，超过 50  " }),
    "draft_null:degraded:正文 111 词，超过 50",
    "detail 必须落进备注，且折叠多余空白",
  );
  const long = draftNullNote({ code: "quality_blocked", detail: "x".repeat(500) });
  assert.equal(long.length, "draft_null:quality_blocked:".length + 160, "超长 detail 截断到 160 字符");
});
