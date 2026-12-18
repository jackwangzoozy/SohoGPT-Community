/** 任务 7：退信识别 + 队列自愈 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { simpleParser } from "mailparser";
import { eq } from "drizzle-orm";
import { createUser, setupDb, teardownDb, schema } from "./helpers";
import { applyBounces, detectBounce } from "../lib/bounce";
import { recoverStuckSending, runMailQueue } from "../lib/engine";
import { asSystem, tenant } from "../lib/tenancy";

before(setupDb);
after(teardownDb);

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
const parse = (raw: string) => simpleParser(crlf(raw));
const OWN = ["sales@client049.test"];

const POSTFIX_DSN = `From: MAILER-DAEMON@client048.test (Mail Delivery System)
To: sales@client049.test
Subject: Undelivered Mail Returned to Sender
MIME-Version: 1.0
Content-Type: multipart/report; report-type=delivery-status; boundary="B1"

--B1
Content-Type: text/plain; charset=us-ascii

This is the mail system at host client048.test.
I'm sorry to have to inform you that your message could not be delivered.

<ghost@client013.test>: host mx.client013.test[1.2.3.4] said: 550 5.1.1 User unknown

--B1
Content-Type: message/delivery-status

Reporting-MTA: dns; client048.test

Final-Recipient: rfc822; ghost@client013.test
Original-Recipient: rfc822;ghost@client013.test
Action: failed
Status: 5.1.1
Diagnostic-Code: smtp; 550 5.1.1 <ghost@client013.test>: Recipient address rejected: User unknown

--B1
Content-Type: text/rfc822-headers

From: sales@client049.test
To: ghost@client013.test
Subject: Offer

--B1--
`;

const DELAYED_DSN = POSTFIX_DSN.replace("Undelivered Mail Returned to Sender", "Delayed Mail (still being retried)")
  .replace("Action: failed", "Action: delayed")
  .replace("Status: 5.1.1", "Status: 4.4.1");

const GMAIL_XFR = `From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>
To: sales@client049.test
Subject: Delivery Status Notification (Failure)
X-Failed-Recipients: nobody@client015.test
Content-Type: text/plain; charset=UTF-8

Address not found

Your message wasn't delivered to nobody@client015.test because the address couldn't be found, or is unable to receive mail.

The response from the remote server was:
550 5.1.1 The email account that you tried to reach does not exist.
`;

const QQ_CN = `From: postmaster@qq.com
To: sales@client049.test
Subject: 系统退信
Content-Type: text/plain; charset=UTF-8

很抱歉，您发送的邮件被退回。
收件人：sampleuser@163.com
退信原因：550 Mailbox not found 用户不存在
`;

const CUSTOMER_REPLY = `From: Tom <tom@client083.test>
To: sales@client049.test
Subject: Re: Undelivered samples?
Content-Type: text/plain; charset=UTF-8

Hi, the samples were undelivered and returned to sender. Please also cc anna@client083.test.
Our old mailbox does not exist anymore.
`;

const OOO = `From: anna@client083.test
To: sales@client049.test
Subject: Automatic reply: Offer
Content-Type: text/plain

I am out of office until Monday.
`;

const SELF = GMAIL_XFR.replace(/nobody@client015\.test/g, "sales@client049.test");

test("Postfix DSN（5.1.1 failed）→ 识别 ghost@client013.test，原因取 Diagnostic-Code", async () => {
  const r = detectBounce(await parse(POSTFIX_DSN), OWN);
  assert.deepEqual(r?.recipients, ["ghost@client013.test"]);
  assert.equal(r?.signal, "dsn");
  assert.match(r!.reason, /5\.1\.1/);
});

test("Gmail X-Failed-Recipients → 识别", async () => {
  const r = detectBounce(await parse(GMAIL_XFR), OWN);
  assert.deepEqual(r?.recipients, ["nobody@client015.test"]);
  assert.equal(r?.signal, "x-failed-recipients");
});

test("国内邮箱中文退信（正文 550 + 用户不存在）→ 识别", async () => {
  const r = detectBounce(await parse(QQ_CN), OWN);
  assert.deepEqual(r?.recipients, ["sampleuser@163.com"]);
  assert.equal(r?.signal, "body");
});

test("宁可漏判：延迟投递 / 客户正常回信含关键词 / 自动回复 / 自己的邮箱 → 都不算退信", async () => {
  assert.equal(detectBounce(await parse(DELAYED_DSN), OWN), null, "4.x.x 延迟不是硬退信");
  assert.equal(detectBounce(await parse(CUSTOMER_REPLY), OWN), null, "客户回信不是系统退信");
  assert.equal(detectBounce(await parse(OOO), OWN), null, "自动回复不是退信");
  assert.equal(detectBounce(await parse(SELF), OWN), null, "不能把自己的邮箱判成失败地址");
});

test("applyBounces：只抑制发过信的地址；queued/sending/sent → 发送失败问题草稿", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const mk = (to: string, status: string) =>
    t.emails.insert({ id: crypto.randomUUID(), to, subject: "s", text: "b", status, createdAt: new Date() });
  await mk("ghost@client013.test", "sent");
  await mk("ghost@client013.test", "queued");
  const r = detectBounce(await parse(POSTFIX_DSN), OWN)!;
  const never = { recipients: ["never-mailed@xdemo.test"], reason: "550", signal: "dsn" as const };

  const applied = await applyBounces(u.id, [r, never]);
  assert.deepEqual(applied.map((a) => a.address), ["ghost@client013.test"]);

  const sup = (await t.suppressed.list()).map((s) => s.email);
  assert.deepEqual(sup, ["ghost@client013.test"], "没发过信的地址不抑制");
  const mails = await t.emails.list();
  assert.equal(mails.length,2);
  for (const mail of mails) { assert.equal(mail.status,"draft"); assert.equal(mail.deliveryIssue,"failed"); assert.match(mail.error,/退信：.*5\.1\.1/); }

  // 幂等：重复处理同一封退信不报错、不重复插入
  await applyBounces(u.id, [r]);
  assert.equal((await t.suppressed.list()).length, 1);
});

test("队列自愈：sending 超过 10 分钟 → 问题草稿 unknown；未超时不动；unknown 不会被自动重发", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const old = crypto.randomUUID();
  const fresh = crypto.randomUUID();
  await t.emails.insert({ id: old, to: "a@xdemo.test", status: "sending", sendingAt: new Date(Date.now() - 11 * 60_000), createdAt: new Date() });
  await t.emails.insert({ id: fresh, to: "b@xdemo.test", status: "sending", sendingAt: new Date(Date.now() - 2 * 60_000), createdAt: new Date() });
  // 迁移前的老数据没有 sendingAt：按 createdAt 判断
  const legacy = crypto.randomUUID();
  await t.emails.insert({ id: legacy, to: "c@xdemo.test", status: "sending", createdAt: new Date(Date.now() - 3600_000) });

  assert.equal(await recoverStuckSending(), 2);
  assert.equal((await t.emails.get(old))?.status, "draft");
  assert.equal((await t.emails.get(legacy))?.status, "draft");
  assert.equal((await t.emails.get(legacy))?.deliveryIssue, "unknown");
  assert.equal((await t.emails.get(fresh))?.status, "sending");

  await runMailQueue();
  assert.equal((await t.emails.get(old))?.status, "draft", "问题草稿不自动重发");
  assert.equal((await t.emails.get(old))?.deliveryIssue, "unknown");
});

test("补发到期 queued：被禁止联系 / 授权码缺失 → blocked 并写原因，不会卡在 sending", async ctx => {
  ctx.mock.timers.enable({apis:["Date"],now:Date.parse("2026-11-19T10:00:00Z")});
  const u = await createUser();
  const t = tenant(u.id);
  const smtpId = crypto.randomUUID();
  await t.smtpAccounts.insert({ id: smtpId, email: "sales@client049.test", host: "smtp.example.com", port: 465, user: "u", secretEnv: "NOT_SET_IN_TEST_ENV" });
  await t.suppressed.insert({ id: crypto.randomUUID(), email: "blocked@xdemo.test", createdAt: new Date() });
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  const due = new Date(Date.now() - 1000);
  await t.emails.insert({ id: a, smtpId, to: "blocked@xdemo.test", status: "queued", scheduledAt: due, createdAt: new Date() });
  await t.emails.insert({ id: b, smtpId, to: "ok@xdemo.test", status: "queued", scheduledAt: due, createdAt: new Date() });

  await runMailQueue();
  const ma = await t.emails.get(a);
  const mb = await t.emails.get(b);
  assert.equal(ma?.status, "draft");
  assert.equal(ma?.deliveryIssue, "blocked");
  assert.match(ma!.error, /禁止联系/);
  assert.equal(mb?.status, "draft");
  assert.equal(mb?.deliveryIssue, "blocked");
  assert.match(mb!.error, /缺授权码/);
  const stuck = (await asSystem((tx) => tx.select().from(schema.emails).where(eq(schema.emails.userId, u.id)))).filter((m) => m.status === "sending");
  assert.equal(stuck.length, 0, "没有邮件卡在 sending");
});
