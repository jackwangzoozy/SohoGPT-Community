/** 自动起草两阶段（研究→草稿）真实 PG 回归。外部 fetch 全拦，Tavily/LLM 均 mock。 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, createTestBrand, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { insertCustomerEntry } from "../lib/customer-entry";
import { createResearchJob } from "../lib/customer-batch-research";
import { processUser } from "../lib/batch-research-queue";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";

const realFetch = globalThis.fetch;
before(async () => {
  await setupDb();
  globalThis.fetch = (async (i: unknown) => { throw new Error(`禁止外部请求：${String(i)}`); }) as never;
});
after(async () => { globalThis.fetch = realFetch; await teardownDb(); });

let n = 0;
async function seed(user: { id: string }, brand: string) {
  const t = tenant(user.id);
  n += 1;
  await t.companies.update(brand, {
    product: "slow feeder bowls and lick mats for pet specialty retail",
    advantage: "low MOQ from 30 pieces and ready sample kits for chain buyers",
    buyerPersonas: '["pet specialty retail buyer"]',
  } as never);
  const c = await insertCustomerEntry(t, {
    companyName: `Auto Co ${n}`, contactName: "", email: `buyer${n}@autoco.test`, website: "https://autoco.test",
    phone: "", country: "United States", notes: "runs 40 pet specialty stores and buys feeding accessories for seasonal resets",
  }, "import" as never, brand);
  await t.customers.update(c.id, { qualifiedBy: "user", qualified: true } as never);
  return c;
}

const searchOk = (state: { calls: number }) => async () => {
  state.calls += 1;
  return { summary: "Auto Co runs 40 pet specialty stores and buys feeding accessories", sources: ["https://autoco.test/about"] };
};
const completeOk = (state: { calls: number }) => (async (m: never[]) => {
  state.calls += 1;
  return JSON.stringify(mockEmailFromMessages(m as never));
}) as never;

test("draftOptIn=true：研究后自动起草，产出真实草稿且 scheduled 空", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 }, l = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items[0]!.status, "drafted", JSON.stringify(items[0]));
  assert.ok(items[0]!.emailId);
  const mail = (await t.emails.list()).find((m) => m.id === items[0]!.emailId);
  assert.equal(mail!.status, "draft");
  assert.equal(mail!.scheduledAt, null);
  assert.equal(mail!.companyId, brand);
  assert.equal(s.calls, 1, "只研究一次");
  assert.equal(l.calls, 1, "只起草一次");
});

test("重复 create 同模式：复用同 job，不再 search/LLM", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const first = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 }, l = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const again = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  assert.equal(again.reused, true);
  assert.equal(again.jobId, first.jobId);
});

test("research-only 模式不会被 autodraft 复用（selectionKey 含模式）", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const a = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: false });
  const b = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  assert.notEqual(a.jobId, b.jobId);
});

test("研究不足：不进起草，items 显示 insufficient 且零 LLM", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const l = { calls: 0 };
  await processUser(user.id, { search: (async () => null) as never, complete: completeOk(l) });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items[0]!.status, "insufficient");
  assert.equal(l.calls, 0);
  assert.equal((await t.emails.list()).length, 0);
});

test("生成失败：状态 failed、不产草稿，且结算备注必须带降级原因（不能只剩 code）", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: (async () => "null") as never });
  await processUser(user.id, { search: searchOk(s), complete: (async () => "null") as never });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items[0]!.status, "failed");
  assert.equal((await t.emails.list()).length, 0);

  // 备注只写 code（`draft_null:degraded`）会把「为什么降级」永久丢掉：2026-12-01 的真实 SSE E2E
  // 就只留下这一句，查不出是解析失败、质检不过还是字数超标。onDiagnostic 明明带了 detail，
  // 这里钉住它必须落到 note 里（见 lib/customer-batch-draft.ts 的 draftNullNote）。
  const notes = (await t.leadSources.list({}))
    .filter((x) => String(x.runId).startsWith("tavily-draft:"))
    .map((x) => String(x.evidence))
    .join("\n");
  assert.match(notes, /draft_null:degraded:.+/, "note 必须带 detail，不能只剩 code");
});

function deferredComplete() {
  const state = { calls: 0, release: null as null | (() => void) };
  const complete = (async (m: never[]) => {
    state.calls += 1;
    await new Promise<void>((r) => { state.release = r; });
    return JSON.stringify(mockEmailFromMessages(m as never));
  }) as never;
  return { state, complete };
}

/**
 * 等到模拟 LLM **真的被调用**再往下走。
 *
 * 原来这里固定 `setTimeout(150)`：单文件跑没问题，但全量并行（node:test 默认按 CPU 数并发）
 * 时 150 毫秒根本轮不到起草阶段，`release` 还是 null —— `release?.()` 变成空操作，
 * 紧接着的 `await p1` 就永远等下去；那条卡住的写入还占着同一个内存库，
 * 于是这个文件后面的用例成片被取消（2026-12-01 实测：默认并发下 9 条全挂，单跑 14/14 全过）。
 *
 * 现在改成轮询「调用已开始」这个事实，等不到就**明确失败**，绝不静默挂死。
 */
async function waitUntilCalled(state: { calls: number }, ms = 10_000) {
  const t0 = Date.now();
  while (state.calls === 0) {
    if (Date.now() - t0 > ms) throw new Error("模拟 LLM 始终没被调用：起草阶段没跑起来，用例无法继续");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("起草在途（LLM 挂起）：第二次 tick 不会把 job 标 done", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk({ calls: 0 }) });   // 研究阶段
  const d = deferredComplete();
  const p1 = processUser(user.id, { search: searchOk(s), complete: d.complete });
  await waitUntilCalled(d.state);
  const mid = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(mid[0]!.status, "drafting", "应停在 drafting");
  await processUser(user.id, { search: searchOk(s), complete: d.complete });
  const job = await t.batchResearchJobs.get(jobId);
  assert.equal(job!.status, "running", "有在途起草时不得 done");
  d.state.release?.();
  await p1;
  const after = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(after[0]!.status, "drafted");
});

test("起草中 stop：job 停在 stopping 直到真实结算，之后 stopped", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk({ calls: 0 }) });
  const d = deferredComplete();
  const p = processUser(user.id, { search: searchOk(s), complete: d.complete });
  await waitUntilCalled(d.state);
  const { stopResearchJob } = await import("../lib/batch-research-queue");
  await stopResearchJob(t, brand, jobId);
  const mid = await t.batchResearchJobs.get(jobId);
  assert.equal(mid!.status, "stopping", "在途起草未结算前不得 stopped");
  d.state.release?.();
  await p;
  await processUser(user.id, { search: searchOk(s), complete: d.complete });
  const end = await t.batchResearchJobs.get(jobId);
  assert.equal(end!.status, "stopped");
});

test("两阶段之间 stop：researched 被取消，零 LLM", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 }, l = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const { stopResearchJob } = await import("../lib/batch-research-queue");
  await stopResearchJob(t, brand, jobId);
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items[0]!.status, "cancelled");
  assert.equal(l.calls, 0, "stop 后不得起起草");
  assert.equal((await t.emails.list()).length, 0);
});

test("陈旧 drafting 且有 emailId：恢复为 drafted，不重复 LLM", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 }, l = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  // 模拟中断：drafting + 已有 emailId + 很久以前更新
  const mail = await batchDraftForTest(user.id, c.id, brand);
  await t.batchResearchItems.update(items[0]!.id, {
    status: "drafting", emailId: mail, updatedAt: new Date(Date.now() - 11 * 60_000),
  } as never);
  const before = l.calls;
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const after = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(after[0]!.status, "drafted", "应按已保存草稿恢复");
  assert.equal(after[0]!.emailId, mail);
  assert.equal(l.calls, before, "不得重复调用 LLM");
});

async function batchDraftForTest(userId: string, customerId: string, companyId: string) {
  const { batchDraftCustomer } = await import("../lib/customer-batch-draft");
  const r = await batchDraftCustomer(userId, customerId, companyId, (async (m: never[]) => JSON.stringify(mockEmailFromMessages(m as never))) as never);
  return r.id!;
}

test("两个 worker 并发：只起草一次、只一封草稿", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 }, l = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  await Promise.all([
    processUser(user.id, { search: searchOk(s), complete: completeOk(l) }),
    processUser(user.id, { search: searchOk(s), complete: completeOk(l) }),
  ]);
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal((await t.emails.list()).length, 1);
  assert.equal(items[0]!.status, "drafted");
  assert.equal(l.calls, 1, `只允许起草一次，实际 ${l.calls}`);
});

test("崩溃窗口：member 已有草稿但 item.emailId 为空 → 恢复真实 emailId，零重复 LLM", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 }, l = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });   // 研究
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  const { batchDraftCustomer } = await import("../lib/customer-batch-draft");
  const made = await batchDraftCustomer(user.id, c.id, brand, completeOk({ calls: 0 }));  // 真实草稿，写 member.emailId
  assert.equal(made.status, "drafted");
  // 模拟：草稿已存，但 queue 还没来得及写 item.emailId 就崩了
  await t.batchResearchItems.update(items[0]!.id, {
    status: "drafting", emailId: null, updatedAt: new Date(Date.now() - 11 * 60_000),
  } as never);
  const before = l.calls;
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const after = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(after[0]!.status, "drafted", "必须按 member 真实草稿恢复");
  assert.equal(after[0]!.emailId, made.id);
  assert.equal(l.calls, before, "不得重复调用 LLM");
});

test("陈旧 drafting 且确实没有草稿 → unknown，attempts 保留不自动重扣", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const s = { calls: 0 };
  await processUser(user.id, { search: searchOk(s), complete: completeOk({ calls: 0 }) });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  await t.batchResearchItems.update(items[0]!.id, {
    status: "drafting", emailId: null, attempts: 2, updatedAt: new Date(Date.now() - 11 * 60_000),
  } as never);
  await processUser(user.id, { search: searchOk(s), complete: completeOk({ calls: 0 }) });
  const after = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(after[0]!.status, "unknown");
  assert.equal(after[0]!.attempts, 2, "attempts 必须保留，不能自动重扣");
  assert.equal((await t.emails.list()).length, 0);
});

test("晚到旧 worker：updatedAt 过期的 fence 更新不生效", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  const stale = items[0]!;
  await t.batchResearchItems.update(stale.id, { status: "drafted", revision: stale.revision + 1, updatedAt: new Date() } as never);
  // 新状态已把 revision 推进；旧 worker 手里的 revision 必须失效
  const applied = await t.batchResearchItems.updateWhere(
    and(eq(schema.batchResearchItems.id, stale.id), eq(schema.batchResearchItems.status, "drafted"), eq(schema.batchResearchItems.revision, stale.revision))!,
    { status: "unknown", revision: stale.revision + 2 } as never,
  );
  assert.ok(!applied, `过期 fence 不得生效，实际返回 ${applied}`);
  const now = await t.batchResearchItems.get(stale.id);
  assert.equal(now!.status, "drafted");
  assert.equal(now!.status, "drafted");
});

test("旧 research-only done job 不会阻止 autodraft 新建并起草", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const c = await seed(user, brand);
  const t = tenant(user.id);
  const s = { calls: 0 }, l = { calls: 0 };
  const a = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: false });
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const aJob = await t.batchResearchJobs.get(a.jobId);
  assert.equal(aJob!.status, "done");
  assert.equal((await t.emails.list()).length, 0, "research-only 不产草稿");
  const b = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [c.id], draftOptIn: true });
  assert.notEqual(b.jobId, a.jobId);
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  await processUser(user.id, { search: searchOk(s), complete: completeOk(l) });
  const itemsB = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, b.jobId) });
  assert.equal(itemsB[0]!.status, "drafted");
  assert.equal((await t.emails.list()).length, 1);
});
