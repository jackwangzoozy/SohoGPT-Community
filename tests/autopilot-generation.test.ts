import { generationFixture } from "./autopilot-fixture";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, call, schema, userRow } from "./helpers";
import { GET as listCampaigns } from "../app/api/autopilot/campaigns/route";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { buildCampaignDetail } from "../lib/autopilot/dashboard";
import { drainAutopilot, runCampaigns } from "../lib/autopilot/tick";
import { parseModelEmail, questionCount, writePersonalized } from "../lib/write-email";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import { POST as createCustomer } from "../app/api/customers/route";
import { applyCampaignAction } from "../lib/autopilot/actions";
import type { ChatMessage } from "../lib/ai";

before(async () => { process.env.MAIL_SEND_MODE = "redirect"; process.env.LEAD_ENRICH = "off"; process.env.SELF_CRAWL = "off"; await setupDb(); });
after(async () => { await drainAutopilot(); await teardownDb(); });

const input = {
  company: { name: "Hemu", product: "hotel linen", advantage: "short runs", description: "", website: "", signature: "" },
  lead: { companyName: "Palace Hotel", country: "US", website: "", email: "buyer@palace.test" },
  research: { business: "hotel linen purchasing", fitScore: 88, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "ready" as const },
};
const mail = { subjects: ["Hotel linen supply", "Linen for guest rooms", "Room textile specifications"],
  body: "Your hotel buys linen for its guest rooms. Hemu supplies hotel linen in short runs. Would one specification sheet help?", personalization: "根据酒店采购业务写信。" };
const good = async (messages: ChatMessage[]) => JSON.stringify(mockEmailFromMessages(messages));
const bad = async (messages: ChatMessage[]) => JSON.stringify({ ...mockEmailFromMessages(messages), body: mail.body + " Could I send pricing too?" });


test("复现：退订句的问号不算第二个 CTA，生成和审核使用同一口径", () => {
  const body = mail.body + "\n\nNot a fit? Reply \"stop\" and I won't write again.";
  assert.equal(questionCount(body), 1);
  assert.equal(parseModelEmail(JSON.stringify({ ...mail, body }), "").ok, true);
});

test("复现：多个行动问句先自动重写，修正成功不生成失败占位", async () => {
  let calls = 0;
  const result = await writePersonalized(input, { complete: async (messages) => {
    calls++;
    if (calls === 1) return JSON.stringify({ ...mail, body: mail.body + " Could I send pricing too?" });
    assert.match(messages.at(-1)!.content, /一个问句/);
    return JSON.stringify(mail);
  } });
  assert.equal(calls, 2);
  assert.equal(result.degraded, false);
});

test("复现：生成失败不扣费、不计入成功草稿，列表和详情数字一致", async () => {
  const f = await generationFixture();
  await runCampaigns(new Date(), bad);
  await drainAutopilot();
  const detail = (await buildCampaignDetail(f.t, f.campaignId))!;
  assert.equal(detail.stats.draftsPending, 0);
  assert.equal(detail.leads[0].progress, "问题邮件 · 生成失败");
  assert.equal((await userRow(f.user.id))!.credits, 1000);
  assert.equal((await f.t.campaigns.get(f.campaignId))!.creditsSpent, 0);
  assert.equal(detail.stats.creditsToday, 0);
  const list = await call(listCampaigns, "GET", "/api/autopilot/campaigns", { cookie: f.user.cookie });
  const row = (list.json.campaigns as { id: string; summary: { pending: number } }[]).find(x => x.id === f.campaignId)!;
  assert.equal(row.summary.pending, detail.stats.draftsPending);
  assert.equal(detail.stats.unwritten.failed, 1);
  await f.t.campaigns.update(f.campaignId, { status: "done", pauseReason: "stopped" });
});

test("复现：达到合格目标后继续写已有合格客户，不纳入新的客户", async () => {
  const f = await generationFixture();
  // 通过业务流程产生“已经合格、正在等写信”的任务行。
  const first = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", good);
  assert.ok(first?.id, JSON.stringify(first));
  await f.t.emails.update(first.id, { status: "cancelled", idempotencyKey: "" });
  const job = (await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)))!;
  await f.t.campaignJobs.update(job.id, { status: "writing", emailId: "" });
  const extra = await call(createCustomer, "POST", "/api/customers", { cookie: f.user.cookie, body: {
    action: "create", companyName: "Another Hotel", email: "other@other-palace.test", country: "US",
    notes: "hotel linen purchasing for guest rooms", companyId: f.companyId,
  } });
  assert.equal(extra.status, 200);
  await runCampaigns(new Date(), good);
  await drainAutopilot();
  const next = (await f.t.campaignJobs.get(job.id))!;
  assert.ok(next.emailId, "不能达到目标后直接完成、漏掉已有的合格客户");
  const events = await f.t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, f.campaignId) });
  assert.equal(events.filter(e => e.type === "prospect_started").length, 0);
  assert.equal((await f.t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, f.campaignId) })).length, 1);
  await runCampaigns(new Date(), good);
  assert.equal((await f.t.campaigns.get(f.campaignId))!.status, "done");
});

test("达标收尾：无可用邮箱渠道时明确结束为查不到邮箱，旧达标任务可只处理剩余客户", async () => {
  const f = await generationFixture();
  await f.t.customers.update(f.leadId, { email: "" });
  const pending = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", good);
  assert.equal(pending?.needContact, true);
  await f.t.campaigns.update(f.campaignId, { status: "done", pauseReason: "done:goal" });
  const resumed = await applyCampaignAction(f.t, f.user.id, f.campaignId, "finish_pending");
  assert.equal(resumed.status, 200);
  await runCampaigns(new Date(), good);
  await drainAutopilot();
  assert.equal((await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)))!.status, "no_email");
  await runCampaigns(new Date(), good);
  assert.equal((await f.t.campaigns.get(f.campaignId))!.status, "done");
  assert.equal((await userRow(f.user.id))!.credits, 1000);
});

test("收尾仍遵守每日积分上限：余量不足一封时不写信、不扣费", async () => {
  const f = await generationFixture();
  await f.t.campaigns.update(f.campaignId, { dailyCapCredits: 5 });
  await runCampaigns(new Date(), good);
  await drainAutopilot();
  assert.equal((await f.t.emails.list()).length, 0);
  assert.equal((await userRow(f.user.id))!.credits, 1000);
  assert.equal((await f.t.campaigns.get(f.campaignId))!.pauseReason, "daily_credit_cap");
});
