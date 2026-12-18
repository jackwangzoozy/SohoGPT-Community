/**
 * 0106：补到个人邮箱之后，客户档案和「还没发出去的那封信」要一起换掉。
 *
 * 守的是一条很容易被忽略的浪费：`contactRound` 花钱查到的是**客户**的邮箱，而信是独立一行，
 * 收件地址写死在 `emails.to` 里。只改客户不改信，信照样发给 info@ —— 钱白花，人还是没收到。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { applyBetterEmail } from "../lib/autopilot/upgrade-email";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import type { ChatMessage } from "../lib/ai";

before(async () => {
  process.env.MAIL_SEND_MODE = "redirect";
  process.env.LEAD_ENRICH = "off";
  await setupDb();
});
after(teardownDb);

const good = async (messages: ChatMessage[]) => JSON.stringify(mockEmailFromMessages(messages));

/** 把线索改成「只有公共信箱 + 背调里有个名字」：这就是复盘里 60% 的样子 */
async function sharedMailboxFixture() {
  const f = await generationFixture();
  const lead = (await f.t.customers.get(f.leadId))!;
  const domain = lead.email.split("@")[1]!;
  await f.t.customers.update(f.leadId, { email: `info@${domain}`, contactName: "Monica Dennis", emailConfidence: "verified" });
  const draft = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", good);
  assert.ok(draft?.id, "草稿应该写出来");
  // 0130：补到的是「Monica 的个人邮箱」，地址必须和这个人对得上（以前这里随手写了 sara@，
  // 而姓名是 Monica Dennis —— 真实数据里正是这种对不上的组合把信叫错了人）
  return { ...f, domain, emailId: draft!.id, from: `info@${domain}`, to: `monica@${domain}` };
}

test("公共信箱发出的草稿不点名", async () => {
  const f = await sharedMailboxFixture();
  const mail = (await f.t.emails.get(f.emailId))!;
  assert.doesNotMatch(mail.text, /Monica/, "收件箱是 info@，信里不能出现具体人名");
  assert.match(mail.text, /team,/, "应该退回公司级称呼");
});

test("补到个人邮箱：草稿收件人和称呼一起改成那个人", async () => {
  const f = await sharedMailboxFixture();
  const out = await applyBetterEmail(f.t, { leadId: f.leadId, next: f.to, campaignId: f.campaignId, name: "Monica Dennis", confidence: "verified" });
  assert.equal(out.changed, true);
  assert.equal(out.changed && out.readdressed, true, "还没发出去的草稿应该被一起改掉");
  const mail = (await f.t.emails.get(f.emailId))!;
  assert.equal(mail.to, f.to);
  assert.match(mail.text, /Hi Monica,/, "换成个人信箱后应该点名");
  const lead = (await f.t.customers.get(f.leadId))!;
  assert.equal(lead.email, f.to);
  assert.deepEqual(JSON.parse(lead.altEmails), [f.from], "原来的公共信箱留在备用邮箱里");
  assert.equal(lead.emailConfirmedAt, null, "新邮箱还没人确认过");
});

test("不是更好的邮箱就不动", async () => {
  const f = await sharedMailboxFixture();
  // info@ 换成 contact@ 是同类（公共），不该替换；部门信箱 wholesale@ 才算更好
  const out = await applyBetterEmail(f.t, { leadId: f.leadId, next: `contact@${f.domain}`, campaignId: f.campaignId, name: "" });
  assert.equal(out.changed, false);
  assert.equal((await f.t.customers.get(f.leadId))!.email, f.from);
});

test("0108 升级为采购部门邮箱，已知负责人姓名也不能塞进共用信箱称呼", async () => {
  const f = await sharedMailboxFixture();
  const out = await applyBetterEmail(f.t, { leadId: f.leadId, next: `purchasing@${f.domain}`, campaignId: f.campaignId, name: "Monica Dennis", confidence: "verified" });
  assert.equal(out.changed, true);
  const mail = (await f.t.emails.get(f.emailId))!;
  assert.equal(mail.to, `purchasing@${f.domain}`);
  assert.doesNotMatch(mail.text, /Hi Monica/);
  assert.match(mail.text, /team,/);
});

test("已经发出去的信不改：只换客户档案，历史邮件保持原样", async () => {
  const f = await sharedMailboxFixture();
  await f.t.emails.update(f.emailId, { status: "sent" });
  const out = await applyBetterEmail(f.t, { leadId: f.leadId, next: f.to, campaignId: f.campaignId, name: "Monica Dennis" });
  assert.equal(out.changed, true);
  assert.equal(out.changed && out.readdressed, false, "已发出的信不能改收件人");
  assert.equal((await f.t.emails.get(f.emailId))!.to, f.from);
  assert.equal((await f.t.customers.get(f.leadId))!.email, f.to, "下一封信要用新邮箱");
});

test("0130：换成个人信箱，但查到的姓名不是这个地址的主人 —— 不点名、也不写进客户档案", async () => {
  const f = await sharedMailboxFixture();
  // 先把档案里的姓名清掉，才能看出 applyBetterEmail 到底写没写这个姓名
  await f.t.customers.update(f.leadId, { contactName: "" });
  // sara@ 是个人样式信箱，但查到的人是 Monica Dennis；实际改动前这里会被叫成「Hi Monica」
  const out = await applyBetterEmail(f.t, { leadId: f.leadId, next: `sara@${f.domain}`, campaignId: f.campaignId, name: "Monica Dennis", confidence: "verified" });
  assert.equal(out.changed, true);
  const mail = (await f.t.emails.get(f.emailId))!;
  assert.equal(mail.to, `sara@${f.domain}`, "收件人还是要换");
  assert.doesNotMatch(mail.text, /Hi Monica/, "姓名对不上地址就不能写进称呼");
  assert.match(mail.text, /team,/);
  assert.equal((await f.t.customers.get(f.leadId))!.contactName, "", "姓名也不记到这个地址名下");
});
