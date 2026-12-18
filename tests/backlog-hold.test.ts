/**
 * `backlogFor()` 与详情/判定的挂起口径必须一致（2026-11-29 复核的确定缺口）。
 *
 * 缺口：`campaignStats`（详情页）和 `judge` 都把挂起的线索算成 `email_hold`（closed），
 * 但 `backlogFor()` 直接 `summarizeUnwritten(jobs, email)`、没读挂起集合，仍算成
 * `finding_email`（pending）。`backlogPlan` 在 `lettersLeft=1, waiting=0, findingEmail=1`
 * 时得出 `prospect=false` —— 一个已经不会自动再查的客户，把新发现给挤停了。
 *
 * 这份用例全部走真实业务入口（任务/线索/挂起/重开都调业务函数，不手工传 held）：
 *   · 详情 `buildCampaignDetail` 与调度 `backlogFor` 对同一份数据必须给出同一个数；
 *   · 只剩挂起时 `prospect` 必须为 true（未达目标仍能发现新公司）；
 *   · 未挂起的同状态客户仍然占「待补邮箱」预算；
 *   · `retry_email` 之后挂起解除，重新变回 pending。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, schema } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { generationFixture } from "./autopilot-fixture";
import { contactRound } from "../lib/autopilot/tick";
import { backlogFor } from "../lib/autopilot/tick";
import { buildCampaignDetail } from "../lib/autopilot/dashboard";
import { applyCampaignAction } from "../lib/autopilot/actions";
import { resolveBudget } from "../lib/autopilot/budget";
import { contactLookupKey, CONTACT_RETRY_MS } from "../lib/autopilot/contact-enrichment";
import { claimContactSearch, finishContactSearch } from "../lib/autopilot/contact-search-state";
import { insertCustomerEntry } from "../lib/customer-entry";

before(setupDb);
after(teardownDb);

/** 把任务改成「未达标的按目标跑」+ 余额只够写 1 封，便于观察 backlogPlan 的分流 */
async function shapeCampaign(f: Awaited<ReturnType<typeof generationFixture>>) {
  await f.t.campaigns.update(f.campaignId, { budgetMode: "goal", goalQualifiedLeads: 50, qualifiedCount: 0, dailyCapCredits: 0 });
  await asSystem((tx) => tx.update(schema.users).set({ credits: 10 }).where(eq(schema.users.id, f.user.id)));
}

/** 一个「合格、没邮箱、没官网」的线索 + 任务行（都不打网络） */
async function addLead(f: Awaited<ReturnType<typeof generationFixture>>, name: string) {
  const lead = await insertCustomerEntry(f.t, { companyName: name, contactName: "", website: "", email: "", phone: "", country: "United States", notes: "" }, "manual");
  await f.t.campaignJobs.insert({
    id: `job-${lead.id}`, campaignId: f.campaignId, customerId: lead.id, status: "need_contact",
    qualified: true, score: 90, createdAt: new Date(),
  });
  return lead;
}

/** 用业务接口把「3 次服务故障」造出来（冷却按真实时钟，测试里把时间点往前放） */
async function exhaust(f: Awaited<ReturnType<typeof generationFixture>>, leadId: string) {
  const lead = (await f.t.customers.get(leadId))!;
  const key = contactLookupKey(lead);
  for (let i = 3; i >= 1; i--) {
    const at = Date.now() - i * (CONTACT_RETRY_MS + 60_000);
    const token = await claimContactSearch(f.user.id, f.campaignId, leadId, key, at);
    assert.ok(token, "预占应该成功");
    await finishContactSearch(f.t, f.campaignId, leadId, key, token, "error");
  }
}

test("只剩挂起时：详情与 backlogFor 同一个数，且未达目标仍允许新发现", async () => {
  const f = await generationFixture();
  const held = await addLead(f, "Held Buyer");
  await shapeCampaign(f);
  await exhaust(f, held.id);
  const row = (await f.t.campaigns.get(f.campaignId))!;
  await contactRound(row, [{ country: "United States", buyerType: "hotel" }], [], new Set(), Date.now());

  const detail = await buildCampaignDetail(f.t, f.campaignId);
  assert.ok(detail);
  assert.equal(detail.stats.unwritten!.email_hold, 1, "详情页：挂起单独一档");
  assert.equal(detail.stats.unwritten!.pending, 0, "详情页：挂起不算待补邮箱");

  // 预算刚好够写 1 封：挂起客户不该占这个名额
  await shapeCampaign(f);
  const user = await f.t.me();
  const campaign = (await f.t.campaigns.get(f.campaignId))!;
  const budget = resolveBudget(campaign);
  const backlog = await backlogFor(campaign, user, budget);
  assert.equal(backlog.lettersLeft, 1);
  assert.equal(backlog.findingEmail, 0, "backlogFor 必须和详情页同口径：挂起不算「在补邮箱」");
  assert.equal(backlog.prospect, true, "只剩挂起时，任务仍应该去找新公司（旧实现这里会误判成 false）");
});

test("未挂起的同状态客户仍然占「待补邮箱」预算", async () => {
  const f = await generationFixture();
  const held = await addLead(f, "Held Buyer");
  await exhaust(f, held.id);
  const row = (await f.t.campaigns.get(f.campaignId))!;
  await contactRound(row, [{ country: "United States", buyerType: "hotel" }], [], new Set(), Date.now());
  const pending = await addLead(f, "Pending Buyer");

  await shapeCampaign(f);
  const user = await f.t.me();
  const campaign = (await f.t.campaigns.get(f.campaignId))!;
  const backlog = await backlogFor(campaign, user, resolveBudget(campaign));
  assert.equal(backlog.findingEmail, 1, "只有没挂起的那一家算「在补邮箱」");
  assert.equal(backlog.prospect, false, "预算只够写这 1 封时，先不要再找新公司");
  assert.ok(pending.id);
});

test("retry_email 之后挂起解除：重新变回待补邮箱", async () => {
  const f = await generationFixture();
  const held = await addLead(f, "Held Buyer");
  await exhaust(f, held.id);
  const row = (await f.t.campaigns.get(f.campaignId))!;
  await contactRound(row, [{ country: "United States", buyerType: "hotel" }], [], new Set(), Date.now());
  assert.equal((await buildCampaignDetail(f.t, f.campaignId))!.stats.unwritten!.email_hold, 1);

  // 真实动作入口：任务结束后重开
  await f.t.campaigns.update(f.campaignId, { status: "done", pauseReason: "done:goal" });
  const res = await applyCampaignAction(f.t, f.user.id, f.campaignId, "retry_email");
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const after = await buildCampaignDetail(f.t, f.campaignId);
  assert.equal(after!.stats.unwritten!.email_hold, 0, "挂起解除");
  assert.equal(after!.stats.unwritten!.finding_email, 1, "重新变回「在补邮箱」");

  await shapeCampaign(f);
  const campaign = (await f.t.campaigns.get(f.campaignId))!;
  const backlog = await backlogFor(campaign, await f.t.me(), resolveBudget(campaign));
  assert.equal(backlog.findingEmail, 1, "backlogFor 跟着变回来");
  assert.equal(backlog.prospect, false, "重开后它又占用预算，符合表格：先写完再找");
});
