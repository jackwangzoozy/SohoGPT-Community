import { checkOutreachSignature } from "../lib/outreach-signature";
import { seedVerifiedContact } from "./verified-contact-fixture";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { POST as campaigns } from "../app/api/autopilot/campaigns/route";
import { POST as emails } from "../app/api/emails/route";
import { POST as settings } from "../app/api/settings/route";
import { sendEmailNow, smtpDelivery } from "../lib/mail";
import { filesDir, saveFileBytes } from "../lib/files-store";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { simpleParser } from "mailparser";
import { outreachQueueBlock } from "../lib/send-gate";
import { tenant } from "../lib/tenancy";
import { LEGACY_OPT_OUT } from "../lib/email-closing";
import { withPersonalization } from "../lib/write-email";
import { call, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

test("全自动发信核对公司签名，档案更新后旧草稿退回问题草稿并核对后重排", async (ctx) => {
  const user = await createUser();
  const t = tenant(user.id);
  const saveBrand = (signature: string, id?: string, signatureImageId?: string) =>
    call(settings, "POST", "/api/settings", {
      cookie: user.cookie,
      body: { action: "company.save", id, name: "Test Brand", product: "cotton sheets and towels", signature, signatureImageId },
    });
  const oldSignature = "Best regards,\nAlice Chen\nTest Brand";
  const profile = await saveBrand(oldSignature);
  assert.equal(profile.status, 200);
  const companyId = String(profile.json.id);
  const smtpId = await createTestMailbox(user, companyId);
  const campaign = await call(campaigns, "POST", "/api/autopilot/campaigns", {
    cookie: user.cookie,
    body: { companyId, smtpId, countries: ["沙特"], buyerTypes: ["分销商"] },
  });
  assert.equal(campaign.status, 200);
  const campaignId = String(campaign.json.id);
  await t.campaigns.update(campaignId, { status: "running", autonomy: "send" });

  const body = [
    "Dear Harbor team,",
    "Your linen range serves independent hotels that order replacement stock throughout the year.",
    "Test Brand makes cotton sheets and towels for hotels that need consistent sizes across repeat orders.",
    "Would a one-page size comparison help your team check what fits your current range?",
    LEGACY_OPT_OUT,
  ].join("\n\n");
  const to = "casey@harbor.test";
  const draft = await call(emails, "POST", "/api/emails", {
    cookie: user.cookie,
    body: { action: "compose", companyId, smtpId, to, subject: "linen sizing for Harbor", text: `${body}\n\n${oldSignature}` },
  });
  assert.equal(draft.status, 200);
  const id = String(draft.json.id);
  const subjects = JSON.stringify(["linen sizing for Harbor", "cotton towels for Harbor", "Harbor replacement stock"]);
  await t.emails.update(id, { campaignId, origin: "autopilot", subjects });
  await seedVerifiedContact(ctx, user, to);
  const getMail = async () => {
    const mail = await t.emails.get(id);
    assert.ok(mail);
    return mail;
  };
  assert.equal(await outreachQueueBlock(user.id, await getMail()), null);

  const scheduledAt = new Date();
  await t.emails.update(id, { status: "queued", scheduledAt });
  const newSignature = "Best regards,\nBob Lin\nTest Brand";
  assert.equal((await saveBrand(newSignature, companyId)).status, 200);
  const transport = ctx.mock.method(smtpDelivery, "open", async () => ({
    sendMail: async () => ({ accepted: ["redirect"], messageId: "signed" }),
    close() {},
  }));
  await assert.rejects(sendEmailNow(user.id, id), /邮件签名与公司档案不一致/);
  assert.equal(transport.mock.callCount(), 0);
  const reverted = await getMail();
  assert.equal(reverted.status, "draft");
  assert.equal(reverted.scheduledAt, null);
  assert.match(reverted.error, /邮件签名与公司档案不一致/);

  await t.emails.update(id, { text: withPersonalization(body, newSignature) });
  assert.match((await checkOutreachSignature(t, await getMail())).error ?? "", /邮件签名与公司档案不一致/);

  await t.emails.update(id, { text: withPersonalization(`${body}\n\n${newSignature.replaceAll("\n", "\r\n")}`, "改用当前档案的签名") });
  assert.equal((await saveBrand(newSignature, companyId, "profile-signature-image")).status, 200);
  assert.match((await checkOutreachSignature(t, await getMail())).error ?? "", /缺少公司档案中的签名图片/);
  assert.equal((await saveBrand("", companyId)).status, 200);
  assert.match((await checkOutreachSignature(t, await getMail())).error ?? "", /公司档案缺少邮件签名/);
  assert.equal((await saveBrand(newSignature, companyId)).status, 200);
  const refreshed = await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "refresh-signature", id } });
  assert.equal(refreshed.status, 200);
  assert.match(await outreachQueueBlock(user.id, await getMail()) ?? "", /人工核对/);
  const retry = await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "retry", id, revision: (await getMail()).deliveryRevision, confirm: true, reviewNote: "签名检查阶段拦截，未连接发信服务器，已更新签名", overrideQuality: true } });
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
  assert.deepEqual(await sendEmailNow(user.id, id), { ok: true, messageId: "signed" });
  assert.equal(transport.mock.callCount(), 1);
});

test("人工确认的托管开发信更新签名后可发，图片随邮件内联发送", async (ctx) => {
  const user = await createUser();
  const t = tenant(user.id);
  const save = (body: object) => call(settings, "POST", "/api/settings", {
    cookie: user.cookie, body: { action: "company.save", name: "Test Brand", ...body },
  });
  const oldSignature = "Best regards,\nAlice Chen\nTest Brand";
  const profile = await save({ signature: oldSignature });
  const companyId = String(profile.json.id);
  const smtpId = await createTestMailbox(user, companyId);
  const created = await call(campaigns, "POST", "/api/autopilot/campaigns", {
    cookie: user.cookie, body: { companyId, smtpId, countries: ["沙特"], buyerTypes: ["分销商"] },
  });
  assert.equal(created.status, 200);
  const campaignId = String(created.json.id);
  await t.campaigns.update(campaignId, { status: "running", autonomy: "draft" });
  const post = (body: object) => call(emails, "POST", "/api/emails", { cookie: user.cookie, body });
  const content = "Dear Harbor team,\n\nWould a cotton towel specification help?";
  const createdMail = await post({ action: "compose", companyId, smtpId, to: "casey@harbor.test", subject: "Harbor towel specifications", text: content });
  assert.equal(createdMail.status, 200);
  const id = String(createdMail.json.id);
  await t.emails.update(id, { origin: "autopilot", campaignId });
  await seedVerifiedContact(ctx, user, "casey@harbor.test");
  assert.equal((await t.emails.get(id))?.text, `${content}\n\n${oldSignature}`);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2sAAAAASUVORK5CYII=", "base64");
  const image = await saveFileBytes(user.id, { name: "signature.png", mime: "image/png", bytes: png, companyId });
  try {
    const newSignature = "Best regards,\nBob & Lin\nTest Brand";
    assert.equal((await save({ id: companyId, signature: newSignature, signatureImageId: image.id })).status, 200);
    const queue = () => post({ action: "queue", id, confirm: true, overrideQuality: true });
    const stale = await queue();
    assert.equal(stale.status, 422);
    assert.match(String(stale.json.error), /签名/);
    const refreshed = await post({ action: "refresh-signature", id });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
    assert.equal((await t.emails.get(id))?.text, `${content}\n\n${newSignature}`);
    assert.equal((await queue()).status, 200);

    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const send = ctx.mock.fn(async (message: SendMailOptions) => {
      const wire = await transport.sendMail(message);
      const parsed = await simpleParser(wire.message as Buffer, { skipImageLinks: true });
      assert.equal(parsed.text?.trim(), `${content}\n\n${newSignature}`);
      assert.match(String(parsed.html), /Bob &amp; Lin/);
      assert.ok(parsed.attachments[0]?.contentId);
      assert.ok(String(parsed.html).includes("cid:" + parsed.attachments[0].contentId.slice(1, -1)));
      assert.deepEqual(parsed.attachments[0].content, png);
      assert.equal(parsed.attachments[0].contentType, "image/png");
      return { accepted: ["redirect"], messageId: "signed" };
    });
    const smtp = ctx.mock.method(smtpDelivery, "open", async () => ({ sendMail: send, close() {} }));
    const imagePath = join(filesDir(), image.id);
    await unlink(imagePath);
    await assert.rejects(sendEmailNow(user.id, id), /签名图片无法加载/);
    assert.equal(smtp.mock.callCount(), 0);
    assert.equal((await t.emails.get(id))?.status, "draft");
    assert.equal((await t.emails.get(id))?.manualApprovedAt, null);
    await writeFile(imagePath, png);
    const retry = await post({ action: "retry", id, revision: (await t.emails.get(id))!.deliveryRevision, confirm: true, reviewNote: "图片检查阶段拦截，未发送，图片已恢复", overrideQuality: true });
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    await sendEmailNow(user.id, id);
    assert.equal(send.mock.callCount(), 1);
    assert.equal((await t.emails.get(id))?.origin, "autopilot");
  } finally {
    await unlink(join(filesDir(), image.id)).catch(() => {});
  }
});
