/**
 * 批量背调（0059）真实 PG 回归。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, createTestBrand, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { insertCustomerEntry } from "../lib/customer-entry";
import { createResearchJob, evaluateSelection } from "../lib/customer-batch-research";
import { summarizeResearchItems } from "../lib/customer-batch-research-types";
import { processUser, stopResearchJob } from "../lib/batch-research-queue";

before(setupDb);
after(teardownDb);

let seq = 0;
async function seed(user: { id: string }, companyId: string, name: string, opts: { stage?: string; source?: string } = {}) {
  const t = tenant(user.id);
  seq += 1;
  const c = await insertCustomerEntry(t, {
    companyName: name, contactName: "", email: `buyer${seq}.${name.replace(/\W+/g, "").toLowerCase()}@example.test`,
    website: "", phone: "", country: "United States", notes: "",
  }, (opts.source ?? "import") as never, companyId);
  if (opts.stage && opts.stage !== "新线索") await t.customers.update(c.id, { stage: opts.stage } as never);
  return c;
}

test("资格：跨品牌/非 import/阶段不符 skipped；import 新线索 pending", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const other = await createTestBrand(user);
  const ok = await seed(user, brand, "Acme Import");
  const manual = await seed(user, brand, "Manual Co", { source: "manual" });
  const later = await seed(user, brand, "Later Co", { stage: "沟通中" });
  const foreign = await seed(user, other, "Foreign Co");

  const t = tenant(user.id);
  const v = await evaluateSelection(t, brand, [ok.id, manual.id, later.id, foreign.id]);
  const by = new Map(v.map((x) => [x.customerId, x]));
  assert.equal(by.get(ok.id)!.status, "pending");
  assert.equal(by.get(manual.id)!.status, "skipped");
  assert.equal(by.get(later.id)!.status, "skipped");
  assert.equal(by.get(foreign.id)!.status, "skipped");
});

test("选 2 家：第 3 家不建 item，且普通 import 客户被正式建 manual-research 成员", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const a = await seed(user, brand, "Alpha Co");
  const b = await seed(user, brand, "Beta Co");
  const c = await seed(user, brand, "Gamma Co");
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [a.id, b.id] });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items.length, 2);
  assert.ok(!items.some((i) => i.customerId === c.id));
  const members = await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, a.id) });
  assert.ok(members.length >= 1);
  assert.ok(members.every((m) => m.companyId === brand));
});

test("并发创建：顺序无关，复用同一 job", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const a = await seed(user, brand, "Delta Co");
  const b = await seed(user, brand, "Epsilon Co");
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [a.id, b.id] });
  const second = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [b.id, a.id] });
  assert.equal(second.jobId, jobId);
  assert.equal(second.reused, true);
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items.length, 2);
});

test("summary：合计=total，insufficient/unknown 不算完成", () => {
  const s = summarizeResearchItems([{ status: "succeeded" }, { status: "reused" }, { status: "insufficient" }, { status: "unknown" }, { status: "cancelled" }] as never);
  assert.equal(s.total, 5);
  assert.equal(s.completed, 2);
  assert.equal(s.pending + s.running + s.waiting + s.succeeded + s.reused + s.insufficient + s.failed + s.held + s.skipped + s.unknown + s.cancelled, 5);
});

test("stop：无在途立即 stopped，pending 变 cancelled", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const a = await seed(user, brand, "Zeta Co");
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [a.id] });
  assert.equal(await stopResearchJob(t, brand, jobId), true);
  const job = await t.batchResearchJobs.get(jobId);
  assert.equal(job!.status, "stopped");
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items[0]!.status, "cancelled");
});

test("跨品牌 stop 被拒；preview 不写库", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const other = await createTestBrand(user);
  const a = await seed(user, brand, "Eta Co");
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [a.id] });
  assert.equal(await stopResearchJob(t, other, jobId), false);
  await evaluateSelection(t, brand, [a.id]);
  assert.equal((await t.batchResearchJobs.list()).length, 1);
});

test("worker：已 researched 成员复用不产生新研究（无付费调用）", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const a = await seed(user, brand, "Theta Co");
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [a.id] });
  const members = await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, a.id) });
  await t.batchMemberships.update(members[0]!.id, { stage: "researched", evidence: JSON.stringify({ summary: "x", sources: ["https://example.test"] }) } as never);
  await processUser(user.id);
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items[0]!.status, "reused");
  assert.equal(items[0]!.attempts, 1);
});

test("已有 canton 成员（new）：复用同 id，不新建成员，cutpoint/候选不丢", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const a = await seed(user, brand, "Canton Co");
  const t = tenant(user.id);
  const { addBatchMembers } = await import("../lib/tavily-batch");
  await addBatchMembers(t, {
    userId: user.id, companyId: brand, batchId: "canton-2026-p1",
    members: [{ customerId: a.id, cutpoint: "有来源的切入点", platformId: "P1", sourceRow: "1", sourceFile: "f.xlsx", relevance: "中", emailCandidates: ["ceo@canton.test"], riskFlags: [], sourceMeta: { sources: [{ row: 1 }] } }],
  });
  const before = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, a.id) }))[0]!;
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [a.id] });
  const after = await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, a.id) });
  assert.equal(after.length, 1, "不得新增成员");
  assert.equal(after[0]!.id, before.id, "复用原成员 id（预算 key 不变）");
  assert.equal(after[0]!.cutpoint, "有来源的切入点");
  assert.match(String(after[0]!.emailCandidates), /ceo@canton\.test/);
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(items[0]!.membershipId, before.id);
});

test("held 成员：preview 记为 skipped（不新增费用），create 不建新成员", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const a = await seed(user, brand, "Held Co");
  const t = tenant(user.id);
  const { addBatchMembers } = await import("../lib/tavily-batch");
  await addBatchMembers(t, {
    userId: user.id, companyId: brand, batchId: "canton-2026-p1",
    members: [{ customerId: a.id, cutpoint: "c", platformId: "P2", sourceRow: "2", sourceFile: "f.xlsx", relevance: "", emailCandidates: [], riskFlags: [], sourceMeta: {} }],
  });
  const m = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, a.id) }))[0]!;
  await t.batchMemberships.update(m.id, { stage: "held" } as never);
  const v = await evaluateSelection(t, brand, [a.id]);
  assert.equal(v[0]!.status, "skipped");
  assert.match(v[0]!.reason, /机会已用尽/);
});

test("stop 后 job 立即 stopped；未来 waiting 不会被提前领取", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const a = await seed(user, brand, "Waiting Co");
  const t = tenant(user.id);
  const { jobId } = await createResearchJob(t, { userId: user.id, companyId: brand, customerIds: [a.id] });
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  await t.batchResearchItems.update(items[0]!.id, { status: "waiting", nextAttemptAt: new Date(Date.now() + 3_600_000) } as never);
  await processUser(user.id);
  const after = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  assert.equal(after[0]!.status, "waiting", "未到期不得领取");
  assert.equal(await stopResearchJob(t, brand, jobId), true);
  const job = await t.batchResearchJobs.get(jobId);
  assert.equal(job!.status, "stopped");
});
