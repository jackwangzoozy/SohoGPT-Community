import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createTestBrand, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";
import { GET } from "../app/api/emails/route";
import { simpleParser } from "mailparser";
import { threadMessageIds } from "../lib/reply-attribution";
import { queueFollowUp } from "../lib/follow-todo";
import { imapInbox, syncInbox, type ImapFetched } from "../lib/mail";
import { syncDueInboxes } from "../lib/inbox-sync";
import { tenant } from "../lib/tenancy";

before(setupDb);
after(teardownDb);

test("sync attributes a verified alternate reply, stops follow-up, and flags unproved aliases", async () => {
  process.env.TEST_INBOX_REPLY_PASS = "test-only";
  const u = await createUser();
  const t = tenant(u.id);
  const companyId = await createTestBrand(u);
  const smtpId = await createTestMailbox(u, companyId);
  const imapId = crypto.randomUUID();
  const buyer = crypto.randomUUID();
  const unrelated = crypto.randomUUID();
  const outbound = crypto.randomUUID();
  const follow = crypto.randomUUID();
  await t.imapAccounts.insert({ id: imapId, email: "team@brand.test", host: "imap.test", port: 993, user: "team", secretEnv: "TEST_INBOX_REPLY_PASS", companyIds: JSON.stringify([companyId]) });
  await t.customers.insert({ id: buyer, companyName: "Buyer", email: "person@buyer.test", stage: "已联系", updatedAt: new Date() });
  await t.customers.insert({ id: unrelated, companyName: "Other profile on buyer domain", email: "other@buyer.test", stage: "已联系", updatedAt: new Date() });
  const messageId = "thread@brand.test";
  const subject = "Pet water fountains";
  const followMessageId = "second-touch@brand.test";
  await t.emails.insert({ id: outbound, companyId, smtpId, to: "person@buyer.test", status: "sent", subject, follow1: "A brief follow-up.", messageId: "<" + messageId + ">", createdAt: new Date(Date.now() - 3600_000) });
  await t.emails.insert({ id: follow, companyId, smtpId, to: "person@buyer.test", status: "queued", parentId: outbound, followUpN: 1, createdAt: new Date() });
  await t.emails.insert({ id: crypto.randomUUID(), companyId, smtpId, to: "person@buyer.test", status: "sent", parentId: outbound, followUpN: 2, messageId: "<" + followMessageId + ">", createdAt: new Date(Date.now() - 1800_000) });
  const fake = (uid: number, from: string, opts: Partial<ImapFetched> = {}): Promise<{ messages: ImapFetched[]; maxUid: number }> => Promise.resolve({
    messages: [{
      uid, from, subject: "Re: " + subject, text: "Could you send samples please?", receivedAt: new Date(),
      bounce: null, auto: false, replyFrom: from, ...opts,
    }],
    maxUid: uid,
  });
  try {
    imapInbox.read = () => fake(1, "vendors@buyer.test");
    assert.deepEqual((await syncInbox(u.id, imapId)).replied, [], "subject and sender domain are not thread proof");
    imapInbox.read = () => fake(2, "vendors@buyer.test.evil.test", { threadIds: [messageId] });
    assert.deepEqual((await syncInbox(u.id, imapId)).replied, [], "lookalike domain cannot use the header");
    imapInbox.read = () => fake(3, "other@buyer.test", { threadIds: [messageId] });
    assert.deepEqual((await syncInbox(u.id, imapId)).replied, [], "do not map an alternate already belonging to a different profile");
    assert.equal((await t.emails.get(follow))?.status, "queued");
    assert.equal((await t.customers.get(unrelated))?.replyIntent, "");
    imapInbox.read = () => fake(4, "person@buyer.test", { auto: true, replyFrom: null, threadIds: [messageId] });
    await syncInbox(u.id, imapId);
    assert.equal((await t.customers.get(buyer))?.replyIntent, "自动回复");
    assert.equal((await t.emails.get(follow))?.status, "queued");
    const parsed = await simpleParser("From: vendors@buyer.test\r\nTo: team@brand.test\r\n" +
      "In-Reply-To: <" + followMessageId + ">\r\nReferences: <" + messageId + ">\r\n" +
      "Subject: Re: Pet water fountains\r\n\r\nCould you send samples please?");
    imapInbox.read = () => fake(5, "vendors@buyer.test", { threadIds: threadMessageIds(parsed.inReplyTo, parsed.references) });
    assert.deepEqual((await syncInbox(u.id, imapId)).replied, ["vendors@buyer.test"]);
    assert.equal((await t.customers.get(buyer))?.replyIntent, "要样品");
    assert.equal((await t.emails.get(follow))?.status, "cancelled");
    imapInbox.read = () => fake(6, "person@buyer.test", { auto: true, replyFrom: null, threadIds: [messageId] });
    await syncInbox(u.id, imapId);
    assert.equal((await t.customers.get(buyer))?.replyIntent, "要样品", "delayed automatic reply cannot clobber human intent");
    assert.equal((await syncInbox(u.id, imapId)).added, 0, "duplicate UID is idempotent");
    const inbox = await call(GET, "GET", "/api/emails", { cookie: u.cookie, query: { tab: "inbox" } });
    assert.equal(inbox.status, 200);
    const rows = inbox.json.emails as { parentId: string; from: string; customerName: string; replyNeedsAttributionReview: boolean }[];
    const links = rows.filter((row) => row.parentId === outbound);
    assert.equal(links.length, 1);
    assert.equal(links[0]?.customerName, "Buyer");
    assert.equal(links[0]?.replyNeedsAttributionReview, false);
    assert.equal(rows.filter((row) => row.replyNeedsAttributionReview).length, 3);
    // Even missing current customer-level metadata cannot reopen a verified thread.
    await t.customers.update(buyer, { replyIntent: "" });
    const todo = await call(GET, "GET", "/api/emails", { cookie: u.cookie, query: { tab: "follow" } });
    assert.deepEqual(todo.json.follow, []);
    await assert.rejects(queueFollowUp(u.id, outbound, 1), /该邮件线程已经收到客户回复/);
  } finally {
    imapInbox.read = null;
    delete process.env.TEST_INBOX_REPLY_PASS;
  }
});

test("scheduled IMAP failure throttles retries without changing successful sync timestamp or cursor", async () => {
  process.env.TEST_INBOX_REPLY_PASS = "test-only";
  const u = await createUser();
  const t = tenant(u.id);
  const imapId = crypto.randomUUID();
  const earlier = new Date("2026-12-17T11:00:00Z");
  await t.imapAccounts.insert({ id: imapId, email: "team@brand.test", host: "imap.test", port: 993, user: "team", secretEnv: "TEST_INBOX_REPLY_PASS", lastSyncedAt: earlier, lastUid: 12 });
  let attempts = 0;
  imapInbox.read = async (box) => {
    if (box.id === imapId) attempts++;
    throw new Error("synthetic connection problem");
  };
  try {
    await syncDueInboxes(new Date("2026-12-17T12:00:00Z"));
    await syncDueInboxes(new Date("2026-12-17T12:01:00Z"));
    const box = await t.imapAccounts.get(imapId);
    assert.equal(attempts, 1);
    assert.equal(box?.lastSyncedAt?.toISOString(), earlier.toISOString());
    assert.equal(box?.lastUid, 12);
  } finally {
    imapInbox.read = null;
    delete process.env.TEST_INBOX_REPLY_PASS;
  }
});
