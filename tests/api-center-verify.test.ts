/**
 * 密钥验证的口径（对应 PRD 3.4「不为验证花钱」+ 2026-11-21 的 Cloudflare 误判修复）。
 *
 * 这里守两条容易再次写错的结论：
 *   1. Cloudflare **不能**用 `/accounts/{id}/tokens/verify` 判断有效性 ——
 *      那个接口只认「账户级 Token」，管理员从「我的个人资料 → API 令牌」建的普通
 *      Token 会被它判成 401/403，但它照样能调 Workers AI。用错接口的后果是
 *      把一把能用的 Key 在界面上标成「密钥失效」并亮红灯。
 *   2. Exa / Tavily 没有免费的账户查询接口，验证只能是「待验证」，
 *      绝不能为了验证发一次计费请求；第一次真实调用通了才转可用。
 *
 * 全程不打真实接口：fetch 换成本地假响应。CJS 输出，不用顶层 await。
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

type Call = { url: string; init?: RequestInit };
const realFetch = globalThis.fetch;

/** 按 URL 片段路由的假 fetch；没命中的一律 404（顺带暴露「打到了没预期的接口」） */
function stubFetch(routes: { match: string; status: number; body?: unknown }[]) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const hit = routes.find((r) => url.includes(r.match));
    const status = hit?.status ?? 404;
    const text = JSON.stringify(hit?.body ?? { success: status < 400 });
    return new Response(text, { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("Cloudflare：探活走 ai/models/search，200 即为可用", async () => {
  const calls = stubFetch([{ match: "/ai/models/search", status: 200, body: { success: true, result: [] } }]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "cloudflare", key: "tok", externalAccountId: "f4eb8d000000000000000000000006a0" });
  assert.equal(r.ok, true);
  assert.equal(r.confirmed, true);
  assert.match(calls[0]!.url, /\/accounts\/f4eb8d[^/]+\/ai\/models\/search/, "必须按真实用途探活，而不是 tokens/verify");
});

test("Cloudflare：探活 403 但令牌本身有效 → 是「缺 Workers AI 权限」，不是密钥失效", async () => {
  stubFetch([
    { match: "/ai/models/search", status: 403 },
    { match: "/user/tokens/verify", status: 200 },
  ]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "cloudflare", key: "tok", externalAccountId: "acc" });
  assert.equal(r.confirmed, true, "已确认故障（要给红灯），但要能说清是权限问题");
  assert.match(r.detail, /Workers AI 权限/);
});

test("Cloudflare：探活 401 但令牌本身有效 → 是 Account ID 对不上", async () => {
  stubFetch([
    { match: "/ai/models/search", status: 401 },
    { match: "/user/tokens/verify", status: 200 },
  ]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "cloudflare", key: "tok", externalAccountId: "acc" });
  assert.equal(r.confirmed, true);
  assert.match(r.detail, /Account ID/);
});

test("Cloudflare：两边都 401 才是真的密钥失效", async () => {
  stubFetch([
    { match: "/ai/models/search", status: 401 },
    { match: "/user/tokens/verify", status: 401 },
  ]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "cloudflare", key: "tok", externalAccountId: "acc" });
  assert.equal(r.ok, false);
  assert.equal(r.confirmed, true);
  assert.match(r.detail, /拒绝了这把令牌/);
});

test("Cloudflare：5xx / 连不上只算「待验证」，不能把账户标成失效", async () => {
  stubFetch([{ match: "/ai/models/search", status: 503 }]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const down = await verifyCredential({ providerId: "cloudflare", key: "tok", externalAccountId: "acc" });
  assert.equal(down.ok, false);
  assert.equal(down.confirmed, false, "供应商自己挂了不能怪 Key");

  globalThis.fetch = (async () => {
    throw new Error("ECONNREFUSED");
  }) as typeof fetch;
  const offline = await verifyCredential({ providerId: "cloudflare", key: "tok", externalAccountId: "acc" });
  assert.equal(offline.confirmed, false);
  assert.match(offline.detail, /待验证/);
});

test("Cloudflare：缺 Account ID 不猜，直接待验证", async () => {
  const calls = stubFetch([]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "cloudflare", key: "tok" });
  assert.equal(r.confirmed, false);
  assert.match(r.detail, /Account ID/);
  assert.equal(calls.length, 0, "缺参时不该发出任何请求");
});

test("Tavily：用免费的 /usage 接口验证，并顺手把真实额度带回来", async () => {
  const calls = stubFetch([
    {
      match: "/usage",
      status: 200,
      body: { key: { usage: 312, limit: null }, account: { current_plan: "Researcher", plan_usage: 312, plan_limit: 1000 } },
    },
  ]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "tavily", key: "tok" });
  assert.equal(r.ok, true);
  assert.equal(r.confirmed, true, "有免费接口就不再是「待验证」");
  assert.equal(r.plan, "Researcher");
  assert.deepEqual({ total: r.quota?.total, used: r.quota?.used, unit: r.quota?.unit }, { total: 1000, used: 312, unit: "credit" });
  assert.match(calls[0]!.url, /\/usage$/, "验证打 /usage，不是打一次收费搜索");
});

test("Tavily：密钥被拒才算失效，5xx 只算待验证", async () => {
  const { verifyCredential } = await import("../lib/api-center/verify");
  stubFetch([{ match: "/usage", status: 401 }]);
  const denied = await verifyCredential({ providerId: "tavily", key: "tok" });
  assert.equal(denied.ok, false);
  assert.equal(denied.confirmed, true);

  stubFetch([{ match: "/usage", status: 502 }]);
  const down = await verifyCredential({ providerId: "tavily", key: "tok" });
  assert.equal(down.confirmed, false, "供应商挂了不能把 Key 标成失效");
});

test("Exa：没有免费账户接口，验证不发请求、只落「待验证」", async () => {
  const calls = stubFetch([{ match: "/", status: 200 }]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "exa", key: "tok" });
  assert.equal(r.confirmed, false, "Exa 的 /usage 是 404，不能宣称已确认");
  assert.equal(r.ok, true, "「待验证」不是失败：账户照样参与调度");
  assert.match(r.detail, /待验证/);
  assert.equal(calls.length, 0, "为了验证去发一次搜索是要花钱的，一次都不许发");
});

test("Apify：验证顺带把当月额度读回来（$2.54 / $10），后台不再是一片 0", async () => {
  const calls = stubFetch([
    { match: "/users/me/limits", status: 200, body: { data: { current: { monthlyUsageUsd: 2.5416907981703902 }, limits: { maxMonthlyUsageUsd: 10 }, monthlyUsageCycle: { startAt: "2026-11-14T00:00:00.000Z", endAt: "2026-12-13T00:00:00.000Z" } } } },
    { match: "/users/me", status: 200, body: { data: { user: { username: "lobster", plan: { id: "PERSONAL", name: "Personal" } } } } },
  ]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "apify", key: "tok" });
  assert.equal(r.ok, true);
  assert.equal(r.confirmed, true);
  assert.equal(r.quota?.total, 10);
  assert.equal(r.quota?.used, 2.5416907981703902);
  assert.equal(r.quota?.unit, "usd");
  assert.match(r.detail, /本月已用 \$2\.54 \/ 上限 \$10\.00/, "界面上要能直接看出「还有额度」，不能只写「账户可访问」");
  assert.equal(r.resetAt?.toISOString(), "2026-12-13T00:00:00.000Z");
  assert.ok(calls.some((c) => /\/users\/me\/limits/.test(c.url)));
});

test("Apify：额度接口取不到也照常确认可用，只是额度留空", async () => {
  stubFetch([{ match: "/users/me", status: 200, body: { data: { user: { username: "lobster" } } } }]);
  const { verifyCredential } = await import("../lib/api-center/verify");
  const r = await verifyCredential({ providerId: "apify", key: "tok" });
  assert.equal(r.ok, true, "额度查不到不等于账户不能用");
  assert.equal(r.quota?.used, undefined);
  assert.equal(r.detail, "Apify 账户可访问");
});
