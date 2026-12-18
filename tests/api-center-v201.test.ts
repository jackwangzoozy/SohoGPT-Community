/**
 * V2.0.1｜外部 API 调用的执行缺陷修复（对应 docs/audits/2026-11-20-external-api-call-audit.md）。
 *
 * 这份测试守的是「不再烧钱」的几条硬约束，每条都能在升级前的代码上跑失败：
 *   1. 并发闸门：Hunter/Exa/Tavily 以前完全没有上限（审计结论 #6）
 *   2. 日额度跨 tick 累计：以前「每轮 5 次」实际是「每 10 秒 5 次」（审计结论 #1）
 *   3. 失败也落标记：以前未命中什么都不写，下一 tick 重放整条付费链（审计结论 #3）
 *   4. 降级真的改变路由：以前 `emailDegradeReason` 只用于界面（审计结论 #5）
 *   5. 参数错误不兜底：以前 400 也会切到付费兜底（审计结论 #4）
 *
 * 全程不打真实接口：fetch 全部替换成本地假响应。
 * 模块用动态 import 引入：本仓库的测试是 CJS 输出，不支持顶层 await。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";

process.env.HUNTER_API_KEY = "test-hunter-key";
process.env.TAVILY_API_KEY = "test-tavily-key";
process.env.EXA_API_KEY = "test-exa-key";
process.env.SOHOGPT_HUNTER_DAILY_CREDITS = "5";
process.env.SOHOGPT_HUNTER_CAMPAIGN_DAILY_CREDITS = "3";

before(async () => {
  await setupDb();
});
after(async () => {
  await teardownDb();
});

/* ───────────────────────── 1. 并发闸门 ───────────────────────── */

test("并发闸门：同时进来的请求不会超过上限，超出的排队而不是报错", async () => {
  const { withProviderSlot, gateState, resetGates } = await import("../lib/api-center/gate");
  resetGates();
  process.env.SOHOGPT_TAVILY_MAX_CONCURRENCY = "2";
  let live = 0;
  let peak = 0;
  const job = async () => {
    live += 1;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 15));
    live -= 1;
  };
  await Promise.all(Array.from({ length: 6 }, () => withProviderSlot("tavily", job)));
  assert.equal(peak, 2, "6 个并发任务里同时最多只能有 2 个在飞");
  assert.equal(live, 0);
  assert.deepEqual(gateState().tavily, { active: 0, waiting: 0 }, "跑完必须把名额全部归还");
});

test("并发闸门：调用抛异常也要归还名额，否则一次失败会把这一家永久锁死", async () => {
  const { withProviderSlot, gateState, resetGates } = await import("../lib/api-center/gate");
  resetGates();
  process.env.SOHOGPT_TAVILY_MAX_CONCURRENCY = "1";
  await assert.rejects(
    withProviderSlot("tavily", async () => {
      throw new Error("boom");
    }),
  );
  assert.deepEqual(gateState().tavily, { active: 0, waiting: 0 });
  assert.equal(await withProviderSlot("tavily", async () => "ok"), "ok");
});

/* ─────────────────── 2. （Hunter 日额度已随 Hunter 删除） ─────────────────── */

/* ─────────────────── 3. 活动流还原（Hunter 专属桶已删除） ─────────────────── */

test("活动流还原只按 stage 分桶：历史 Hunter 事件不再单独记账", async () => {
  const { triedLookups } = await import("../lib/autopilot/collect");
  const now = Date.now();
  // 1129：Hunter 补邮箱那一段下线后，`via:"hunter"` 的独立桶一并删除。
  // 老库里这类事件仍会被读到 —— 它们只能落进 stage 对应的桶，落不进的就丢掉，不能再造出第五个桶。
  const fresh = triedLookups(
    [{ type: "contact_lookup_started", payload: { stage: "hunter_contacts", via: "hunter", ok: false, leadIds: ["lead-a"] }, at: now - 60_000 }],
    now,
  );
  assert.deepEqual(Object.keys(fresh).sort(), ["aiEmail", "contacts", "social", "whatsapp"]);
  assert.equal(fresh.contacts.has("lead-a"), false, "没归到任何阶段的事件不能污染 contacts，否则联系页采集会被一起挡掉");
});

test("历史 Hunter 事件命中时只记进它声明的那个阶段", async () => {
  const { triedLookups } = await import("../lib/autopilot/collect");
  const now = Date.now();
  const tried = triedLookups([
    { type: "contact_lookup_started", payload: { stage: "contacts", via: "hunter", ok: true, leadIds: ["lead-b"] }, at: now },
  ]);
  assert.equal(tried.contacts.has("lead-b"), true);
});

/* ─────────────────── 4/5. 路由：降级生效、参数错误不兜底 ─────────────────── */

type Call = { url: string; body: string };

/** 把 fetch 换成按 URL 决定响应的假实现，并记录调用顺序 */
function stubFetch(handler: (url: string) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: String(init?.body ?? "") });
    const { status, body } = handler(url);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

test("补邮箱路由：只剩 Tavily，第一次尝试就是它", async () => {
  const { findEmails } = await import("../lib/search/index");
  const { tavilyBase } = await import("../lib/env");
  const stub = stubFetch((url) =>
    url.startsWith(tavilyBase()) ? { status: 200, body: { results: [] } } : { status: 200, body: { data: { emails: [], total: 3 } } },
  );
  try {
    // 1129：补邮箱只剩 Tavily，不再有「先问 Hunter」这一步
    const outcome = await findEmails({ domain: "example.com", company: "Example" });
    assert.equal(outcome.attempts[0]?.provider, "tavily", "第一次尝试必须已经是 Tavily");
    assert.ok(stub.calls.length > 0);
    assert.ok(stub.calls[0]!.url.startsWith(tavilyBase()), `第一个请求打到了 ${stub.calls[0]?.url}`);
  } finally {
    stub.restore();
  }
});

test("参数错误不兜底：Tavily 返回 400 时不换供应商、不白花第二份钱", async () => {
  const { findEmails } = await import("../lib/search/index");
  const { tavilyBase } = await import("../lib/env");
  const stub = stubFetch(() => ({ status: 400, body: { error: "invalid domain" } }));
  try {
    const outcome = await findEmails({ domain: "bad-domain", company: "Bad" });
    assert.ok(outcome.error?.includes("参数"), `错误文案要说清是参数问题：${outcome.error}`);
    assert.equal(outcome.provider, "");
    assert.ok(
      stub.calls.every((c) => c.url.startsWith(tavilyBase())),
      `只该打 Tavily，实际：${stub.calls.map((c) => c.url).join(" , ")}`,
    );
    // 1129：补邮箱只剩 Tavily 一家，only one attempt
    assert.equal(outcome.attempts.length, 1);
  } finally {
    stub.restore();
  }
});
