import {seedVerifiedContact} from "./verified-contact-fixture";
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { call, createTestBrand, createUser, setupDb, teardownDb } from "./helpers";
import { GET as mailList, POST as mailAction } from "../app/api/emails/route";
import { POST as drafts } from "../app/api/drafts/route";
import { POST as customers } from "../app/api/customers/route";
import { POST as settings } from "../app/api/settings/route";
import { runTool } from "../lib/tools";
import { smtpDelivery, sendEmailNow } from "../lib/mail";
import { runFollowUps } from "../lib/followup";
import { tenant } from "../lib/tenancy";
import { formatOutreachBody, signatureFromSentBody } from "../lib/write-email";

before(setupDb);
after(teardownDb);

async function fixture() {
  const user = await createUser();
  const t = tenant(user.id);
  await createTestBrand(user);
  const settingsPost = (body: object) => call(settings, "POST", "/api/settings", { cookie: user.cookie, body });
  const brand = await settingsPost({ action: "company.save", name: "FireCo", product: "fire protection", buyerPersonas: "Facilities buyers", signature: "New signature" });
  const companyId = String(brand.json.id);
  const box = await settingsPost({ action: "smtp.save", email: "team@fire.test", user: "team", host: "smtp.fire.test", port: 465,
    dailyLimit: 10, secretEnv: "TEST_SECRET", companyIds: [companyId] });
  const smtpId = String(box.json.id);
  const c = await call(customers, "POST", "/api/customers", { cookie: user.cookie, body: {
    action: "create", companyName: "Buyer", email: "buyer@hotel.test", stage: "已联系", notes: "fire protection purchasing program",
  } });
  assert.equal(c.status, 200);
  return { user, t, companyId, smtpId, customerId: (c.json.customer as { id: string }).id };
}

test("手动写信必须选择自己的品牌，歧义时没有草稿", async () => {
  const { user, t, customerId, companyId } = await fixture();
  const generate = (companyId?: string) => call(drafts, "POST", "/api/drafts", { cookie: user.cookie, body: { customerId, companyId } });
  assert.equal((await generate()).status, 409);
  assert.equal((await generate(await createTestBrand(await createUser()))).status, 409);
  assert.equal(await t.emails.count(), 0);
  await t.customers.update(customerId, { qualifiedBy: "user", qualified: true, fitScore: 90 });
  const selected = await generate(companyId);
  assert.equal(selected.status, 200, JSON.stringify(selected.json));
  const mail = await t.emails.get(String(selected.json.id));
  assert.equal(mail?.companyId, companyId);
  assert.equal(mail?.origin, "manual");
});

test("已发送首封不产生跟进，原信品牌核对仍可用", async () => {
  const { user, t, companyId, smtpId } = await fixture();
  const text = formatOutreachBody("Hi there,\n\nAre you purchasing fire protection?", "Buyer", "Original signer\nFireCo");
  await t.emails.insert({ id: "first", companyId, smtpId, to: "buyer@hotel.test", subject: "Fire", text, status: "sent",
    scheduledTaskId: "old-task", createdAt: new Date(Date.now() - 4 * 86400000) });
  const complete = async () => JSON.stringify({ subject: "Fire follow-up", body: "Hi there,\n\nDo you need the product sheet?", personalization: "fire" });
  assert.equal(await runFollowUps(new Date(), complete), 0);
  assert.equal(await t.emails.count(), 1);
  await t.smtpAccounts.update(smtpId, { companyIds: "[]" });
  assert.equal(await runFollowUps(new Date(), complete), 0);
  const report = await call(mailList, "GET", "/api/emails", { cookie: user.cookie, query: { followUpSource: "first" } });
  assert.match(String(report.json.warning), /品牌/);
  assert.equal((await t.emails.get("first"))?.error, "");
});

test("旧首封只复用能从已发送正文识别的签名", () => {
  const profile = { name: "FireCo", signature: "New signer", website: "" };
  const old = "Best regards,\nPrevious signer\nFireCo";
  assert.equal(signatureFromSentBody("Hello.\n\n" + old, profile), old);
  assert.equal(signatureFromSentBody("No identifiable footer.", profile), null);
});

test("0086：到期不生成跟进，历史跟进不能排队、立即发送或通过编辑变成新信", async () => {
  const { user, t, companyId, smtpId, customerId } = await fixture();
  const base = { companyId, smtpId, to: "buyer@hotel.test", subject: "hello", text: "Hello.\n\nNew signature" };
  await t.emails.insert({ ...base, id: "86-first", scheduledTaskId: "task", status: "sent", createdAt: new Date(Date.now()-8*86400000) });
  let calls = 0;
  assert.equal(await runFollowUps(new Date(), async () => { calls++; return "{}"; }), 0);
  assert.equal(calls, 0);
  const action = (body: object) => call(mailAction, "POST", "/api/emails", {cookie:user.cookie, body});
  for (const [n, marker] of [{followUpN:1}, {idempotencyKey:"follow:86-first:2"}].entries()) {
    const id = "legacy-" + n;
    await t.emails.insert({ ...base, ...marker, id, createdAt: new Date(), status:"draft" });
    for (const body of [{action:"queue", id, confirm:true, overrideQuality:true}, {action:"send", id, confirm:true, overrideQuality:true},
      {action:"compose", replaces:id, to:base.to, text:"edited", subject:"edited"}]) {
      const res = await action(body);
      assert.equal(res.status, 409);
      assert.match(String(res.json.error), /自动跟进已关闭/);
    }
    await t.emails.update(id, { status:"queued" });
    await assert.rejects(sendEmailNow(user.id, id), /自动跟进已关闭/);
    assert.equal((await t.emails.get(id))?.status, "draft");
  }
});

test("0126：审批过的历史跟进可以直接发，未审批的仍被拦", async (ctx) => {
  const { user, t, companyId, smtpId, customerId } = await fixture();
  const base = { companyId, smtpId, to: "buyer@hotel.test", subject: "hello", text: "Hello.\n\nNew signature" };
  const original = smtpDelivery.open;
  await seedVerifiedContact(ctx,user,base.to,customerId);
  const sent: string[] = [];
  smtpDelivery.open = (async () => ({
    async sendMail(m: { to: string }) { sent.push(m.to); return { accepted: [m.to], messageId: "mid" }; },
    close() {},
  })) as unknown as typeof smtpDelivery.open;
  try {
    // 人工在「跟进」页签点过排队 → manual_approved_at 有值，路由不该再一刀切拦掉
    await t.emails.insert({ ...base, id: "ok-fu", followUpN: 1, status: "draft", createdAt: new Date() });
    await t.emails.update("ok-fu", { status: "queued", scheduledAt: new Date(), manualApprovedAt: new Date() });
    const ok = await call(mailAction, "POST", "/api/emails", { cookie: user.cookie, body: { action: "send", id: "ok-fu" } });
    assert.doesNotMatch(String(ok.json.error ?? ""), /自动跟进已关闭/, "审批过的跟进不该被 0126 前的旧口径拦住");
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual(sent, [process.env.MAIL_REDIRECT_TO]);

    // 没有审批的自动跟进仍然要拦，这条不能放松
    await t.emails.insert({ ...base, to: "buyer2@hotel.test", id: "no-fu", followUpN: 1, status: "draft", createdAt: new Date() });
    await t.emails.update("no-fu", { status: "queued", scheduledAt: new Date() });
    const no = await call(mailAction, "POST", "/api/emails", { cookie: user.cookie, body: { action: "send", id: "no-fu" } });
    assert.equal(no.status, 409);
    assert.match(String(no.json.error), /自动跟进已关闭/);
    assert.deepEqual(sent, [process.env.MAIL_REDIRECT_TO], "被拦的那封不能真的发出去");
  } finally {
    smtpDelivery.open = original;
  }
});

test("0086：定时工具不替员工跟进；有往来的同一地址仍能人工回复", async () => {
  const { user, t, companyId, smtpId, customerId } = await fixture();
  const ctx = { userId: user.id, mode: "scheduled" as const, conversationId: "sched:86" };
  const address = "buyer@hotel.test";
  const args = JSON.stringify({ leadId: customerId, subject: "Re: price", body: "Thanks for asking." });
  const first = await runTool("save_draft", args, ctx);
  assert.equal(first.ok, true, first.error);
  await t.emails.insert({ id:"86-in", createdAt: new Date(), status:"received", from:address, to:"team@fire.test", text:"Price?", subject:"Price" });
  assert.match((await runTool("save_draft", args, ctx)).error || "", /自动跟进已关闭/);
  assert.match((await runTool("queue_email", JSON.stringify({leadId: customerId}), ctx)).error || "", /自动跟进已关闭/);
  const action = (body: object) => call(mailAction, "POST", "/api/emails", {cookie:user.cookie, body});
  const reply = await action({ action:"compose", to:address, subject:"Re: price", text:"Thanks for asking.", companyId, smtpId });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  const open = smtpDelivery.open;
  let sent = 0;
  smtpDelivery.open = async () => ({ async sendMail(m) { sent++; return {accepted:[m.to], messageId:"local"}; }, close() {} });
  try {
    const result = await action({ action:"send", id:reply.json.id, confirm:true, overrideQuality:true });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(sent, 1);
  } finally { smtpDelivery.open = open; }
});
