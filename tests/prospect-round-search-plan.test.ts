/**
 * 第 2 步走**真实业务入口** `prospectRound`（2026-11-29 复核第二轮）。
 *
 * 上一轮的用例只测了 helper，接线错的地方（读过的事件类型、用哪座城市）测不出来。
 * 这里直接跑 `prospectRound`：
 *   · 外部调用全部 mock：`fetch` 一律抛错并记录请求体（不碰网络、不用真 token）；
 *   · 模型用测试注入的 `complete`（业务默认仍是 `completeChat`）；
 *   · 轮次推进用真实规则：把 `prospect_started` 的时间挪到 40 分钟前 → `nextRound` 会自动翻页。
 *
 * 钉住三件事：
 *   ① 跨轮只生成一次搜索词（AI 调用次数 = 1）；
 *   ② 网页 actor 收到的是**这一轮的城市**（多词城市整段替换，不残留旧城市）；
 *   ③ 生成失败有冷却、最多 3 次，之后不再调模型。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { setupDb, teardownDb, schema } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
import { ensureUnits } from "../lib/autopilot/actions";
import { loadSearchPlanEvents, prospectRound, searchPlanCities, searchPlanFor } from "../lib/autopilot/tick";
import { prospectCalls } from "../lib/autopilot/prospect";
import { SEARCH_PLAN_MAX_ATTEMPTS, SEARCH_PLAN_RETRY_MS } from "../lib/autopilot/tick";

const bodies: string[] = [];
let originalFetch: typeof fetch;

before(async () => {
  await setupDb();
  // 任何外部请求一律拒绝并留证：不允许测试打到真实服务
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    bodies.push(`${String(url)}\n${String(init?.body ?? "")}`);
    throw new Error(`测试禁止真实请求：${String(url)}`);
  }) as typeof fetch;
  process.env.APIFY_TOKEN = "test-apify-key";
  delete process.env.EXA_API_KEY;
  delete process.env.TAVILY_API_KEY;
});

after(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.APIFY_TOKEN;
  await teardownDb();
});

/** 让下一轮次真的往前翻：把这个单元最近一次 prospect_started 挪到 40 分钟前 */
async function ageRound(t: Awaited<ReturnType<typeof generationFixture>>["t"], campaignId: string) {
  const rows = await t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, campaignId), orderBy: schema.campaignEvents.seq });
  const last = rows.filter((r) => r.type === "prospect_started").at(-1);
  if (last) await t.campaignEvents.update(last.id, { createdAt: new Date(Date.now() - 40 * 60_000) });
}

async function setup() {
  const f = await generationFixture();
  const [unit] = await ensureUnits(f.t, f.campaignId, ["United States"], ["hotel"]);
  await f.t.campaigns.update(f.campaignId, { cityPlan: JSON.stringify({ US: ["New York", "Los Angeles", "Chicago"] }) });
  const company = (await f.t.companies.get(f.companyId))!;
  const campaign = (await f.t.campaigns.get(f.campaignId))!;
  return { f, unit: { id: unit!.id, country: unit!.country, buyerType: unit!.buyerType }, company, campaign };
}

test("两次不同轮次：模型只生成一次，网页 actor 拿到的是这一轮的城市", async () => {
  const { f, unit, company, campaign } = await setup();
  let calls = 0;
  const complete = (async () => {
    calls++;
    return JSON.stringify({ queries: ["hotel linen supplier New York", "linen wholesale New York"] });
  }) as never;

  await prospectRound(campaign, unit, company, ["linen"], new Set(), Date.now(), undefined, complete);
  assert.equal(calls, 1, "round 0 只生成一次");
  const plan = (await loadSearchPlanEvents(f.t, f.campaignId, unit.id));
  assert.equal(plan.length, 1, "计划落库（一个 search_plan 事件）");

  // 翻到 round 1（城市 = New York，词不该变），再翻到 round 2（城市 = Los Angeles）
  await ageRound(f.t, f.campaignId);
  await prospectRound((await f.t.campaigns.get(f.campaignId))!, unit, company, ["linen"], new Set(), Date.now(), undefined, complete);
  await ageRound(f.t, f.campaignId);
  await prospectRound((await f.t.campaigns.get(f.campaignId))!, unit, company, ["linen"], new Set(), Date.now(), undefined, complete);
  assert.equal(calls, 1, "round 1/2 都不再调模型");

  // 用生产链路拿到 round 2 该跑的搜索词：计划 → 轮次城市 → 替换
  const row = (await f.t.campaigns.get(f.campaignId))!;
  const cities = ["New York", "Los Angeles", "Chicago"];
  const round2Queries = searchPlanFor(await loadSearchPlanEvents(f.t, f.campaignId, unit.id), unit.id, searchPlanCities(unit, ["linen"], 2, cities)).queries!;
  assert.deepEqual(round2Queries, ["hotel linen supplier Los Angeles", "linen wholesale Los Angeles"], "城市整段替换");

  // 真实 actor 输入：用生产函数 prospectCalls 按 round 2 组一次（collectUnit 内部就是它）
  const callsForRound2 = prospectCalls(unit, ["linen"], 5, row.channels, 2, round2Queries, new Set(), cities);
  const searchCall = callsForRound2.find((c) => c.actorId === "apify/google-search-scraper")!;
  const serialized = JSON.stringify(searchCall.input);
  assert.ok(serialized.includes("Los Angeles"), "网页 actor 输入里是本轮城市");
  assert.equal(serialized.includes("New York"), false, "不能残留上一座城市");
});

test("生成失败：冷却 + 最多 3 次，之后不再调模型（真实入口计数）", async () => {
  const { f, unit, company } = await setup();
  let calls = 0;
  const failing = (async () => { calls++; throw new Error("模型不可用"); }) as never;

  for (let i = 0; i < 6; i++) {
    // 先把冷却挪过去，模拟"过了 10 分钟"
    const rows = await f.t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, f.campaignId) });
    const failed = rows.filter((r) => r.type === "search_plan_failed").at(-1);
    if (failed) {
      // 冷却看的是事件里的 at，不是 createdAt —— 两处都要往前挪
      const payload = JSON.parse(failed.payload) as Record<string, unknown>;
      await f.t.campaignEvents.update(failed.id, {
        createdAt: new Date(Date.now() - SEARCH_PLAN_RETRY_MS - 1000),
        payload: JSON.stringify({ ...payload, at: Date.now() - SEARCH_PLAN_RETRY_MS - 1000 }),
      });
    }
    await prospectRound((await f.t.campaigns.get(f.campaignId))!, unit, company, ["linen"], new Set(), Date.now(), undefined, failing);
  }
  assert.equal(calls, SEARCH_PLAN_MAX_ATTEMPTS, `最多 3 次（实际 ${calls}）`);
  const failed = (await f.t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, f.campaignId) }))
    .filter((r) => r.type === "search_plan_failed");
  assert.equal(failed.length, SEARCH_PLAN_MAX_ATTEMPTS, "每次失败留一条证据");
  assert.match(failed.at(-1)!.payload, /"attempts":3/);
});

test("多词城市整段替换：New York→Los Angeles，York 不抢，Yorkshire 不误伤（回归）", async () => {
  const { rotatePlannedCities } = await import("../lib/autopilot/tick");
  assert.deepEqual(rotatePlannedCities(["pet supplier New York"], ["New York"], ["Los Angeles"]), ["pet supplier Los Angeles"]);
  assert.deepEqual(rotatePlannedCities(["linen São Paulo"], ["São Paulo"], ["Rio de Janeiro"]), ["linen Rio de Janeiro"]);
  assert.deepEqual(rotatePlannedCities(["hotel Mexico City supplier"], ["Mexico City"], ["Guadalajara"]), ["hotel Guadalajara supplier"]);
  // 长名优先：planned 里同时有 York 与 New York，命中 New York
  assert.deepEqual(rotatePlannedCities(["a New York", "b York"], ["York", "New York"], ["Chicago", "Boston"]), ["a Boston", "b Chicago"]);
  // 不误伤同前缀长词
  assert.deepEqual(rotatePlannedCities(["Yorkshire linen"], ["York"], ["Boston"]), ["Yorkshire linen"]);
  // 单词城市仍然正常（上轮回归）
  assert.deepEqual(rotatePlannedCities(["a Riyadh", "b Jeddah"], ["Riyadh", "Jeddah"], ["Jeddah", "Dammam"]), ["a Jeddah", "b Dammam"]);
});
