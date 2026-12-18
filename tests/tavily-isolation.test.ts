/**
 * Task5 普通入口隔离（真实 PG）：专用批次成员不得进入普通批量起草/普通背调/找人。
 * 只读调用 chain 的 addBatchMembers 造成员，不改批次模块。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import http from "node:http";
import { eq } from "drizzle-orm";
import { db, schema } from "../lib/db";
import { tenant } from "../lib/tenancy";
import { setupDb, teardownDb } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
import { applyCampaignAction } from "../lib/autopilot/actions";
import { addBatchMembers } from "../lib/tavily-batch";
import { batchDraftCustomer } from "../lib/customer-batch-draft";
import { prepareCustomerResearch } from "../lib/customer-research";
import { personRound } from "../lib/autopilot/people";
import { contactRound, drainAutopilot, runCampaigns } from "../lib/autopilot/tick";

let tavilyHits = 0;

/** 停掉本测试自己创建、且不是当前用例的 campaign（用业务 action，按各自 tenant 作用域） */
async function stopOtherTestCampaigns(current: string) {
  for (const c of createdCampaigns) {
    if (c.campaignId === current) continue;
    const t = tenant(c.userId);
    const row = await t.campaigns.get(c.campaignId);
    if (row && row.status !== "done" && row.status !== "paused") {
      await applyCampaignAction(t, c.userId, c.campaignId, "stop").catch(() => {});
    }
  }
}
const createdCampaigns: { userId: string; campaignId: string }[] = [];
let server: http.Server | null = null;

before(async () => {
  await setupDb();
  // 本地假 Tavily：只接受 loopback，不发真实请求
  server = http.createServer((req, res) => {
    tavilyHits += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ query: "contact", results: [{ title: "Contact", url: "https://client060.test/contact", content: "Email: info@client060.test" }] }));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const port = (server!.address() as { port: number }).port;
  process.env.TAVILY_API_KEY = "test-key";
  process.env.TAVILY_API_BASE = `http://127.0.0.1:${port}`;
});
after(async () => {
  await teardownDb();
  server?.close();
});

async function fixture() {
  const f = await generationFixture();
  createdCampaigns.push({ userId: f.user.id, campaignId: f.campaignId });
  await addBatchMembers(f.t, { userId: f.user.id, companyId: f.companyId, batchId: "b1", members: [{ customerId: f.leadId, cutpoint: "hotel linen" }] });
  return f;
}

test("未背调专用成员明确提示先背调，不评分不背调不起草", async () => {
  const f = await fixture();
  const before = { a: (await f.t.leadAssessments.list({})).length, r: (await f.t.leadResearches.list({})).length };
  const out = await batchDraftCustomer(f.user.id, f.leadId, f.companyId);
  assert.equal(out.status, "skipped");
  assert.match(out.reason, /先背调.*批量背调/, "必须明确引导先发起批量背调");
  assert.equal((await f.t.leadAssessments.list({})).length, before.a);
  assert.equal((await f.t.leadResearches.list({})).length, before.r);
  assert.equal((await f.t.emails.list({})).length, 0);
});

test("普通背调入口：专用成员 409，不写 research", async () => {
  const f = await fixture();
  const before = (await f.t.leadResearches.list({})).length;
  await assert.rejects(() => prepareCustomerResearch(f.user.id, f.leadId, f.companyId), /专用批次/);
  assert.equal((await f.t.leadResearches.list({})).length, before);
});

test("找人：专用成员不启动任何 actor", async () => {
  const f = await fixture();
  const job = (await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)));
  if (job) await f.t.campaignJobs.update(job.id, { status: "need_person" });
  let launched = 0;
  const out = await personRound(f.user.id, f.campaignId, { launch: (async () => { launched += 1; return { id: "run" }; }) as never });
  assert.equal(launched, 0);
  assert.equal(out.started, 0);
});

test("同客户在另一品牌下不受影响", async () => {
  const f = await fixture();
  const other = crypto.randomUUID();
  await f.t.companies.insert({ id: other, name: "Other", product: "x", advantage: "", description: "", website: "", signature: "", createdAt: new Date() } as never);
  await f.t.customerCompanyLinks.insert({ id: crypto.randomUUID(), userId: f.user.id, companyId: other, customerId: f.leadId } as never);
  const out = await batchDraftCustomer(f.user.id, f.leadId, other);
  assert.notEqual(out.reason?.includes("needs_batch"), true);
});

test("contactRound：专用成员不发起任何补邮箱；非专用同等条件会发起", async () => {
  const f = await fixture();
  const campaign = (await f.t.campaigns.get(f.campaignId))!;
  const jobId = (await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)))?.id ?? crypto.randomUUID();
  if (!(await f.t.campaignJobs.get(jobId))) await f.t.campaignJobs.insert({ id: jobId, userId: f.user.id, campaignId: f.campaignId, customerId: f.leadId, status: "need_contact", score: 0, qualified: true, emailId: "", error: "", createdAt: new Date(), updatedAt: new Date() } as never);
  await f.t.campaignJobs.update(jobId, { status: "need_contact", qualified: true, emailId: "" });
  await f.t.customers.update(f.leadId, { email: "" });
  let launched = 0;
  const launch = (async () => { launched += 1; return { id: "run-1", datasetId: "" }; }) as never;
  await contactRound(campaign, [{ country: "US", buyerType: "hotel" }], [], new Set(), Date.now(), false, { launch });
  assert.equal(launched, 0, "专用成员必须 0 调用");
  const events = await f.t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, f.campaignId) });
  assert.equal(events.some((e) => e.type === "contact_lookup_started"), false);
  assert.equal(tavilyHits, 0, "专用成员必须 0 次 Tavily");

  // 非专用同等 fixture：走真实 Tavily 路径（本地假服务），证明隔离不是空跑
  const g = await generationFixture();
  await g.t.campaigns.update(g.campaignId, { channels: "maps,search,contacts,content" } as never);
  const gc = (await g.t.campaigns.get(g.campaignId))!;
  const gjId = (await g.t.campaignJobs.find(eq(schema.campaignJobs.customerId, g.leadId)))?.id ?? crypto.randomUUID();
  if (!(await g.t.campaignJobs.get(gjId))) await g.t.campaignJobs.insert({ id: gjId, userId: g.user.id, campaignId: g.campaignId, customerId: g.leadId, status: "need_contact", score: 0, qualified: true, emailId: "", error: "", createdAt: new Date(), updatedAt: new Date() } as never);
  await g.t.campaignJobs.update(gjId, { status: "need_contact", qualified: true, emailId: "" });
  await g.t.customers.update(g.leadId, { email: "info@client060.test", website: "https://client060.test" });
  const hitsBefore = tavilyHits;
  await contactRound(gc, [{ country: "US", buyerType: "hotel" }], [], new Set(), Date.now(), false);
  assert.ok(tavilyHits > hitsBefore, `普通客户应真实调用 Tavily（hits ${hitsBefore}→${tavilyHits}）`);
  const gevents = await g.t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, g.campaignId) });
  assert.ok(gevents.some((e) => e.type === "contact_lookup_started"), "应有逐家尝试回执");
  assert.ok(tavilyHits > 0);
});

test("personRound：普通同等 fixture 会启动（证明 launch=0 不是空跑）", async () => {
  const g = await generationFixture();
  const pjId = (await g.t.campaignJobs.find(eq(schema.campaignJobs.customerId, g.leadId)))?.id ?? crypto.randomUUID();
  if (!(await g.t.campaignJobs.get(pjId))) await g.t.campaignJobs.insert({ id: pjId, userId: g.user.id, campaignId: g.campaignId, customerId: g.leadId, status: "need_person", score: 0, qualified: true, emailId: "", error: "", createdAt: new Date(), updatedAt: new Date() } as never);
  await g.t.campaignJobs.update(pjId, { status: "need_person", qualified: true });
  let launched = 0;
  const out = await personRound(g.user.id, g.campaignId, { launch: (async () => { launched += 1; return { id: "p-run" }; }) as never });
  assert.ok(out.started + out.resumed > 0 || launched > 0, JSON.stringify({ out, launched }));
});

test("runCampaigns(goalReached)：专用成员不进普通评分/写信/补邮箱，job 记录保留", async () => {
  const f = await fixture();
  const jobId = (await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)))?.id ?? crypto.randomUUID();
  if (!(await f.t.campaignJobs.get(jobId))) await f.t.campaignJobs.insert({ id: jobId, userId: f.user.id, campaignId: f.campaignId, customerId: f.leadId, status: "need_contact", score: 0, qualified: true, emailId: "", error: "", createdAt: new Date(), updatedAt: new Date() } as never);
  await f.t.campaignJobs.update(jobId, { status: "need_contact", qualified: true, emailId: "" });
  await f.t.customers.update(f.leadId, { email: "", website: "https://client060.test" });
  await f.t.campaigns.update(f.campaignId, { finishOnly: true, qualifiedCount: 1, goalQualifiedLeads: 1, channels: "maps,search,contacts,content" } as never);
  await stopOtherTestCampaigns(f.campaignId);
  const startedAt = new Date();
  const before = { mails: (await f.t.emails.list({})).length, assess: (await f.t.leadAssessments.list({})).length, hits: tavilyHits };
  await runCampaigns(new Date(), (async () => "{}") as never);
  await drainAutopilot();
  assert.equal((await f.t.emails.list({})).length, before.mails, "不能写普通草稿");
  assert.equal((await f.t.leadAssessments.list({})).length, before.assess, "不能评分");
  // tick 不跑专用批次；只含专用客户时应当 0 付费调用
  const attempts = (await db.select().from(schema.apiRequestAttempts)) as { tenantId?: string; campaignId?: string; createdAt?: Date; stepId?: string }[];
  const mine = attempts.filter((a) => a.tenantId === f.user.id && a.campaignId === f.campaignId && a.createdAt && a.createdAt >= startedAt);
  assert.equal(mine.length, 0, `当前专用 campaign 不应有付费调用：${mine.map((a) => a.stepId).join(",")}`);
  // 只按当前 tenant+campaign 归因；全局计数会被其它 tenant 的 fixture 污染
  void before.hits;
  const ce = await f.t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, f.campaignId) });
  assert.equal(ce.some((e) => e.type === "contact_lookup_started"), false, "不能走普通补邮箱");
  assert.ok(await f.t.campaignJobs.get(jobId), "任务记录必须保留");
});

test("recovered：已有 qualified job + 后来补到邮箱的专用成员，不评分/不写信/不补邮箱", async () => {
  const f = await fixture();
  await stopOtherTestCampaigns(f.campaignId);
  const jobId = (await f.t.campaignJobs.find(eq(schema.campaignJobs.customerId, f.leadId)))?.id ?? crypto.randomUUID();
  if (!(await f.t.campaignJobs.get(jobId))) await f.t.campaignJobs.insert({ id: jobId, userId: f.user.id, campaignId: f.campaignId, customerId: f.leadId, status: "need_contact", score: 0, qualified: true, emailId: "", error: "", createdAt: new Date(), updatedAt: new Date() } as never);
  await f.t.campaignJobs.update(jobId, { status: "need_contact", qualified: true, emailId: "" });
  await f.t.customers.update(f.leadId, { email: "buyer.late@client060.test", website: "https://client060.test" });
  await f.t.campaigns.update(f.campaignId, { status: "running", finishOnly: false } as never);
  const before = { mails: (await f.t.emails.list({})).length, assess: (await f.t.leadAssessments.list({})).length, score: (await f.t.customers.get(f.leadId))!.fitScore };
  const startedAt = new Date();
  await runCampaigns(new Date(), (async () => "{}") as never);
  await drainAutopilot();
  const mine = ((await db.select().from(schema.apiRequestAttempts)) as { tenantId?: string; campaignId?: string; createdAt?: Date }[])
    .filter((a) => a.tenantId === f.user.id && a.campaignId === f.campaignId && a.createdAt && a.createdAt >= startedAt);
  assert.equal(mine.length, 0, "recovered 专用成员不应有付费调用");
  assert.equal((await f.t.emails.list({})).length, before.mails);
  assert.equal((await f.t.leadAssessments.list({})).length, before.assess);
  assert.equal((await f.t.customers.get(f.leadId))!.fitScore, before.score);
  assert.ok(await f.t.campaignJobs.get(jobId), "job 记录保留");
});

test("manual batch 异品牌正例：真的到达背调/生成边界（非 skip）", async () => {
  const f = await fixture();
  const other = crypto.randomUUID();
  await f.t.companies.insert({ id: other, name: "OtherBrand", product: "slow feeder bowls", advantage: "", description: "", website: "", signature: "", buyerPersonas: JSON.stringify(["retail"]), createdAt: new Date() } as never);
  await f.t.customerCompanyLinks.insert({ id: crypto.randomUUID(), userId: f.user.id, companyId: other, customerId: f.leadId } as never);
  const before = (await f.t.leadResearches.list({})).length;
  const out = await batchDraftCustomer(f.user.id, f.leadId, other, (async (m: never) => {
    const { mockEmailFromMessages } = await import("../scripts/mock-email.mjs");
    return JSON.stringify(mockEmailFromMessages(m));
  }) as never);
  const researches = (await f.t.leadResearches.list({})).length;
  const mails = (await f.t.emails.list({})).length;
  assert.equal(out.reason?.includes("needs_batch") ?? false, false);
  assert.ok(researches > before || mails > 0 || out.status === "drafted", JSON.stringify({ out, researches, mails }));
});

async function memberWithCandidates(f: Awaited<ReturnType<typeof generationFixture>>, candidates: string[]) {
  await addBatchMembers(f.t, { userId: f.user.id, companyId: f.companyId, batchId: "bm1", members: [{ customerId: f.leadId, cutpoint: "hotel linen" }] });
  const rows = await f.t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, f.leadId) });
  const id = rows[0]!.id;
  await f.t.batchMemberships.update(id, { emailCandidates: JSON.stringify(candidates) } as never);
  return id;
}

test("生成接缝：成员候选可生成、旧主邮箱不被覆盖、陌生地址与错 member 拒绝", async () => {
  const { generateBatchFirstTouch } = await import("../lib/write-email");
  const { mockEmailFromMessages } = await import("../scripts/mock-email.mjs");
  const complete = (async (m: never) => JSON.stringify(mockEmailFromMessages(m))) as never;
  const f = await generationFixture();
  const memberId = await memberWithCandidates(f, ["new.candidate@client060.test"]);
  const oldEmail = (await f.t.customers.get(f.leadId))!.email;

  // 1) 成员新候选可生成
  const ok = await generateBatchFirstTouch({
    userId: f.user.id, companyId: f.companyId, customerId: f.leadId, membershipId: memberId,
    to: "new.candidate@client060.test", cutpoint: "hotel linen", evidence: "site says hotel linen",
  }, { complete });
  assert.ok(ok, "成员候选应能生成");
  assert.equal((await f.t.customers.get(f.leadId))!.email, oldEmail, "不能覆盖旧主邮箱");

  // 2) 旧主邮箱在提供 membershipId 时不再放行（候选集之外）
  const oldRejected = await generateBatchFirstTouch({
    userId: f.user.id, companyId: f.companyId, customerId: f.leadId, membershipId: memberId,
    to: oldEmail || "buyer1@client060.test", cutpoint: "hotel linen", evidence: "x",
  }, { complete });
  assert.equal(oldRejected, null);

  // 3) 陌生地址拒绝
  const stranger = await generateBatchFirstTouch({
    userId: f.user.id, companyId: f.companyId, customerId: f.leadId, membershipId: memberId,
    to: "stranger@evil.test", cutpoint: "hotel linen", evidence: "x",
  }, { complete });
  assert.equal(stranger, null);

  // 4) 错 member（别的客户）拒绝
  const other = await generationFixture();
  await addBatchMembers(other.t, { userId: other.user.id, companyId: other.companyId, batchId: "bm2", members: [{ customerId: other.leadId, cutpoint: "x" }] });
  const otherMember = (await other.t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, other.leadId) }))[0]!.id;
  const wrong = await generateBatchFirstTouch({
    userId: f.user.id, companyId: f.companyId, customerId: f.leadId, membershipId: otherMember,
    to: "new.candidate@client060.test", cutpoint: "x", evidence: "y",
  }, { complete });
  assert.equal(wrong, null);

  // 5) 无 membershipId 仍走旧主/alt（兼容）
  const compat = await generateBatchFirstTouch({
    userId: f.user.id, companyId: f.companyId, customerId: f.leadId,
    to: oldEmail, cutpoint: "hotel linen", evidence: "x",
  }, { complete });
  assert.ok(compat, "旧契约必须可用");
});
