import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";
import { POST as settings } from "../app/api/settings/route";
import { POST as emails } from "../app/api/emails/route";
import { tenant } from "../lib/tenancy";
import { reviewStoredOutreach, manualQualityCheck } from "../lib/send-gate";
import { enqueueEmail } from "../lib/mail-queue";
import { sendEmailNow, smtpDelivery } from "../lib/mail";

before(setupDb);
after(teardownDb);

test("品牌政策：设置保存、旧客户端保留、普通确认覆盖和直接排队均不能绕过", async () => {
  const u = await createUser();
  const saved = await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: {
    action: "company.save", name: "Test Brand", signature: "Morgan\nTest Brand",
    commercialPolicy: { freeSamples: "forbid", sellerRole: "platform" },
  } });
  assert.equal(saved.status, 200);
  const companyId = String(saved.json.id);
  const t = tenant(u.id);
  const smtpId = await createTestMailbox(u, companyId);
  const created = await call(emails, "POST", "/api/emails", { cookie: u.cookie, body: {
    action: "compose", companyId, smtpId, to: "buyer@buyer.test", subject: "Feeding range",
    text: "We can send complimentary samples.",
  } });
  assert.equal(created.status, 200);
  const mail = (await t.emails.get(String(created.json.id)))!;
  const review = await reviewStoredOutreach(u.id, mail);
  assert.match(manualQualityCheck(review, true)!.error, /免费样品/);
  const queued = await call(emails, "POST", "/api/emails", { cookie: u.cookie, body: { action: "queue", id: mail.id, smtpId, confirm: true, overrideQuality: true } });
  assert.equal(queued.status, 422);
  await assert.rejects(enqueueEmail(u.id, mail, smtpId, "US", "America/New_York", new Date(), "balanced", { manualApprovedAt: new Date() }), /免费样品/);
  const oldClient = await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", id: companyId, name: "Test Brand", signature: "Morgan\nTest Brand" } });
  assert.equal(oldClient.status, 200);
  assert.equal((await t.companies.get(companyId))?.commercialPolicy.freeSamples, "forbid");
});

test("品牌政策：排队后新增禁令，在 SMTP 连接前阻止已人工批准邮件", async ctx => {
  const u = await createUser();
  const saved = await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", name: "Test Brand", signature: "Morgan\nTest Brand" } });
  const companyId = String(saved.json.id);
  const smtpId = await createTestMailbox(u, companyId);
  const created = await call(emails, "POST", "/api/emails", { cookie: u.cookie, body: { action: "compose", companyId, smtpId, to: "buyer@buyer.test", subject: "Feeding range", text: "We can send complimentary samples." } });
  const t = tenant(u.id);
  const id = String(created.json.id);
  await t.emails.update(id, { status: "queued", manualApprovedAt: new Date() });
  await call(settings, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", id: companyId, name: "Test Brand", signature: "Morgan\nTest Brand", commercialPolicy: { freeSamples: "forbid" } } });
  const open = ctx.mock.method(smtpDelivery, "open", async () => { throw new Error("不应该建立 SMTP 连接"); });
  await assert.rejects(sendEmailNow(u.id, id), /免费样品/);
  assert.equal(open.mock.callCount(), 0);
  assert.equal((await t.emails.get(id))?.status, "draft");
});
