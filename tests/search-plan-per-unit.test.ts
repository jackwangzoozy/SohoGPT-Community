/**
 * 第 2 步「AI 写搜索词」按用户表格：**每个市场单元只生成一次**（F5「该市场单元还没写过搜索词」、G5「每市场单元 1 次」）。
 *
 * 旧实现把 `search_plan` 事件按 `round` 匹配，进入下一轮就再调一次 `aiSearchQueries` ——
 * 同一个单元每轮都烧一遍 token，表格要求的是「这个单元写过就不再写」。
 *
 * 现在 `searchPlanFor()`：
 *   · 复用该单元**任意轮次**最后一次保存的词（跨轮、跨重启都一样）；
 *   · 城市轮换照旧推进：词里的旧城市替换成这一轮的城市，不重新生成；
 *   · 生成失败 → 记 `search_plan_failed`，10 分钟冷却内不再调模型（`collectUnit` 用关键词+国家兜底）。
 *
 * 事件全部用业务函数 `addEvent()` 写，读的是真实活动流。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, schema } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
import { addEvent } from "../lib/autopilot/events";
import { SEARCH_PLAN_MAX_ATTEMPTS, SEARCH_PLAN_RETRY_MS, loadSearchPlanEvents, rotatePlannedCities, searchPlanCities, searchPlanFor } from "../lib/autopilot/tick";
import { discoveryParams } from "../lib/autopilot/prospect";

before(setupDb);
after(teardownDb);

/** 把活动流读成 tick 里用的形状（payload 已解析） */
async function plans(t: Awaited<ReturnType<typeof generationFixture>>["t"], campaignId: string) {
  const rows = await t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, campaignId) });
  return rows.map((r) => ({ type: r.type, payload: JSON.parse(r.payload) as Record<string, unknown> }));
}

test("同一单元换了轮次/城市：复用已保存的词并替换城市，不再重新生成", async () => {
  const f = await generationFixture();
  const queries = ["pet supplies distributor Riyadh", "hotel linen wholesale Riyadh"];
  await addEvent(f.user.id, f.campaignId, "search_plan", { unitId: "u1", round: 0, cities: ["Riyadh"], queries });

  const events = await plans(f.t, f.campaignId);
  const round1 = searchPlanFor(events, "u1", ["Jeddah"]);
  assert.equal(round1.queries?.length, 2, "条数不变，是复用不是重写");
  assert.deepEqual(round1.queries, ["pet supplies distributor Jeddah", "hotel linen wholesale Jeddah"], "城市换成这一轮的");
  assert.equal(round1.cooldownUntil, undefined);

  // 普通重启 = 重新读一遍活动流，结果必须一模一样（没有第二个计划事件）
  const again = searchPlanFor(await plans(f.t, f.campaignId), "u1", ["Jeddah"]);
  assert.deepEqual(again.queries, round1.queries, "重启后仍然复用");
  const plans2 = (await plans(f.t, f.campaignId)).filter((e) => e.type === "search_plan");
  assert.equal(plans2.length, 1, "没有产生第二个计划事件");
});

test("城市轮换仍然推进：新城市会被替换进词里，不会因为只生成一次就停掉", async () => {
  assert.deepEqual(
    rotatePlannedCities(["pet bed importer Riyadh", "linen supplier Riyadh"], ["Riyadh"], ["Dammam"]),
    ["pet bed importer Dammam", "linen supplier Dammam"],
  );
  // 两个城市对两个城市，按顺序替换
  assert.deepEqual(
    rotatePlannedCities(["a Riyadh", "b Jeddah"], ["Riyadh", "Jeddah"], ["Dammam", "Mecca"]),
    ["a Dammam", "b Mecca"],
  );
  // 城市没变就原样返回（不产生无意义改写）
  assert.deepEqual(rotatePlannedCities(["a Riyadh"], ["Riyadh"], ["Riyadh"]), ["a Riyadh"]);
});

test("另一个市场单元独立生成：不会捡别的单元的词", async () => {
  const f = await generationFixture();
  await addEvent(f.user.id, f.campaignId, "search_plan", { unitId: "u1", round: 0, cities: ["Riyadh"], queries: ["pet supplies Riyadh"] });
  const events = await plans(f.t, f.campaignId);
  const other = searchPlanFor(events, "u2", ["Riyadh"]);
  assert.equal(other.queries, undefined, "u2 没有计划，要自己去生成");
  assert.equal(other.cooldownUntil, undefined);
});

test("生成失败有界重试：冷却内不再调模型，冷却后才允许再试", async () => {
  const f = await generationFixture();
  const at = Date.now();
  await addEvent(f.user.id, f.campaignId, "search_plan_failed", { unitId: "u3", round: 0, cities: ["Riyadh"], at });
  const events = await plans(f.t, f.campaignId);

  const cooling = searchPlanFor(events, "u3", ["Riyadh"], at + 1000);
  assert.equal(cooling.queries, undefined);
  assert.equal(cooling.cooldownUntil, at + SEARCH_PLAN_RETRY_MS, "冷却到点，本轮交给关键词+国家兜底");

  const afterCooldown = searchPlanFor(events, "u3", ["Riyadh"], at + SEARCH_PLAN_RETRY_MS + 1);
  assert.equal(afterCooldown.cooldownUntil, undefined, "冷却过了才允许再生成一次");
});

test("真实读取（loadSearchPlanEvents）：失败事件读得到；400 条轮次事件也挤不掉老计划", async () => {
  const f = await generationFixture();
  await addEvent(f.user.id, f.campaignId, "search_plan", { unitId: "u1", round: 0, cities: ["Riyadh"], queries: ["pet supplies Riyadh"] });
  // 灌 420 条轮次事件（同一单元），模拟"事件很多、老计划被挤出 400 条窗口"
  for (let i = 0; i < 420; i++) {
    await addEvent(f.user.id, f.campaignId, "prospect_started", { unitId: "u1", round: 0, channel: "maps", key: `k${i}` });
  }
  const loaded = await loadSearchPlanEvents(f.t, f.campaignId, "u1");
  assert.deepEqual(loaded.map((e) => e.type), ["search_plan"], "400 条之后计划仍在（独立查询，不搭轮次日志）");
  const plan = searchPlanFor(loaded, "u1", ["Jeddah"]);
  assert.deepEqual(plan.queries, ["pet supplies Jeddah"], "读回来的就是可直接用的词（城市按轮替换）");

  // 失败事件也必须读得到（旧 SQL 漏了 search_plan_failed，冷却在真实链路永远不成立）
  await addEvent(f.user.id, f.campaignId, "search_plan_failed", { unitId: "u2", round: 0, cities: ["Riyadh"], attempts: 1, at: Date.now() });
  const failed = await loadSearchPlanEvents(f.t, f.campaignId, "u2");
  assert.deepEqual(failed.map((e) => e.type), ["search_plan_failed"], "失败水位必须读得到");
  assert.ok(searchPlanFor(failed, "u2", ["Riyadh"]).cooldownUntil, "读得到 → 冷却才成立");
});

test("失败有上限：试满 3 次后判定 exhausted，不再无限重试（普通重启也不重置）", async () => {
  const f = await generationFixture();
  const at = Date.now() - SEARCH_PLAN_RETRY_MS * 10;
  await addEvent(f.user.id, f.campaignId, "search_plan_failed", { unitId: "u3", round: 0, cities: ["Riyadh"], attempts: 3, at });
  // 重新读一遍 = 普通重启
  const loaded = await loadSearchPlanEvents(f.t, f.campaignId, "u3");
  const plan = searchPlanFor(loaded, "u3", ["Riyadh"], Date.now());
  assert.equal(plan.exhausted, true, "次数用尽 → 走关键词+国家兜底，不再调模型");
  assert.equal(plan.cooldownUntil, undefined);
  assert.equal(plan.attempts, 3);
  assert.ok(SEARCH_PLAN_MAX_ATTEMPTS === 3);
});

test("城市替换不做二次替换：Riyadh→Jeddah、Jeddah→Dammam 各走各的", async () => {
  assert.deepEqual(
    rotatePlannedCities(["a Riyadh", "b Jeddah"], ["Riyadh", "Jeddah"], ["Jeddah", "Dammam"]),
    ["a Jeddah", "b Dammam"],
  );
  // 大小写不敏感，且整词匹配（不误伤 "Riyadhah" 这类长词）
  assert.deepEqual(rotatePlannedCities(["Riyadh supplier", "Riyadhah trading"], ["Riyadh"], ["Dammam"]),
    ["Dammam supplier", "Riyadhah trading"]);
});

test("按真实轮次口径取城市：round 0 用整份清单，round 1 用轮到的城市，词跟着变", async () => {
  const cities = ["Riyadh", "Jeddah", "Dammam", "Mecca", "Medina", "Taif"];
  const keywords = ["linen", "hotel linen"];
  const r0 = discoveryParams({ country: "Saudi Arabia", buyerType: "hotel" }, keywords, 3, 0, cities);
  const r1 = discoveryParams({ country: "Saudi Arabia", buyerType: "hotel" }, keywords, 3, 1, cities);
  const round1City = String(r1?.location ?? "").split(",")[0]!.trim();
  assert.ok(round1City, "round 1 必须分配到一个城市");
  assert.notEqual(String(r0?.location ?? ""), r1?.location, "两轮的 location 不同");
  // 计划保存的是「写词时的整份清单」，用这一轮的城市替换 → 词真的变了
  const plan = [{ type: "search_plan", payload: { unitId: "u1", round: 0, cities, queries: ["linen supplier Riyadh"] } }];
  // 用生产函数决定"这一轮换成哪座城市"，不再手工塞 Jeddah/Dammam
  assert.deepEqual(searchPlanCities({ country: "Saudi Arabia", buyerType: "hotel" }, keywords, 0, cities), cities, "round 0 就是整份清单");
  assert.deepEqual(searchPlanCities({ country: "Saudi Arabia", buyerType: "hotel" }, keywords, 1, cities), [round1City], "round 1 只换成轮到的城市");
  const forRound1 = searchPlanFor(plan, "u1", searchPlanCities({ country: "Saudi Arabia", buyerType: "hotel" }, keywords, 1, cities));
  assert.deepEqual(forRound1.queries, [`linen supplier ${round1City}`], "网页 actor 拿到的是这一轮的城市");
});
