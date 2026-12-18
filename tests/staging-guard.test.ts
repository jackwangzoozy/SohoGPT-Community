import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { sendEmailNow, sendGuard, smtpDelivery } from "../lib/mail";

before(setupDb);
after(async () => {
  delete process.env.MAIL_SEND_MODE;
  delete process.env.MAIL_REDIRECT_TO;
  await teardownDb();
});

async function setup() {
  const u = await createUser();
  const t = tenant(u.id);
  const smtpId = crypto.randomUUID();
  await t.smtpAccounts.insert({ id: smtpId, name: "", email: "sales@wei.test", host: "127.0.0.1", port: 587, user: "sales@wei.test", secretEnv: "UNSET_SMTP_SECRET", companyIds: "[]", dailyLimit: 50 });
  const id = crypto.randomUUID();
  await t.emails.insert({ id, smtpId, to: "buyer@customer.test", subject: "Hotel towels", text: "Hi there", status: "queued", createdAt: new Date() });
  return { u, t, id };
}

test("发信保护开关：不设=关闭，off=不发，redirect 配错=按 off 处理", () => {
  delete process.env.MAIL_SEND_MODE;
  assert.equal(sendGuard().mode, "off");
  process.env.MAIL_SEND_MODE = "off";
  assert.equal(sendGuard().mode, "off");
  process.env.MAIL_SEND_MODE = "redirect";
  process.env.MAIL_REDIRECT_TO = "not-an-email";
  assert.equal(sendGuard().mode, "off");
  process.env.MAIL_REDIRECT_TO = "me@qq.com";
  assert.deepEqual(sendGuard(), { mode: "redirect", to: "me@qq.com" });
});

test("测试环境 redirect：信发到测试邮箱，不发给客户，标题带原收件人", async () => {
  process.env.MAIL_SEND_MODE = "redirect";
  process.env.MAIL_REDIRECT_TO = "me@qq.com";
  const { u, id } = await setup();
  const original = smtpDelivery.open;
  const sent: { to: string; subject: string }[] = [];
  smtpDelivery.open = async () => ({
    async sendMail(message: { to: string; subject: string }) {
      sent.push({ to: message.to, subject: message.subject });
      return { accepted: [message.to], messageId: "mid" };
    },
    close() {},
  }) as never;
  try {
    await sendEmailNow(u.id, id);
  } finally {
    smtpDelivery.open = original;
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, "me@qq.com");
  assert.equal(sent[0]!.subject, "[测试 → buyer@customer.test] Hotel towels");
});

test("测试环境 off：完全不连邮箱服务器，邮件退回草稿并写原因", async () => {
  process.env.MAIL_SEND_MODE = "off";
  const { u, t, id } = await setup();
  const original = smtpDelivery.open;
  let opened = false;
  smtpDelivery.open = async () => {
    opened = true;
    throw new Error("should not open");
  };
  try {
    await assert.rejects(() => sendEmailNow(u.id, id), /测试环境已关闭发信/);
  } finally {
    smtpDelivery.open = original;
  }
  assert.equal(opened, false);
  const m = await t.emails.get(id);
  assert.equal(m?.status, "draft");
  assert.match(m?.error ?? "", /MAIL_SEND_MODE=off/);
});
