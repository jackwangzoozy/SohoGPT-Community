import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { simpleParser } from "mailparser";
import { applyBounces, detectBounce } from "../lib/bounce";
import { applyReplies, isAutoReply, replySender } from "../lib/inbox";
import { tenant } from "../lib/tenancy";
import { createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

const OWN = ["me@qq.com"];

test("回复推进到跟进中，自动回复和退信不误判", async () => {
  const reply = await simpleParser(
    "From: Buyer <buyer@acme.test>\r\nSubject: Re: Offer\r\n\r\nYes, send the catalog.\r\n",
  );
  const ooo = await simpleParser(
    "From: Buyer <buyer@acme.test>\r\nSubject: Automatic reply: Offer\r\nAuto-Submitted: auto-replied\r\n\r\nI am out.\r\n",
  );
  assert.equal(replySender(reply, OWN), "buyer@acme.test");
  assert.equal(isAutoReply(ooo), true);
  assert.equal(replySender(ooo, OWN), null);

  const u = await createUser();
  const t = tenant(u.id);
  const id = crypto.randomUUID();
  await t.customers.insert({ id, companyName: "Acme", email: "buyer@acme.test", stage: "已联系", updatedAt: new Date() });
  const moved = await applyReplies(u.id, ["buyer@acme.test"]);
  assert.equal(moved.length, 1);
  assert.equal((await t.customers.get(id))?.stage, "跟进中");
  await applyReplies(u.id, ["buyer@acme.test"]);
  assert.equal((await t.customers.get(id))?.stage, "跟进中", "已在跟进中不再改");
});

test("退信加入禁止联系，并把客户标为失败", async () => {
  const raw = [
    "From: Mail Delivery System <MAILER-DAEMON@mx.example>\r\n",
    "To: me@qq.com\r\n",
    "Subject: Undelivered Mail Returned to Sender\r\n",
    "Content-Type: multipart/report; report-type=delivery-status; boundary=b\r\n",
    "\r\n",
    "--b\r\n",
    "Content-Type: text/plain\r\n",
    "\r\n",
    "delivery failed\r\n",
    "--b\r\n",
    "Content-Type: message/delivery-status\r\n",
    "\r\n",
    "Final-Recipient: rfc822; ghost@client013.test\r\n",
    "Action: failed\r\n",
    "Status: 5.1.1\r\n",
    "\r\n",
    "--b--\r\n",
  ].join("");
  const mail = await simpleParser(raw);
  const bounce = detectBounce(mail, OWN);
  assert.ok(bounce);

  const u = await createUser();
  const t = tenant(u.id);
  const id = crypto.randomUUID();
  await t.customers.insert({ id, companyName: "Gone", email: "ghost@client013.test", stage: "已联系", updatedAt: new Date() });
  await t.emails.insert({ id: crypto.randomUUID(), to: "ghost@client013.test", status: "sent", createdAt: new Date() });
  const applied = await applyBounces(u.id, [bounce!]);
  assert.deepEqual(applied.map((a) => a.address), ["ghost@client013.test"]);
  assert.deepEqual((await t.suppressed.list()).map((s) => s.email), ["ghost@client013.test"]);
  assert.equal((await t.customers.get(id))?.stage, "失败");
});
