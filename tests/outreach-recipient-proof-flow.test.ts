import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createTestBrand, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { POST as customerPost } from "../app/api/customers/route";
import { POST as emailPost } from "../app/api/emails/route";
import { strictColdRecipientBlock } from "../lib/email-contact-review";
import { smtpDelivery, sendEmailNow } from "../lib/mail";

before(setupDb);
after(teardownDb);

test("cold approval requires address verification plus explicit current role evidence before queue or dispatch", async ctx => {
  const savedEnv = { url: process.env.EMAIL_VERIFY_URL, mode: process.env.MAIL_SEND_MODE, redirect: process.env.MAIL_REDIRECT_TO };
  process.env.MAIL_SEND_MODE = "redirect";
  process.env.MAIL_REDIRECT_TO = "audit@redirect.test";
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user, "Best regards,\nCasey Seller\nTest Brand");
  const smtpId = await createTestMailbox(user, companyId);
  const callCustomer = (body: Record<string, unknown>) => call(customerPost, "POST", "/api/customers", { cookie: user.cookie, body });
  const callMail = (body: Record<string, unknown>) => call(emailPost, "POST", "/api/emails", { cookie: user.cookie, body });
  const address = "casey@buyer.test";
  const lead = await callCustomer({ action: "create", companyName: "Buyer Test", contactName: "Casey Buyer",
    website: "https://buyer.test", email: address, companyId });
  assert.equal(lead.status, 200);
  const id = (lead.json.customer as { id: string }).id;
  const compose = await callMail({ action: "compose", companyId, smtpId, to: address, subject: "Buying options", text: "Hello Casey,\n\nCan I send two options?" });
  assert.equal(compose.status, 200, JSON.stringify(compose.json));
  const mailId = String(compose.json.id);
  await t.emails.update(mailId, { origin: "autopilot" });
  try {
    const verify = await callCustomer({ action: "verify_email_recipient", id, email: address });
    assert.equal(verify.status, 422);
    assert.match(String(verify.json.error), /尚未配置/);
    const wrongSource = await callCustomer({ action: "confirm_email", id, email: address, recordColdEvidence: true,
      contactRole: "Category Buyer", reviewNote: "核对了当前采购身份和邮箱", sourceUrl: "https://another.test/team" });
    assert.equal(wrongSource.status, 422);
    const confirmed = await callCustomer({ action: "confirm_email", id, email: address, recordColdEvidence: true,
      contactRole: "Category Buyer", reviewNote: "官网采购团队页注明姓名岗位与邮箱", sourceUrl: "https://buyer.test/team" });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    const manual = { ...(await t.emails.get(mailId))!, manualApprovedAt: new Date() };
    assert.match((await strictColdRecipientBlock(t, manual)) || "", /逐地址验证/);
    const queue = await callMail({ action: "queue", id: mailId, confirm: true, overrideQuality: true, bulkApproval: true });
    assert.equal(queue.status, 422);
    assert.equal(await t.emails.count(), 1);

    process.env.EMAIL_VERIFY_URL = "https://test-only.invalid/verify";
    const mockFetch = ctx.mock.method(globalThis, "fetch", async () => Response.json({ status: "valid" }));
    const request = { action: "verify_email_recipient", id, email: address };
    const [verified, concurrent] = await Promise.all([callCustomer(request), callCustomer(request)]);
    assert.equal(verified.status, 200, JSON.stringify(verified.json));
    assert.equal(concurrent.status, 200, JSON.stringify(concurrent.json));
    assert.equal(mockFetch.mock.callCount(), 1, "parallel review clicks share one independent check");
    const cached = await callCustomer(request);
    assert.equal(cached.status, 200);
    assert.equal((cached.json.verification as { source: string }).source, "cache");
    assert.equal(mockFetch.mock.callCount(), 1, "a fresh exact-address proof is reused");
    assert.equal((await t.emails.get(mailId))?.status, "draft");
    assert.equal(await strictColdRecipientBlock(t, manual, true), null);
    mockFetch.mock.mockImplementation(async () => Response.json({ status: "catch_all" }));
    const reverify = await callCustomer({ action: "verify_email_recipient", id, email: address, forceRecipientVerification: true });
    assert.equal(reverify.status, 422);
    assert.match((await strictColdRecipientBlock(t, manual, true)) || "", /逐地址验证/);

    await t.emails.update(mailId, { status: "queued", recipientCheckedAddress: address, manualApprovedAt: new Date() });
    const noSmtp = ctx.mock.method(smtpDelivery, "open", async () => { throw Error("SMTP must not be invoked"); });
    await assert.rejects(sendEmailNow(user.id, mailId), /逐地址验证/);
    assert.equal(noSmtp.mock.callCount(), 0);
  } finally {
    if (savedEnv.url === undefined) delete process.env.EMAIL_VERIFY_URL; else process.env.EMAIL_VERIFY_URL = savedEnv.url;
    if (savedEnv.mode === undefined) delete process.env.MAIL_SEND_MODE; else process.env.MAIL_SEND_MODE = savedEnv.mode;
    if (savedEnv.redirect === undefined) delete process.env.MAIL_REDIRECT_TO; else process.env.MAIL_REDIRECT_TO = savedEnv.redirect;
  }
});
