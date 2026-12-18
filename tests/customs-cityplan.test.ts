/**
 * 海关数据（ImportYeti）与城市计划。
 *
 * 两条规则都是这轮改的，最容易在以后被"顺手改回去"，所以钉死：
 *   1. 海关只在美国跑、按**产品词**轮换（不是按城市、不是按轮次），每个词只查一次；
 *   2. 海关是托管流程的固定步骤（地图之后、网页搜索之前），不看渠道组合、也不受"本轮 AI 已找够"影响。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { citiesFor, cleanCities, mergeCityPlan, parseCityPlan, roundsFor } from "../lib/autopilot/city-plan";
import { collectUnit, customsDoneOf, launchKey } from "../lib/autopilot/collect";
import { customsCall, discoveryParams, prospectCalls } from "../lib/autopilot/prospect";
import { domainFromProfile } from "../lib/search/tavily";

const US = { country: "美国", buyerType: "distributor" };
const KWS = ["pet feeder", "pet bed", "pet bowl", "dog toy"];

test("海关只在美国触发，按产品词轮换，查过的词不再查", () => {
  // 搜索词在输入里的位置：旧 actor 是 `query`（字符串），现用 `silentflow/...` 是 `searchQueries`（数组）
  assert.deepEqual(customsCall(US, KWS, 5, new Set())?.input.searchQueries, ["pet feeder"]);
  assert.deepEqual(customsCall(US, KWS, 5, new Set(["pet feeder"]))?.input.searchQueries, ["pet bed"]);
  assert.deepEqual(customsCall(US, KWS, 5, new Set(["pet feeder", "pet bed"]))?.input.searchQueries, ["pet bowl"]);
  // 词都用完：不再花那 $0.005/条
  assert.equal(customsCall(US, KWS, 5, new Set(KWS)), null);
  // 非美国市场：ImportYeti 只有美国提单，查了也是白花钱
  assert.equal(customsCall({ country: "德国", buyerType: "distributor" }, KWS, 5, new Set()), null);

  const call = customsCall(US, KWS, 5, new Set(), 2)!;
  assert.equal(call.actorId, "silentflow/importyeti-scraper");
  // 2026-11-27 改：以前这里是 type:"company"（想直接查美国进口商），实测拿产品词查公司
  // 永远是 0 条 —— ImportYeti 的公司搜索按公司名匹配（q=petco 能出，q=pet bowl 出不了）。
  // 现在查供应商，买家从供应商提单的收货人里取，见 tests/customs-buyers.test.ts。
  assert.equal(call.input.type, "supplier", "查供应商，再从它的提单收货人里取美国买家");
  assert.equal(call.input.mostRecentShipment, "12mo");
  assert.equal(call.round, 2);
});

test("海关是固定步骤：地图之后、网页搜索之前；启动键带产品词，换个词就是新键", () => {
  const calls = prospectCalls(US, KWS, 5, ["maps", "search"], 0);
  assert.deepEqual(calls.map((c) => c.channel), ["maps", "customs", "search"]);

  // 组合里连地图搜索都没勾，海关照样跑（它不是用户可选项）
  assert.deepEqual(prospectCalls(US, KWS, 5, ["contacts"], 0).map((c) => c.channel), ["customs"]);

  const a = launchKey(US, customsCall(US, KWS, 5, new Set())!);
  const b = launchKey(US, customsCall(US, KWS, 5, new Set(["pet feeder"]))!);
  assert.notEqual(a, b, "URL/电话都为空，键里必须带词，否则第二个词永远发不出去");
  assert.match(a, /\|qpet feeder/);
});

test("本轮 AI 已经找够了，也照样跑海关", async () => {
  const launched: string[] = [];
  const result = await collectUnit({
    userId: "u1",
    campaignId: "c1",
    unit: { id: "unit1", ...US },
    keywords: KWS,
    channels: ["maps", "search"],
    limit: 5,
    launched: new Set(),
    customsDone: new Set(),
    skipDiscovery: true,
    startedAt: Date.now(),
    launch: async (_userId, call) => {
      launched.push(call.channel);
      return { ok: true, runId: "run-" + call.channel };
    },
    emit: async () => {},
  });
  assert.deepEqual(result.started, ["customs"]);
  assert.deepEqual(launched, ["customs"]);
});

test("海关查过哪些词从活动流还原（失败的也算，避免反复重试烧钱）", () => {
  const done = customsDoneOf([
    { type: "prospect_started", payload: { channel: "customs", query: "Pet Feeder" } },
    { type: "prospect_failed", payload: { channel: "customs", query: "pet bed" } },
    { type: "prospect_started", payload: { channel: "maps" } },
    { type: "prospect_started", payload: { channel: "customs" } },
  ]);
  assert.deepEqual([...done].sort(), ["pet bed", "pet feeder"]);
});

test("城市计划：解析、清洗、兜底静态表，轮次随城市数增长（不设上限）", () => {
  const plan = parseCityPlan('{"us":["New Jersey"," Long Beach ","new jersey","   ","Los Angeles"]}');
  assert.deepEqual(plan.US, ["New Jersey", "Long Beach", "Los Angeles"]);
  assert.deepEqual(parseCityPlan("不是 JSON"), {});
  assert.deepEqual(parseCityPlan([]), {});
  assert.deepEqual(cleanCities(["Riyadh", 42, null, "Jeddah"]), ["Riyadh", "Jeddah"]);

  // 计划里有就用计划，没有就退静态表（美国 20 城）
  assert.deepEqual(citiesFor("美国", { US: ["Austin", "Dallas"] }), ["Austin", "Dallas"]);
  assert.ok(citiesFor("美国", {}).length >= 20);

  // 轮次 = 1 + ⌈词数/2⌉ × 城市数：城市越多能翻的轮次越多
  assert.equal(roundsFor(20, 4), 41);
  assert.equal(roundsFor(40, 4), 81);
  assert.equal(discoveryParams(US, KWS, 5, 1, ["Austin", "Dallas"])?.location, "Austin, United States");
  assert.equal(discoveryParams(US, KWS, 5, 2, ["Austin", "Dallas"])?.location, "Dallas, United States");
  // 计划里只有 2 个城市 → 词对翻完就停（静态表的 20 个不再参与）。词数会经 expandTerms 扩，按实际算。
  const terms = (discoveryParams(US, KWS, 5, 0)?.keywords ?? []).length;
  const pairs = Math.max(1, Math.ceil(terms / 2));
  assert.notEqual(discoveryParams(US, KWS, 5, pairs * 2, ["Austin", "Dallas"]), null);
  assert.equal(discoveryParams(US, KWS, 5, pairs * 2 + 1, ["Austin", "Dallas"]), null);

  // 改一个国家不影响别的国家
  assert.deepEqual(mergeCityPlan({ US: ["Austin"], DE: ["Hamburg"] }, { US: ["Dallas"] }), { US: ["Dallas"], DE: ["Hamburg"] });
});

test("Tavily 公司档案里取官网域名：只认 Website 字段，平台域名和缺字段都不算", () => {
  const profile = [
    "# Pet Food Experts",
    "- ID: 8f2c",
    "- **Website**: https://www.petfoodexperts.com/about",
    "- Legal name: Pet Food Experts, Inc.",
    "- Headquarters: Cumberland, RI, United States",
    "- LinkedIn: https://www.linkedin.com/company/pet-food-experts",
  ].join("\n");
  assert.equal(domainFromProfile(profile), "petfoodexperts.com");
  assert.equal(domainFromProfile("Website: client065.test"), "client065.test");
  // 档案字段混进社媒/平台域名时宁可留空，也不猜
  assert.equal(domainFromProfile("Website: https://www.linkedin.com/company/x"), "");
  assert.equal(domainFromProfile("HQ: Cumberland\nLinkedIn: https://linkedin.com/company/x"), "");
});
