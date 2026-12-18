import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { promises as dns } from "node:dns";
import { call, createTestBrand, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { mailboxUnhealthy } from "../lib/autopilot/mailbox-pool";
import { imapInbox, syncInbox, sendEmailNow, smtpDelivery } from "../lib/mail";
import { mailboxLimit } from "../lib/mail-safety";
import { checkRecipient } from "../lib/recipient-check";
import { POST as override } from "../app/api/customers/override/route";
import { GET as settings } from "../app/api/settings/route";
import { POST as customers } from "../app/api/customers/route";
import { POST as draft } from "../app/api/drafts/route";
import { POST as emails } from "../app/api/emails/route";

before(setupDb);
after(teardownDb);

test("3% 周退信率或 24 小时三封退信触发停用", () => {
  assert.match(mailboxUnhealthy({ sentWeek: 100, bouncedWeek: 3, bouncedDay: 1 }), /退信率/);
  assert.match(mailboxUnhealthy({ sentWeek: 10, bouncedWeek: 3, bouncedDay: 3 }), /24 小时/);
  assert.equal(mailboxUnhealthy({ sentWeek: 100, bouncedWeek: 2, bouncedDay: 2 }), "");
});

test("新绑邮箱从预热第 1 天起生效", async () => {
  const user = await createUser();
  await createTestMailbox(user, await createTestBrand(user));
  const response = await call(settings, "GET", "/api/settings", { cookie: user.cookie });
  const [box] = response.json.smtpAccounts as { warmupDay: number; effectiveLimit: number }[];
  assert.equal(box.warmupDay, 1);
  assert.equal(box.effectiveLimit, 7);
});

test("无 MX 时不生成开发信，无积分流水，客户显示邮箱域名无效", async (ctx) => {
  ctx.mock.method(dns, "resolveMx", async () => []);
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const created = await call(customers, "POST", "/api/customers", { cookie: user.cookie,
    body: { action: "create", companyName: "Buyer", email: "buyer@missing.test" } });
  const customerId = (created.json.customer as { id: string }).id;
  await t.customers.update(customerId, { qualifiedBy: "user", qualified: true, fitScore: 90 });
  const result = await call(draft, "POST", "/api/drafts", { cookie: user.cookie, body: { companyId, customerId } });
  assert.equal(result.status, 422);
  assert.match(String(result.json.error), /邮箱域名无效/);
  assert.equal((await t.customers.get(customerId))?.emailIssue, "邮箱域名无效");
  assert.equal(await t.emails.count(), 0);
  const overridden = await call(override, "POST", "/api/customers/override", { cookie: user.cookie,
    body: { customerId, companyId, qualified: true } });
  assert.equal(overridden.status, 422);
  assert.equal((await t.me())?.credits, 1000);
  assert.equal(await t.transactions.count(), 0);
});

test("全收地址可以写草稿，保留待确认风险", async (ctx) => {
  ctx.mock.method(dns, "resolveMx", async () => [{ exchange: "mx.test", priority: 10 }]);
  const old = process.env.EMAIL_VERIFY_URL;
  process.env.EMAIL_VERIFY_URL = "https://verify.test/check";
  ctx.mock.method(globalThis, "fetch", async () => Response.json({ status: "catch_all" }));
  try {
    const user = await createUser();
    const result = await call(emails, "POST", "/api/emails", { cookie: user.cookie,
      body: { action: "compose", to: "buyer@buyer.test", subject: "Sample", text: "Hello" } });
    assert.equal(result.status, 200);
    const t = tenant(user.id);
    const id = String(result.json.id);
    assert.equal((await t.emails.get(id))?.recipientRisk, "catch_all");
    const smtpId = await createTestMailbox(user, await createTestBrand(user));
    await t.emails.update(id, { smtpId, status: "queued" });
    await assert.rejects(sendEmailNow(user.id, id), /有风险/);
    assert.equal((await t.emails.get(id))?.status, "draft");
    const approved = await call(emails, "POST", "/api/emails", { cookie: user.cookie,
      body: { action: "retry", id, revision: (await t.emails.get(id))!.deliveryRevision, reviewNote: "收件风险检查拦截，尚未发送，人工确认邮箱可以使用", confirm: true, overrideQuality: true } });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal((await t.emails.get(id))?.recipientRiskApproved, true);
  } finally {
    if (old === undefined) delete process.env.EMAIL_VERIFY_URL;
    else process.env.EMAIL_VERIFY_URL = old;
  }
});

test("按用户当地日历预热，3/4/7/8/14/15 日和旧邮箱边界", () => {
  const box = { boundAt: new Date("2026-11-01T15:55:00Z"), dailyLimit: 50 };
  const check = (day: string) => mailboxLimit(box, new Date(day + "T16:00:00Z"), "Asia/Shanghai");
  assert.deepEqual(check("2026-11-02"), { warmupDay: 3, effectiveLimit: 7 });
  assert.deepEqual(check("2026-11-03"), { warmupDay: 4, effectiveLimit: 15 });
  assert.deepEqual(check("2026-11-06"), { warmupDay: 7, effectiveLimit: 15 });
  assert.deepEqual(check("2026-11-07"), { warmupDay: 8, effectiveLimit: 20 });
  assert.deepEqual(check("2026-11-13"), { warmupDay: 14, effectiveLimit: 20 });
  assert.deepEqual(check("2026-11-14"), { warmupDay: null, effectiveLimit: 30 });
  // 稳定期是天花板：邮箱上限调高也突破不了 30，调低则按调低的走
  assert.equal(mailboxLimit({ ...box, dailyLimit: 200 }, new Date("2026-11-14T16:00:00Z"), "Asia/Shanghai").effectiveLimit, 30);
  assert.equal(mailboxLimit({ ...box, dailyLimit: 4 }, box.boundAt, "Asia/Shanghai").effectiveLimit, 4);
  assert.deepEqual(mailboxLimit({ ...box, boundAt: null }, box.boundAt, "Asia/Shanghai"), { warmupDay: null, effectiveLimit: 30 });
});

test("无服务只查 MX；DNS 临时失败可重试，验证服务故障留作人工确认", async (ctx) => {
  const user = await createUser();
  const t = tenant(user.id);
  const fetchMock = ctx.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  const mx = ctx.mock.method(dns, "resolveMx", async () => { throw Object.assign(new Error(), { code: "ETIMEOUT" }); });
  const oldUrl = process.env.EMAIL_VERIFY_URL;
  delete process.env.EMAIL_VERIFY_URL;
  try {
    assert.match((await checkRecipient(t, "x@mx.test")).reason, /稍后重试/);
    mx.mock.mockImplementation(async () => [{ exchange: ".", priority: 0 }]);
    assert.equal((await checkRecipient(t, "x@mx.test")).reason, "邮箱域名无效");
    mx.mock.mockImplementation(async () => [{ exchange: "mx.test", priority: 0 }]);
    assert.deepEqual(await checkRecipient(t, "x@mx.test"), { address: "x@mx.test", reason: "", risk: "" });
    assert.equal(fetchMock.mock.callCount(), 0);
    process.env.EMAIL_VERIFY_URL = "https://verify.test/check";
    assert.equal((await checkRecipient(t, "x@mx.test")).risk, "unknown");
    fetchMock.mock.mockImplementation(async () => Response.json({ status: "invalid" }));
    assert.equal((await checkRecipient(t, "x@mx.test")).reason, "邮箱验证无效");
    fetchMock.mock.mockImplementation(async () => Response.json({ status: "valid" }));
    assert.deepEqual(await checkRecipient(t, "x@mx.test"), { address: "x@mx.test", reason: "", risk: "", verified: true });
  } finally {
    if (oldUrl === undefined) delete process.env.EMAIL_VERIFY_URL;
    else process.env.EMAIL_VERIFY_URL = oldUrl;
  }
});

test("预热额度剩一封时并发发送不能超过七封", async (ctx) => {
  const u = await createUser();
  const t = tenant(u.id);
  const smtpId = await createTestMailbox(u, await createTestBrand(u));
  await t.smtpAccounts.update(smtpId, { dailyLimit: 50 });
  // 预热第 1 天上限 7 封：先占掉 6 个名额，剩 1 个给两封并发抢
  for (let n = 0; n < 8; n++) {
    await t.emails.insert({ id: "limit-" + n, smtpId, to: "to@buyer.test", subject: "Hi", text: "Hi", createdAt: new Date(), status: n < 6 ? "sent" : "queued" });
  }
  ctx.mock.method(smtpDelivery, "open", async () => ({ sendMail: async () => ({ accepted: ["redirect"], messageId: "last" }), close() {} }));
  const results = await Promise.allSettled([sendEmailNow(u.id, "limit-6"), sendEmailNow(u.id, "limit-7")]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await t.emails.list()).filter((m) => m.status === "sent").length, 7);
});

test("按实际收到退信时间熔断，同一 IMAP UID 重读不累加", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const smtpId = await createTestMailbox(u, await createTestBrand(u));
  const old = new Date(Date.now() - 9 * 86400000);
  const to = "to@bounced.test";
  await t.emails.insert({ id: "old-sent", to, smtpId, createdAt: old, sendingAt: old, status: "sent" });
  const inbox = "bounce-inbox";
  process.env.TEST_BOUNCE_PASS = "test-only";
  await t.imapAccounts.insert({ id: inbox, email: "team@brand.test", user: "team", host: "imap.test", port: 993, secretEnv: "TEST_BOUNCE_PASS" });
  const message = (uid: number) => ({ uid, from: "mailer-daemon@bounced.test", subject: "Delivery failed", text: "550",
    bounce: { recipients: [to], reason: "550", signal: "dsn" as const }, replyFrom: null, auto: false,
    receivedAt: uid === 1 ? old : new Date() });
  let count = 3;
  imapInbox.read = async () => ({ messages: Array.from({ length: count }, (_, i) => message(i + 1)), maxUid: count });
  try {
    await syncInbox(u.id, inbox);
    await syncInbox(u.id, inbox);
    assert.equal((await t.smtpAccounts.get(smtpId))?.paused, false);
    count = 4;
    await syncInbox(u.id, inbox);
    assert.match((await t.smtpAccounts.get(smtpId))?.pauseReason ?? "", /24 小时内退信 3 封/);
  } finally {
    imapInbox.read = null;
    delete process.env.TEST_BOUNCE_PASS;
  }
});
