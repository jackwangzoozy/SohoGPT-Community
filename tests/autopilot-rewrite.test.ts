import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, schema, userRow, createUser } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { rewriteFailedDraft, regenerateFailedDraft } from "../lib/autopilot/rewrite";
import { addEvent } from "../lib/autopilot/events";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import type { ChatMessage } from "../lib/ai";

before(async () => { process.env.MAIL_SEND_MODE = "redirect"; process.env.LEAD_ENRICH = "off"; await setupDb(); });
after(teardownDb);
const good = async (messages: ChatMessage[]) => JSON.stringify(mockEmailFromMessages(messages));
const bad = async () => JSON.stringify({ subjects: [], body: "", personalization: "" });

async function failedFixture() {
  const f = await generationFixture();
  const failed = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", bad);
  assert.ok(failed?.degraded && failed.id);
  await f.t.campaigns.update(f.campaignId, { status: "done", pauseReason: "done:goal" });
  return { ...f, emailId: failed.id };
}

test("重写：已结束任务复用已有背调和当前品牌，更新同一封草稿且只收费一次", async () => {
  const f = await failedFixture();
  const old = (await f.t.emails.get(f.emailId))!;
  await f.t.companies.update(f.companyId, { name: "Current Brand" });
  const result = await rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 0, async messages => {
    const prompt = messages.map(m => m.content).join("\n");
    assert.match(prompt, /Current Brand/);
    return good(messages);
  });
  assert.equal(result.degraded, false);
  const mail = (await f.t.emails.get(f.emailId))!;
  assert.equal(mail.status, "draft");
  assert.equal(mail.researchSnapshot, old.researchSnapshot);
  assert.equal(mail.manualApprovedAt, null);
  assert.equal((await f.t.emails.list()).length, 1);
  assert.equal((await userRow(f.user.id))!.credits, 990);
  assert.equal((await f.t.campaigns.get(f.campaignId))!.creditsSpent, 10);
  assert.equal((await f.t.campaigns.get(f.campaignId))!.status, "done");
});

test("重写：历史失败信已经收费时，成功重写不再次扣费", async () => {
  const f = await failedFixture();
  // 旧版本以 lead_drafted 记录已收费失败信；保留这条历史收费凭据。
  await addEvent(f.user.id, f.campaignId, "lead_drafted", { emailId: f.emailId, degraded: true });
  await f.t.campaigns.update(f.campaignId, { creditsSpent: 10 });
  const beforeBalance = (await userRow(f.user.id))!.credits;
  await rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 0, good);
  assert.equal((await userRow(f.user.id))!.credits, beforeBalance);
  assert.equal((await f.t.campaigns.get(f.campaignId))!.creditsSpent, 10);
});

test("重写：再次失败保存原因、不扣费，下一次可以继续重试", async () => {
  const f = await failedFixture();
  const failed = await rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 0, bad);
  assert.equal(failed.degraded, true);
  assert.match((await f.t.emails.get(f.emailId))!.error, /正文为空/);
  assert.equal((await userRow(f.user.id))!.credits, 1000);
  await rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 1, good);
  assert.equal((await f.t.emails.list()).length, 1);
  assert.equal((await userRow(f.user.id))!.credits, 990);
});

test("重写：并发点击和过期请求只生成一次，不重复写信扣费", async () => {
  const f = await failedFixture();
  let calls = 0;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const first = rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 0, async messages => {
    calls++; entered(); await blocked; return good(messages);
  });
  await started;
  try {
    await assert.rejects(rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 0, good), /重写|变化/);
  } finally { release(); }
  await first;
  await assert.rejects(rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 0, good), /变化|失败/);
  assert.equal(calls, 1);
  assert.equal((await userRow(f.user.id))!.credits, 990);
});

test("重写：跨租户请求不调用模型，预算不足保留原失败记录", async () => {
  const f = await failedFixture();
  const stranger = await createUser();
  let calls = 0;
  const complete = async (messages: ChatMessage[]) => { calls++; return good(messages); };
  await assert.rejects(rewriteFailedDraft(stranger.id, f.campaignId, f.leadId, f.emailId, 0, complete), /不存在/);
  await f.t.campaigns.update(f.campaignId, { budgetMode: "fixed_credits", capCredits: 5, budgetValue: 5 });
  await assert.rejects(rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 0, complete), /预算|积分/);
  assert.equal(calls, 0);
  assert.equal((await f.t.emails.get(f.emailId))!.degraded, true);
  assert.equal((await userRow(f.user.id))!.credits, 1000);
  assert.equal((await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)))!.status, "generation_failed");
});

test("重写：进程中断后的过期租约可以恢复，重复失败的旧请求不能覆盖新结果", async () => {
  const f = await failedFixture();
  const job = (await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)))!;
  await f.t.campaignJobs.update(job.id, { status: "rewriting", writeToken: "abandoned", writeStartedAt: new Date(Date.now() - 11 * 60_000) });
  await rewriteFailedDraft(f.user.id, f.campaignId, f.leadId, f.emailId, 0, good);
  const updated = (await f.t.campaignJobs.get(job.id))!;
  assert.equal(updated.status, "drafted");
  assert.equal(updated.writeToken, "");
  assert.equal(updated.writeStartedAt, null);
  assert.equal(updated.writeRevision, 1);
});

test("邮件管理再次生成：按邮件 id 找回线索，同一封草稿从「AI 未生成」变回可发草稿", async () => {
  const f = await failedFixture();
  const before = (await f.t.emails.get(f.emailId))!;
  assert.equal(before.status, "draft");
  assert.match(before.subject, /AI 未生成/);
  const result = await regenerateFailedDraft(f.user.id, f.emailId, good);
  assert.equal(result.degraded, false);
  assert.equal(result.emailId, f.emailId);
  const mail = (await f.t.emails.get(f.emailId))!;
  assert.equal(mail.degraded, false);
  assert.equal(mail.status, "draft");
  assert.equal(mail.error, "");
  assert.doesNotMatch(mail.subject, /AI 未生成/);
  assert.ok(mail.text.trim().length > 20);
  // 只更新这一封，不新建草稿；积分只扣一次
  assert.equal((await f.t.emails.list()).length, 1);
  assert.equal((await userRow(f.user.id))!.credits, 990);
  const job = (await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)))!;
  assert.equal(job.status, "drafted");
  assert.equal(job.writeToken, "");
  assert.equal((await f.t.campaigns.get(f.campaignId))!.status, "done");
});

test("邮件管理再次生成：正常草稿、已删邮件、别人家的邮件都点不动", async () => {
  const f = await failedFixture();
  await regenerateFailedDraft(f.user.id, f.emailId, good);
  // 已经写好了的草稿再点：不该重复扣费也不该重写
  await assert.rejects(regenerateFailedDraft(f.user.id, f.emailId, good), /AI 未生成|只有/);
  assert.equal((await userRow(f.user.id))!.credits, 990);

  const g = await failedFixture();
  await g.t.emails.update(g.emailId, { deletedAt: new Date() });
  await assert.rejects(regenerateFailedDraft(g.user.id, g.emailId, good), /不存在/);

  await assert.rejects(regenerateFailedDraft(g.user.id, "no-such-email-id", good), /不存在/);

  const h = await failedFixture();
  const stranger = await createUser();
  await assert.rejects(regenerateFailedDraft(stranger.id, h.emailId, good), /不存在/);
  assert.equal((await h.t.emails.get(h.emailId))!.degraded, true);
  assert.equal((await userRow(h.user.id))!.credits, 1000);
});

test("邮件管理再次生成：又没写出来时保留原因、不扣积分，还能接着点", async () => {
  const f = await failedFixture();
  const again = await regenerateFailedDraft(f.user.id, f.emailId, bad);
  assert.equal(again.degraded, true);
  assert.match(again.reason, /正文为空/);
  const mail = (await f.t.emails.get(f.emailId))!;
  assert.equal(mail.degraded, true);
  assert.match(mail.subject, /AI 未生成/);
  assert.equal((await userRow(f.user.id))!.credits, 1000);
  assert.equal((await f.t.emails.list()).length, 1);
  // 失败一次后 writeRevision 递增，用最新 revision 仍可重试成功
  const ok = await regenerateFailedDraft(f.user.id, f.emailId, good);
  assert.equal(ok.degraded, false);
  assert.equal((await userRow(f.user.id))!.credits, 990);
  assert.equal((await f.t.emails.list()).length, 1);
});
