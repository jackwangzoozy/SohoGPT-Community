/**
 * 两件 2026-11-21 业主提的事，各守一条：
 *   1. 托管「动态」最新的在最上面（事件按 seq 递增追加，渲染必须倒序）；
 *   2. API 中心的「待验证 / 额度周期已过」账户由系统自己验，不再等人点按钮 ——
 *      但只许打免费接口，且同一账户冷却期内不许重复打。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { newestFirst } from "../lib/autopilot/feed";
import { setupDb, teardownDb } from "./helpers";

process.env.SESSION_SECRET ||= "test-secret-test-secret-test-secret-123456";

type Call = { url: string };
const realFetch = globalThis.fetch;

/** 按 URL 片段路由的假 fetch；没命中的一律 404（顺带暴露「打到了没预期的接口」） */
function stubFetch(routes: { match: string; status: number; body?: unknown }[]) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push({ url });
    const hit = routes.find((r) => url.includes(r.match));
    const status = hit?.status ?? 404;
    return new Response(JSON.stringify(hit?.body ?? { success: status < 400 }), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

before(async () => {
  await setupDb();
});
after(async () => {
  globalThis.fetch = realFetch;
  await teardownDb();
});

/* ───────────────── 1. 动态流倒序 ───────────────── */

test("动态流：最新的在最上面（按 seq 倒序，相同 seq 再按时间）", () => {
  const events = [
    { seq: 1, at: "2026-11-21T03:26:26.000Z", type: "researched" },
    { seq: 2, at: "2026-11-21T03:28:26.000Z", type: "duplicate_skipped" },
    { seq: 3, at: "2026-11-21T03:28:36.000Z", type: "contact_lookup_failed" },
  ];
  assert.deepEqual(newestFirst(events).map((e) => e.seq), [3, 2, 1], "最新的一条必须排在第一行");
  // 没有 seq 的老事件：退回按时间倒序，且不能把原数组改坏
  const legacy = [...events.map((e) => ({ at: e.at, type: e.type }))];
  assert.deepEqual(newestFirst(legacy).map((e) => e.at), [events[2]!.at, events[1]!.at, events[0]!.at]);
  assert.equal(legacy[0]!.at, events[0]!.at, "newestFirst 不能就地改原数组");
  assert.deepEqual(newestFirst([]), []);
});

/* ───────────────── 2. 账户自动校验 ───────────────── */

test("什么账户要自动验：定期免费对账覆盖正常与耗尽账号；无免费接口不发收费探测", async () => {
  const { pendingVerifyCount } = await import("../lib/api-center/auto-verify");
  const now = Date.parse("2026-11-21T05:00:00.000Z");
  const row = (over: Record<string, unknown>) => ({ providerId: "tavily", hasKey: true, status: "unverified", quotaResetAt: null, quotaSyncedAt: null, ...over }) as never;
  assert.equal(pendingVerifyCount([row({})], now), 1, "待验证要验");
  assert.equal(pendingVerifyCount([row({ status: "active" })], now), 1, "正常账号也需定期刷新额度");
  assert.equal(pendingVerifyCount([row({ hasKey: false })], now), 0, "没有密钥验也只会报错");
  assert.equal(pendingVerifyCount([row({ status: "auth_failed" })], now), 0, "密钥失效要人换 Key，验了也不会好");
  // 额度周期已过：上个周期标成「额度耗尽」，重置后应该自己恢复
  assert.equal(pendingVerifyCount([row({ status: "quota_exhausted", quotaResetAt: "2026-11-20T00:00:00.000Z" })], now), 1);
  assert.equal(pendingVerifyCount([row({ status: "quota_exhausted", quotaResetAt: "2026-12-13T00:00:00.000Z" })], now), 1, "周期未到也可免费检查充值是否到账");
});

test("待验证的账户会被自动验成可用：只打免费接口、额度一起回填、冷却期内不重复打", async () => {
  const calls = stubFetch([{ match: "/usage", status: 200, body: { account: { current_plan: "Researcher", plan_limit: 1000, plan_usage: 312 } } }]);
  const { createAccount, listAccounts } = await import("../lib/api-center/accounts");
  const { autoVerifyPending } = await import("../lib/api-center/auto-verify");

  const { id } = await createAccount({ providerId: "tavily", name: "自动验证-甲", apiKey: "tvly-test-0000-1234", verifyNow: false });
  const before = (await listAccounts("tavily")).find((a) => a.id === id)!;
  assert.equal(before.status, "unverified", "新建时先落「待验证」");

  const r = await autoVerifyPending({ trigger: "page" });
  assert.equal(r.checked, 1, "待验证的账户要被验一次");
  assert.ok(calls.length >= 1, "必须真的问了供应商");
  assert.ok(calls.every((c) => /\/usage/.test(c.url)), "只许打免费的 /usage，不许打收费搜索：" + calls.map((c) => c.url).join(","));

  const after = (await listAccounts("tavily")).find((a) => a.id === id)!;
  assert.equal(after.status, "active", "验通了就该转「可用」");
  assert.equal(after.quotaUsed, 312);
  assert.equal(after.quotaTotal, 1000);

  const seen = calls.length;
  await autoVerifyPending({ trigger: "page" });
  assert.equal(calls.length, seen, "同一账户在冷却期内不能重复验证（否则刷新页面就狂打供应商）");
});
