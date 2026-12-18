import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";
import { createAccount, updateAccount, deleteAccount, verifyAccount, getAccount } from "../lib/api-center/accounts";
import { accountCandidates, withProviderAccounts } from "../lib/api-center/scheduler";
import { updateProvider } from "../lib/api-center/providers";

before(setupDb);
after(teardownDb);
const created: string[] = [];
async function account(priority: number, quotaTotal: number | null = 10) {
  const value = await createAccount({ providerId: "tavily", name: `pool-${crypto.randomUUID()}`, apiKey: `test-${crypto.randomUUID()}`, priority, quotaTotal, quotaUnit: "credit", verifyNow: false });
  created.push(value.id);
  return value.id;
}
async function clear() { for (const id of created.splice(0)) await deleteAccount(id); }

test("0110 六个账号都应成为候选，不能只看到前五个", async () => {
  try { for (let n = 1; n <= 6; n++) await account(n); assert.equal((await accountCandidates("tavily")).length, 6); } finally { await clear(); }
});

test("0110 额度未知不等于无限额，剩余额度优先应先用已确认充足的账号", async () => {
  try {
    await account(1, null); const known = await account(2, 10);
    await updateProvider("tavily", { schedulingPolicy: "quota_first" });
    assert.equal((await accountCandidates("tavily"))[0]?.accountId, known);
  } finally { await updateProvider("tavily", { schedulingPolicy: "priority" }); await clear(); }
});

test("0110 账号额度仅剩一次时，并发请求最多放行一次", async () => {
  try {
    await account(1, 1);
    let calls = 0;
    const opts = { operation: "email-finder", units: 1, unit: "credit", paid: true };
    const results = await Promise.all(Array.from({ length: 3 }, () => withProviderAccounts("tavily", opts, async () => {
      calls++; await new Promise((resolve) => setTimeout(resolve, 20)); return ["found"];
    }, () => ({ ok: true }))));
    assert.equal(calls, 1);
    assert.equal(results.filter((r) => r.value !== null).length, 1);
  } finally { await clear(); }
});

import { claimAccount, settleAccountLease, runAccountRequest } from "../lib/api-center/request-pool";
import { ledgerSpend } from "../lib/api-center/quota";
import { pendingVerifyCount } from "../lib/api-center/auto-verify";
import { listAccounts } from "../lib/api-center/accounts";

test("0110 同一余额组的两把 Key 不能重复花同一份额度", async () => {
  try {
    const a = await account(1, 1), b = await account(2, 1);
    await updateAccount(a, { quotaGroup: "same-wallet", maxConcurrency: 1 });
    await updateAccount(b, { quotaGroup: "same-wallet", maxConcurrency: 1 });
    const request = { operation: "group-test", units: 1, unit: "credit", paid: true };
    const leases = await Promise.all([claimAccount("tavily", request), claimAccount("tavily", request)]);
    assert.equal(leases.filter(Boolean).length, 1);
    await settleAccountLease(leases.find(Boolean)!.id, { amount: 1 });
    assert.equal(await claimAccount("tavily", request), null);
  } finally { await clear(); }
});

test("0110 免费接口可使用额度耗尽账号，但成功不能把收费额度恢复", async () => {
  try {
    const id = await account(1);
    await updateAccount(id, { status: "quota_exhausted" });
    const result = await runAccountRequest("tavily", { operation: "email-count", units: 0, paid: false }, async () => "ok");
    assert.equal(result, "ok");
    assert.equal((await getAccount(id))?.status, "quota_exhausted");
    assert.equal(await claimAccount("tavily", { operation: "finder", units: 1, paid: true }), null);
  } finally { await clear(); }
});

test("0110 权限不足只封锁该操作，另一个接口仍可使用同一账号", async () => {
  try {
    const id = await account(1);
    await assert.rejects(runAccountRequest("tavily", { operation: "premium", paid: true }, async () => { throw Object.assign(new Error("scope"), { status: 403 }); }));
    assert.equal((await getAccount(id))?.status, "unverified");
    assert.equal(await claimAccount("tavily", { operation: "premium", paid: true }), null);
    const allowed = await claimAccount("tavily", { operation: "normal", paid: true });
    assert.ok(allowed); await settleAccountLease(allowed.id, { amount: 0 });
  } finally { await clear(); }
});

test("0110 下次业务调用直接跳过已确认耗尽账号", async () => {
  try {
    const a = await account(1), b = await account(2); const hits: string[] = [];
    const call = () => runAccountRequest("tavily", { operation: "quota-test", units: 1, unit: "credit" }, async (c) => {
      hits.push(c.accountId); if (c.accountId === a) throw Object.assign(new Error("quota"), { status: 402 }); return "ok";
    });
    await call(); await call();
    assert.deepEqual(hits, [a, b, b]);
  } finally { await clear(); }
});

test("0110 创建结果未知不换号重建，并保留预占", async () => {
  try {
    const a = await account(1); await account(2); let calls = 0;
    await assert.rejects(runAccountRequest("tavily", { operation: "paid-create", units: 1, unit: "credit" }, async () => {
      calls++; throw Object.assign(new Error("socket lost"), { code: "ECONNRESET" });
    }, { creation: true }));
    assert.equal(calls, 1);
    assert.equal((await ledgerSpend({ providerId: "tavily", accountId: a })).units, 1);
  } finally { await clear(); }
});

test("0110 成本优先用已知低价，轮换按请求预占顺序推进", async () => {
  try {
    const a = await account(1), b = await account(2);
    await updateAccount(a, { unitCostUsd: 0.2 }); await updateAccount(b, { unitCostUsd: 0.1 });
    await updateProvider("tavily", { schedulingPolicy: "cost_first" });
    assert.equal((await accountCandidates("tavily"))[0]?.accountId, b);
    await updateProvider("tavily", { schedulingPolicy: "rotate" });
    const first = await claimAccount("tavily", { operation: "rotate", paid: false }); assert.ok(first);
    const second = await claimAccount("tavily", { operation: "rotate", paid: false }); assert.ok(second);
    assert.notEqual(first.candidate.accountId, second.candidate.accountId);
    await settleAccountLease(first.id); await settleAccountLease(second.id);
  } finally { await updateProvider("tavily", { schedulingPolicy: "priority" }); await clear(); }
});

test("0110 正常账号与余额不足账号都应定期免费对账", async () => {
  try {
    const a = await account(1), b = await account(2);
    await updateAccount(a, { status: "active" }); await updateAccount(b, { status: "insufficient_balance" });
    assert.equal(pendingVerifyCount(await listAccounts()), 2);
  } finally { await clear(); }
});

test("0110 免费校验拿到零额度不能激活，充值后官方余额恢复才激活", async () => {
  const fetchBefore = globalThis.fetch;
  try {
    const id = await account(1); await updateAccount(id, { status: "quota_exhausted" });
    let limit = 0;
    // Tavily：GET /usage 免费，返回 { account: { plan_limit, plan_usage } }
    globalThis.fetch = async () => new Response(JSON.stringify({ account: { plan_limit: limit, plan_usage: 50 - limit, current_plan: "bootstrap" } }), { status: 200 });
    await verifyAccount(id); assert.equal((await getAccount(id))?.status, "quota_exhausted");
    limit = 50; await verifyAccount(id); assert.equal((await getAccount(id))?.status, "active");
  } finally { globalThis.fetch = fetchBefore; await clear(); }
});

test("0110 校验超时不把耗尽状态改成待验证，校验期间手动暂停不能被覆盖", async () => {
  const fetchBefore = globalThis.fetch;
  try {
    const id = await account(1); await updateAccount(id, { status: "quota_exhausted" });
    globalThis.fetch = async () => { throw new Error("network"); };
    await verifyAccount(id); assert.equal((await getAccount(id))?.status, "quota_exhausted");
    globalThis.fetch = async () => {
      await updateAccount(id, { status: "paused" });
      return new Response(JSON.stringify({ account: { plan_limit: 50, plan_usage: 0 } }), { status: 200 });
    };
    await verifyAccount(id); assert.equal((await getAccount(id))?.status, "paused");
  } finally { globalThis.fetch = fetchBefore; await clear(); }
});


test("0110 已知重置时间到达后只允许一个真实业务探测，成功后恢复新周期", async () => {
  try {
    const id = await account(1, 1);
    await updateAccount(id, { status: "quota_exhausted", quotaResetAt: new Date(Date.now() - 1000) });
    const request = { operation: "after-reset", units: 1, unit: "credit", paid: true };
    const leases = await Promise.all([claimAccount("tavily", request), claimAccount("tavily", request)]);
    assert.equal(leases.filter(Boolean).length, 1);
    const lease = leases.find(Boolean)!; await settleAccountLease(lease.id, { amount: 0 });
  } finally { await clear(); }
});


test("0110 共享组设置变更后，旧的未完成预占仍占并发；日美元预算原子生效", async () => {
  try {
    const id = await account(1, 100);
    await updateAccount(id, { maxConcurrency: 1, unitCostUsd: 0.1, dailyBudgetUsd: 0.15 });
    const a = await claimAccount("tavily", { operation: "budget", units: 1, unit: "credit" }); assert.ok(a);
    await updateAccount(id, { quotaGroup: "renamed-wallet" });
    assert.equal(await claimAccount("tavily", { operation: "budget", units: 1, unit: "credit" }), null);
    await settleAccountLease(a.id, { amount: 1 });
    assert.equal(await claimAccount("tavily", { operation: "budget", units: 1, unit: "credit" }), null);
    assert.equal((await ledgerSpend({ providerId: "tavily", accountId: id })).usd, 0.1);
  } finally { await clear(); }
});


test("0110 余额优先排序必须扣除本地已花和预占，不能只看上次官方余额", async () => {
  try {
    const a = await account(1, 10), b = await account(2, 5);
    const lease = await claimAccount("tavily", { operation: "used-nine", units: 9, unit: "credit" }); assert.equal(lease?.candidate.accountId, a);
    await settleAccountLease(lease!.id, { amount: 9 });
    await updateProvider("tavily", { schedulingPolicy: "quota_first" });
    assert.equal((await accountCandidates("tavily"))[0]?.accountId, b);
  } finally { await updateProvider("tavily", { schedulingPolicy: "priority" }); await clear(); }
});


test("0110 同一余额组的不同 Key 权限独立，不能因一把 Key 无权限封锁其它 Key", async () => {
  try {
    const a = await account(1, 10), b = await account(2, 10);
    await updateAccount(a, { quotaGroup: "scope-wallet" }); await updateAccount(b, { quotaGroup: "scope-wallet" });
    const hits: string[] = [];
    const result = await runAccountRequest("tavily", { operation: "scope-per-key", units: 1, unit: "credit" }, async (c) => {
      hits.push(c.accountId); if (c.accountId === a) throw Object.assign(new Error("permission"), { status: 403 }); return "ok";
    });
    assert.equal(result, "ok"); assert.deepEqual(hits, [a, b]);
  } finally { await clear(); }
});
