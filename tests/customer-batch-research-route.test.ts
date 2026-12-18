/**
 * 0125 手动批量背调路由回归（真实 route handler + 隔离 PG）。
 * 不启动 Next 服务；worker 的外部调用在测试内拦截，绝不请求真实 Tavily。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { asSystem, tenant } from "../lib/tenancy";
import { call, createTestBrand, createUser, schema, setupDb, teardownDb } from "./helpers";
import { insertCustomerEntry } from "../lib/customer-entry";
import { addBatchMembers } from "../lib/tavily-batch";
import { POST, GET } from "../app/api/customers/research-batch/route";

const originalFetch = globalThis.fetch;
before(async () => {
  await setupDb();
  globalThis.fetch = (async (url: string | URL) => {
    throw new Error("测试禁止外部请求：" + String(url));
  }) as typeof fetch;
});
after(async () => { globalThis.fetch = originalFetch; await teardownDb(); });

type Session = { cookie: string };
const post = (user: Session, body: unknown) => call(POST as never, "POST", "/api/customers/research-batch", { cookie: user.cookie, body });
const get = (user: Session, query: Record<string, string>) => call(GET as never, "GET", "/api/customers/research-batch", { cookie: user.cookie, query });

async function seedCustomer(userId: string, companyId: string, name: string) {
  const t = tenant(userId);
  const c = await insertCustomerEntry(t, {
    companyName: name, contactName: "", email: name.replace(/\W+/g, "").toLowerCase() + "@fixture.test",
    website: "", phone: "", country: "US", notes: "切入点：" + name,
  }, "import", companyId);
  return c.id;
}

test("匿名 401", async () => {
  const r = await call(POST as never, "POST", "/api/customers/research-batch", { body: { action: "preview", companyId: "x" } });
  assert.equal(r.status, 401);
});

test("preview：只回所选 2 家，零 jobs/emails/ledger/评分变化", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const a = await seedCustomer(user.id, companyId, "Fixture Alpha");
  const b = await seedCustomer(user.id, companyId, "Fixture Beta");
  const c = await seedCustomer(user.id, companyId, "Fixture Gamma");
  const before = {
    jobs: (await t.batchResearchJobs.list({})).length,
    emails: (await t.emails.list({})).length,
    scores: (await t.customers.list({})).map((x) => x.fitScore),
    members: (await t.batchMemberships.list({})).length,
    assessments: (await t.leadAssessments.list({})).length,
    campaignJobs: (await t.campaignJobs.list({})).length,
  };
  const ledgerBefore = (await asSystem((tx) => tx.select().from(schema.apiUsageLedger))).length;

  const r = await post(user, { action: "preview", companyId, customerIds: [a, b] });
  assert.equal(r.status, 200);
  const p = r.json.preview as { selected: number; items: { customerId: string }[] };
  assert.equal(p.selected, 2);
  assert.deepEqual(p.items.map((i) => i.customerId).sort(), [a, b].sort());
  assert.equal(p.items.some((i) => i.customerId === c), false);

  assert.equal((await t.batchResearchJobs.list({})).length, before.jobs);
  assert.equal((await t.emails.list({})).length, before.emails);
  assert.deepEqual((await t.customers.list({})).map((x) => x.fitScore), before.scores);
  assert.equal((await asSystem((tx) => tx.select().from(schema.apiUsageLedger))).length, ledgerBefore);
  assert.equal((await t.batchMemberships.list({})).length, before.members, "preview 不得建成员");
  assert.equal((await t.leadAssessments.list({})).length, before.assessments, "preview 不得评分");
  assert.equal((await t.campaignJobs.list({})).length, before.campaignJobs, "preview 不得建任务");
});

test("preview 参数校验：51 家/缺品牌/未知 action 400", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  assert.equal((await post(user, { action: "preview", companyId, customerIds: Array.from({ length: 51 }, (_, i) => "c" + i) })).status, 400);
  assert.equal((await post(user, { action: "preview", customerIds: ["a"] })).status, 400);
  assert.equal((await post(user, { action: "nope", companyId })).status, 400);
  assert.equal((await post(user, { action: "create", companyId: await createTestBrand(user), customerIds: [] })).status, 400);
});

/**
 * 2026-12-01 用户明确答复覆盖：「背调完成后自动生成草稿」。
 * 之前 draftOptIn=true 直接 409 是「用户还没回答」的临时挡板，现在取消 ——
 * 同一次选择会出现两条不同任务（研究模式 / 自动起草模式），选择键必须含模式，
 * 否则起草模式会复用那条已完成的研究任务，静默跳过写信。
 */
test("create：draftOptIn=true 与只研究是两个任务；同选择并发去重同 jobId；全部缓存复用", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const a = await seedCustomer(user.id, companyId, "Fixture Cached A");
  const b = await seedCustomer(user.id, companyId, "Fixture Cached B");
  await addBatchMembers(t, { userId: user.id, companyId, batchId: "manual-research", members: [
    { customerId: a, cutpoint: "切入 A", sourceFile: "manual-research" },
    { customerId: b, cutpoint: "切入 B", sourceFile: "manual-research" },
  ] });
  const members = await t.batchMemberships.list({ where: eq(schema.batchMemberships.companyId, companyId) });
  for (const m of members) {
    await t.batchMemberships.update(m.id, { stage: "researched", evidence: JSON.stringify({ summary: "Fixture 事实", sources: ["https://fixture.test/a"] }) } as never);
  }

  // ① 只研究模式：全部命中缓存 → done、reused=2
  const research = await post(user, { action: "create", companyId, customerIds: [a, b] });
  assert.equal(research.status, 200);
  const researchJob = research.json.job as { id: string; status: string; draftOptIn: boolean; summary: { reused: number } };
  assert.equal(researchJob.status, "done");
  assert.equal(researchJob.draftOptIn, false);
  assert.equal(researchJob.summary.reused, 2);

  // ② 自动起草模式：不允许复用那条 done 的研究任务，必须新建并进入起草阶段
  const auto = await post(user, { action: "create", companyId, customerIds: [a, b], draftOptIn: true });
  assert.equal(auto.status, 200, "背调后自动起草是既定口径，不再 409");
  const autoJob = auto.json.job as { id: string; draftOptIn: boolean; summary: { researched: number } };
  assert.notEqual(autoJob.id, researchJob.id, "模式不同 = 不同任务，不能复用旧任务跳过写信");
  assert.equal(autoJob.draftOptIn, true);
  const autoItems = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, autoJob.id) });
  assert.equal(autoItems.length, 2);
  assert.equal(autoItems.every((i) => i.status !== "reused" && i.status !== "succeeded"), true, "缓存的研究结果要进入起草阶段，不能标成「复用即完成」");

  // ③ 同一模式 + 同一选择并发 → 同一个 jobId
  const [r1, r2] = await Promise.all([
    post(user, { action: "create", companyId, customerIds: [a, b] }),
    post(user, { action: "create", companyId, customerIds: [b, a] }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const j1 = r1.json.job as { id: string }; const j2 = r2.json.job as { id: string };
  assert.equal(j1.id, j2.id);
  assert.equal(j1.id, researchJob.id, "同模式同选择复用已结束任务，不重复建");
  const job = r1.json.job as { status: string; summary: { reused: number }; items: { cutpoint?: string; summary?: string; evidenceSources?: string[] }[] };
  assert.equal(job.status, "done");
  assert.equal(job.summary.reused, 2);
  assert.ok(job.items.every((i) => i.cutpoint && i.summary && (i.evidenceSources ?? []).length > 0), "DTO 应带切入点/摘要/来源");
});

test("GET：companyId-only 恢复；跨品牌 job 404；其它租户拒绝", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const other = await createTestBrand(user);
  const a = await seedCustomer(user.id, companyId, "Fixture Restore");
  const created = await post(user, { action: "create", companyId, customerIds: [a] });
  const jobId = (created.json.job as { id: string }).id;
  const got = await get(user, { companyId });
  assert.equal(got.status, 200);
  assert.equal((got.json.job as { id: string }).id, jobId);
  assert.equal((await get(user, { companyId: other, jobId })).status, 404);
  const stranger = await createUser();
  assert.equal((await get(stranger, { companyId, jobId })).status, 404);
  assert.equal((await post(stranger, { action: "stop", companyId, jobId })).status, 404);
});

test("stop：只停本品牌任务，停止后无 pending", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const a = await seedCustomer(user.id, companyId, "Fixture Stopped");
  const created = await post(user, { action: "create", companyId, customerIds: [a] });
  const jobId = (created.json.job as { id: string }).id;
  const stopped = await post(user, { action: "stop", companyId, jobId });
  assert.equal(stopped.status, 200);
  const stopJob = stopped.json.job as { status: string };
  assert.ok(["stopped", "stopping"].includes(stopJob.status));
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  const job = await t.batchResearchJobs.get(jobId);
  assert.equal(items.some((i) => i.status === "pending"), false, "停止后不得留下 pending");
});

test("stop：有在途请求时先 stopping，释放上游后最终 stopped 且无 pending", async () => {
  const { createAccount } = await import("../lib/api-center/accounts");
  const { markProviderChanged } = await import("../lib/api-center/runtime");
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  await createAccount({ providerId: "tavily", name: "测试-route-stop", apiKey: "tvly-test-route", ownerScope: "tenant", tenantId: user.id, verifyNow: false, quotaTotal: 10, quotaUsed: 0, quotaUnit: "credit", unitCostUsd: 0.007, maxConcurrency: 2 } as never);
  await markProviderChanged();

  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let tavilyCalls = 0;
  globalThis.fetch = (async (url: string | URL) => {
    if (!String(url).includes("api.tavily.com")) throw new Error("测试禁止外部请求");
    tavilyCalls++;
    await gate;
    return new Response(JSON.stringify({ results: [{ title: "Fixture Stop Co", url: "https://fixture-stop.test/about", content: "Fixture Stop Co is based in the United States.", score: 0.9 }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const a = await seedCustomer(user.id, companyId, "Fixture Stop Co");
  const created = await post(user, { action: "create", companyId, customerIds: [a] });
  const jobId = (created.json.job as { id: string }).id;
  for (let i = 0; i < 50 && tavilyCalls === 0; i++) await new Promise((r) => setTimeout(r, 100));

  const stopped = await post(user, { action: "stop", companyId, jobId });
  assert.equal(stopped.status, 200);
  assert.ok(["stopping", "stopped"].includes((stopped.json.job as { status: string }).status));

  release();
  let final = "running";
  for (let i = 0; i < 80; i++) {
    const r = await get(user, { companyId, jobId });
    final = String((r.json.job as { status: string }).status);
    if (final !== "running" && final !== "stopping") break;
    await new Promise((x) => setTimeout(x, 100));
  }
  assert.equal(final, "stopped", "释放上游后必须收敛到 stopped");
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items.some((i) => i.status === "pending"), false);
  assert.ok(tavilyCalls <= 2, "不得无限重试：" + tavilyCalls);
});
