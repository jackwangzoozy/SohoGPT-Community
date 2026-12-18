/**
 * 缓存起草支路（Tavily-only 成员）真实回归。r57
 *
 * 真实调用 batchDraftCustomer + 正式 generateBatchFirstTouch/saveTavilyDraft，
 * 只把 complete（LLM）换成 mock；所有外部 fetch 一律拒绝，防止真实 provider 调用。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, createTestBrand, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { insertCustomerEntry } from "../lib/customer-entry";
import { addBatchMembers } from "../lib/tavily-batch";
import { batchDraftCustomer } from "../lib/customer-batch-draft";
import { createResearchJob } from "../lib/customer-batch-research";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";

const realFetch = globalThis.fetch;
before(async () => {
  await setupDb();
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (/^(http:\/\/)?(127\.0\.0\.1|localhost)/.test(url)) return realFetch(input as never);
    throw new Error(`测试禁止外部请求：${url}`);
  }) as never;
});
after(async () => {
  globalThis.fetch = realFetch;
  await teardownDb();
});

let seq = 0;
async function seedResearched(user: { id: string }, companyId: string, opts: { candidates?: string[]; emptyCandidates?: boolean } = {}) {
  const t = tenant(user.id);
  seq += 1;
  // 正式保存品牌已核实的产品与优势（空 Test Brand 会让 mock 生成 [我方产品] 占位，被硬闸门正确拦下）
  await t.companies.update(companyId, {
    product: "slow feeder bowls and lick mats for pet specialty retail",
    advantage: "low MOQ from 30 pieces and ready sample kits for chain buyers",
    buyerPersonas: '["pet specialty retail buyer"]',
  } as never);
  const c = await insertCustomerEntry(t, {
    companyName: `Cached Co ${seq}`, contactName: "", email: `buyer${seq}@cached.test`,
    website: "https://cachedco.test", phone: "", country: "United States",
    notes: "runs 40 pet specialty stores and buys feeding accessories for seasonal resets",
  }, "import" as never, companyId);
  await t.customers.update(c.id, { qualifiedBy: "user", qualified: true } as never);
  await addBatchMembers(t, {
    userId: user.id, companyId, batchId: "canton-2026-p1",
    members: [{
      customerId: c.id, cutpoint: "forty pet specialty stores buying feeding accessories for seasonal resets", platformId: `P${seq}`, sourceRow: String(seq),
      sourceFile: "f.xlsx", relevance: "中",
      emailCandidates: opts.emptyCandidates ? [] : (opts.candidates ?? ["buyer@cached.test"]),
      riskFlags: [], sourceMeta: { sources: [{ row: seq }] },
    }],
  });
  const m = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, c.id) }))[0]!;
  await t.batchMemberships.update(m.id, {
    stage: "researched",
    evidence: JSON.stringify({ summary: "Cached Co runs 40 pet specialty stores and buys feeding accessories for seasonal resets", sources: [{ channel: "web", sourceUrl: "https://cachedco.test/about", excerpt: "forty pet stores, feeding accessories buyer" }], fetchedAt: Date.now() }),
  } as never);
  let m2 = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, c.id) }))[0]!;
  if (opts.emptyCandidates) {
    await t.batchMemberships.update(m2.id, { emailCandidates: "[]" } as never);
    m2 = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, c.id) }))[0]!;
  }
  return { customer: c, member: m2 };
}

function countingComplete() {
  const state = { calls: 0 };
  const complete = (async (messages: never[]) => {
    state.calls += 1;
    return JSON.stringify(mockEmailFromMessages(messages as never));
  }) as never;
  return { state, complete };
}

test("成功缓存 + cutpoint + 原候选：显式起草产出真实草稿（scheduled 空、同品牌、元数据完整）", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const { customer } = await seedResearched(user, companyId);
  const { state, complete } = countingComplete();

  const r = await batchDraftCustomer(user.id, customer.id, companyId, complete);
  assert.equal(r.status, "drafted", JSON.stringify(r));
  assert.ok(r.id, "必须返回真实 emailId");
  const mail = (await tenant(user.id).emails.list()).find((m) => m.id === r.id);
  assert.ok(mail, "草稿必须落库");
  assert.equal(mail!.status, "draft");
  assert.equal(mail!.scheduledAt ?? null, null);
  assert.equal(mail!.companyId, companyId);
  assert.ok(String(mail!.text ?? "").length > 20);
  assert.equal(state.calls, 1, "只调用一次 LLM");
});

test("重复调用：只有一封草稿，第二次不再调用 LLM", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const { customer } = await seedResearched(user, companyId);
  const { state, complete } = countingComplete();
  await batchDraftCustomer(user.id, customer.id, companyId, complete);
  const before = state.calls;
  const r2 = await batchDraftCustomer(user.id, customer.id, companyId, complete);
  assert.equal(r2.status, "drafted");
  assert.equal((await tenant(user.id).emails.list()).length, 1, "同一客户只留一封");
  assert.equal(state.calls, before, "重复调用不得新增 LLM 调用");
});

test("insufficient / held：不调用 LLM", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const { customer, member } = await seedResearched(user, companyId);
  const { state, complete } = countingComplete();
  const t = tenant(user.id);
  for (const stage of ["insufficient", "held"]) {
    await t.batchMemberships.update(member.id, { stage } as never);
    const r = await batchDraftCustomer(user.id, customer.id, companyId, complete);
    assert.equal(r.status, "skipped", `${stage} 应跳过`);
  }
  assert.equal(state.calls, 0);
  assert.equal((await t.emails.list()).length, 0);
});

test("生成返回 null / 非法 JSON：各自独立客户 tested，failed 不产草稿", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const a = await seedResearched(user, companyId);
  const b = await seedResearched(user, companyId);
  const t = tenant(user.id);
  const r1 = await batchDraftCustomer(user.id, a.customer.id, companyId, (async () => "null") as never);
  assert.equal(r1.status, "failed", JSON.stringify(r1));
  const r2 = await batchDraftCustomer(user.id, b.customer.id, companyId, (async () => "not-json") as never);
  assert.equal(r2.status, "failed");
  assert.equal((await t.emails.list()).length, 0);
});

test("canton 空候选：不得回落客户原邮箱，跳过且不调用 LLM", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const { customer } = await seedResearched(user, companyId, { emptyCandidates: true });
  const { state, complete } = countingComplete();
  const r = await batchDraftCustomer(user.id, customer.id, companyId, complete);
  assert.equal(r.status, "skipped", JSON.stringify(r));
  assert.equal(state.calls, 0);
  assert.equal((await tenant(user.id).emails.list()).length, 0);
});

test("普通 manual-research 成员：create 时持久化有效导入候选，可直接起草", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  await t.companies.update(companyId, {
    product: "slow feeder bowls and lick mats for pet specialty retail",
    advantage: "low MOQ from 30 pieces and ready sample kits for chain buyers",
    buyerPersonas: '["pet specialty retail buyer"]',
  } as never);
  const c = await insertCustomerEntry(t, {
    companyName: "Manual Flow Co", contactName: "", email: "buyer@manualflow.test",
    website: "https://manualflow.test", phone: "", country: "United States",
    notes: "runs 40 pet specialty stores and buys feeding accessories for seasonal resets",
  }, "import" as never, companyId);
  await t.customers.update(c.id, { qualifiedBy: "user", qualified: true } as never);
  await createResearchJob(t, { userId: user.id, companyId, customerIds: [c.id] });
  const m = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, c.id) }))[0]!;
  assert.ok(m, "必须建成员");
  assert.match(String(m.emailCandidates), /buyer@manualflow\.test/, "候选必须持久化，不能只做内存 fallback");
  await t.batchMemberships.update(m.id, {
    stage: "researched",
    evidence: JSON.stringify({ summary: "Manual Flow Co runs 40 pet specialty stores and buys feeding accessories for seasonal resets", sources: [{ channel: "web", sourceUrl: "https://manualflow.test/about", excerpt: "forty pet stores, feeding accessories buyer" }] }),
  } as never);
  const { complete, state } = countingComplete();
  const r = await batchDraftCustomer(user.id, c.id, companyId, complete);
  assert.equal(r.status, "drafted", JSON.stringify(r));
  assert.equal(state.calls, 1);
});

test("人工拒绝 user_reject：零 LLM，不生成草稿", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const { customer } = await seedResearched(user, companyId);
  const t = tenant(user.id);
  await t.customers.update(customer.id, { qualifiedBy: "user_reject" } as never);
  const { state, complete } = countingComplete();
  const r = await batchDraftCustomer(user.id, customer.id, companyId, complete);
  assert.equal(r.status, "skipped", JSON.stringify(r));
  assert.equal(state.calls, 0, "人工拒绝不得调用模型");
  assert.equal((await t.emails.list()).length, 0);
});

test("已有 emailId 但草稿被删除/投递异常：不算 drafted，也不动原件", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const { customer, member } = await seedResearched(user, companyId);
  const { complete } = countingComplete();
  const t = tenant(user.id);
  const first = await batchDraftCustomer(user.id, customer.id, companyId, complete);
  assert.equal(first.status, "drafted");
  const mailId = first.id!;

  await t.emails.update(mailId, { deletedAt: new Date() } as never);
  const deleted = await batchDraftCustomer(user.id, customer.id, companyId, complete);
  assert.notEqual(deleted.status, "drafted", "已删除的草稿不能算已有草稿");
  const still = await t.emails.get(mailId);
  assert.ok(still?.deletedAt, "原件不得被改动");

  await t.emails.update(mailId, { deletedAt: null, deliveryIssue: "failed" } as never);
  const problem = await batchDraftCustomer(user.id, customer.id, companyId, complete);
  assert.notEqual(problem.status, "drafted", "投递异常的草稿不能算已有草稿");
  const after = await t.emails.get(mailId);
  assert.equal(after!.deliveryIssue, "failed", "原件状态不得被覆盖");
  void member;
});

test("真实并发两次：只一封草稿、只调一次 LLM", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const { customer } = await seedResearched(user, companyId);
  const { state, complete } = countingComplete();
  const [r1, r2] = await Promise.all([
    batchDraftCustomer(user.id, customer.id, companyId, complete),
    batchDraftCustomer(user.id, customer.id, companyId, complete),
  ]);
  assert.equal((await tenant(user.id).emails.list()).length, 1, "并发只允许一封");
  assert.ok([r1.status, r2.status].includes("drafted"));
  assert.ok(state.calls <= 1, `LLM 调用应至多 1 次，实际 ${state.calls}`);
});
