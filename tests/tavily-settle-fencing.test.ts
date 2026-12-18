/** settle 的 token fencing：旧 token 晚到不得改阶段/证据。 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, createTestBrand, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { insertCustomerEntry } from "../lib/customer-entry";
import { addBatchMembers, claimTavilyResearch, settleTavilyResearch } from "../lib/tavily-batch";

before(setupDb);
after(teardownDb);

test("旧 token 晚到：settle 返回 false，member 阶段/证据保持新结果", async () => {
  const user = await createUser();
  const brand = await createTestBrand(user);
  const t = tenant(user.id);
  const c = await insertCustomerEntry(t, { companyName: "Fence Co", contactName: "", email: "b@fence.test", website: "", phone: "", country: "US", notes: "" }, "import" as never, brand);
  await addBatchMembers(t, { userId: user.id, companyId: brand, batchId: "canton-2026-p1", members: [{ customerId: c.id, cutpoint: "x", platformId: "F1", sourceRow: "1", sourceFile: "f.xlsx", relevance: "", emailCandidates: ["b@fence.test"], riskFlags: [], sourceMeta: {} }] });
  const m = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.customerId, c.id) }))[0]!;

  const first = await claimTavilyResearch(t, { membershipId: m.id, phase: "research" });
  assert.ok(first.ok);
  const token1 = (first as { token: string }).token;

  const ok = await settleTavilyResearch(t, {
    membershipId: m.id, token: token1, phase: "research", outcome: "ok",
    evidence: JSON.stringify({ summary: "first", sources: ["https://fence.test/a"] }),
  });
  assert.equal(ok, true);

  // 同一 token 再来一次（模拟晚到的旧结果）
  const late = await settleTavilyResearch(t, {
    membershipId: m.id, token: token1, phase: "research", outcome: "insufficient", note: "late",
  });
  assert.equal(late, false, "旧 token 必须被拒");
  const after = (await t.batchMemberships.get(m.id))!;
  assert.equal(after.stage, "researched", "阶段不得被旧 token 改成 insufficient");
  assert.match(String(after.evidence), /first/);
});
