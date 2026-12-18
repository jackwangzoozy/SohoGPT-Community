import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { POST } from "../app/api/autopilot/campaigns/route";
import { applyCampaignAction, ensureUnits } from "../lib/autopilot/actions";
import { leadMatchesUnit } from "../lib/autopilot/budget";
import { addEvent } from "../lib/autopilot/events";
import { drainAutopilot, runCampaigns } from "../lib/autopilot/tick";
import { actorStart } from "../lib/actors/runs";
import { clearActorCache } from "../lib/actors/provider";
import { tenant } from "../lib/tenancy";
import { DEFAULT_MIX, resolveChannelMix } from "../lib/markets";
import { call, createTestBrand, createUser, setupDb, teardownDb } from "./helpers";
import type { MarketPlan } from "../lib/market-plan";

before(setupDb);
after(teardownDb);

test("六国托管接受采集器返回的 ISO 国家码", () => {
  for (const [country, iso] of Object.entries({ 以色列: "IL", 科威特: "KW", 卡塔尔: "QA", 沙特: "SA", 阿联酋: "AE", 土耳其: "TR" })) {
    assert.ok(leadMatchesUnit({ country: iso }, { country, buyerType: "酒店" }, ["酒店"]), country);
  }
  assert.equal(leadMatchesUnit({ country: "QA" }, { country: "科威特", buyerType: "酒店" }, []), false);
});

test("应用市场计划保存城市和首轮搜索词，并保留默认或指定的任务渠道", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const plan: MarketPlan = {
    companyId, product: "Lighting", country: "Canada", buyerType: "Distributor",
    cities: ["Toronto"], keywords: ["lighting distributors Toronto"],
    exclusions: ["directories"], channels: ["search", "content"],
    evidence: [{ topic: "规模与进口", title: "Import figures", url: "https://example.test/trade", excerpt: "Import figures" }],
    gaps: [], createdAt: new Date().toISOString(),
  };
  const payload = { companyId, countries: ["Canada", "US"], buyerTypes: ["Distributor", "Retailer"], marketPlan: plan };
  const created = await call(POST, "POST", "/api/autopilot/campaigns", { cookie: user.cookie, body: payload });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const t = tenant(user.id);
  const campaign = await t.campaigns.get(String(created.json.id));
  assert.deepEqual(JSON.parse(campaign!.cityPlan), { CA: ["Toronto"] });
  assert.deepEqual(resolveChannelMix(campaign!.channels), DEFAULT_MIX);
  const events = (await t.campaignEvents.list()).filter((event) => event.campaignId === campaign!.id);
  const applied = JSON.parse(events.find((event) => event.type === "market_plan_applied")!.payload);
  const search = JSON.parse(events.find((event) => event.type === "search_plan")!.payload);
  const unit = await t.campaignUnits.get(search.unitId);
  assert.deepEqual(applied.evidence, plan.evidence);
  assert.equal(unit?.country, "Canada");
  assert.equal(unit?.buyerType, "Distributor");
  assert.deepEqual(search.queries, plan.keywords);
  const invalid = await call(POST, "POST", "/api/autopilot/campaigns", {
    cookie: user.cookie, body: { ...payload, countries: ["US"] },
  });
  assert.equal(invalid.status, 400);
  assert.equal(await t.campaigns.count(), 1);

  // 2026-11-29：linkedin / facebook / whatsapp 已从 CHANNEL_IDS 删除（12 步对齐），
  // 显式选择的合法渠道照办、已下线的 id 静默丢弃，两者都不能变成「自动追加默认组合」
  const selected = ["maps", "content", "linkedin", "whatsapp"];
  const custom = await call(POST, "POST", "/api/autopilot/campaigns", {
    cookie: user.cookie, body: { ...payload, channels: selected },
  });
  assert.equal(custom.status, 200);
  const customCampaign = await t.campaigns.get(String(custom.json.id));
  assert.deepEqual(resolveChannelMix(customCampaign!.channels), ["maps", "content"]);
});

test("只有 Exa 时，托管跳过挖完的市场并继续搜索卡塔尔和科威特", async (ctx) => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const countries = ["以色列", "卡塔尔", "科威特"];
  const buyerTypes = ["酒店"];
  const created = await call(POST, "POST", "/api/autopilot/campaigns", {
    cookie: user.cookie, body: { companyId, countries, buyerTypes, channels: ["search"], autonomy: "draft" },
  });
  assert.equal(created.status, 200);
  const id = String(created.json.id);
  const t = tenant(user.id);
  const units = await ensureUnits(t, id, countries, buyerTypes);
  assert.equal((await applyCampaignAction(t, user.id, id, "start")).status, 200);
  const exhausted = units.find((u) => u.country === "以色列")!;
  await addEvent(user.id, id, "prospect_started", { unitId: exhausted.id, country: exhausted.country, channel: "ai_web", round: 641, count: 0 });
  const keys = ["APIFY_TOKEN", "APIFY_API_TOKEN", "EXA_API_KEY", "HUNTER_API_KEY", "SOHOGPT_SOURCING", "SOHOGPT_COMPANY_SEARCH_PROVIDER"];
  const env = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, { EXA_API_KEY: "mock", SOHOGPT_SOURCING: "hybrid", SOHOGPT_COMPANY_SEARCH_PROVIDER: "exa" });
  const searches: string[] = [];
  ctx.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/search")) {
      const payload = JSON.parse(String(init?.body));
      if (payload.category === "company") searches.push(payload.query);
      return Response.json({ results: [] });
    }
    return Response.json({ error: { message: "offline test" } }, { status: 400 });
  });
  try {
    for (let n = 0; n < units.length; n++) {
      await runCampaigns();
      await drainAutopilot();
    }
    assert.equal(searches.some((prompt) => prompt.includes("Israel")), false);
    assert.ok(searches.some((prompt) => prompt.includes("Qatar")));
    assert.ok(searches.some((prompt) => prompt.includes("Kuwait")));
  } finally {
    await applyCampaignAction(t, user.id, id, "stop");
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("首轮固定跑地图只在启用时保留首轮地图，后续仍按搜索结果补量", async (ctx) => {
  const configs = [
    { firstRoundMaps: undefined, channels: ["maps", "search"] },
    { firstRoundMaps: true, channels: ["maps", "search"] },
    { firstRoundMaps: true, channels: ["search"] },
  ];
  const tasks = [];
  for (const config of configs) {
    const user = await createUser();
    const companyId = await createTestBrand(user);
    const created = await call(POST, "POST", "/api/autopilot/campaigns", {
      cookie: user.cookie,
      body: { companyId, countries: ["Canada"], buyerTypes: ["Distributor"], keywords: ["lighting"], ...config },
    });
    assert.equal(created.status, 200);
    const id = String(created.json.id);
    const t = tenant(user.id);
    const [unit] = await ensureUnits(t, id, ["Canada"], ["Distributor"]);
    assert.equal((await applyCampaignAction(t, user.id, id, "start")).status, 200);
    const recordSearch = (round: number) => addEvent(user.id, id, "prospect_started", {
      unitId: unit!.id, country: "Canada", buyerType: "Distributor", channel: "ai_web", round, count: 5, added: 5,
    });
    await recordSearch(0);
    tasks.push({ id, t, recordSearch });
  }

  const overrides = {
    APIFY_API_TOKEN: "mock", APIFY_API_BASE: "https://apify.test/v2",
    EXA_API_KEY: "mock", EXA_API_BASE: "https://exa.test",
    SOHOGPT_SOURCING: "hybrid", SOHOGPT_COMPANY_SEARCH_PROVIDER: "exa", AI_DISCOVER_LANES: "1",
  };
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  clearActorCache();
  const launches: string[] = [];
  ctx.mock.method(actorStart, "run", async (actorId: string) => {
    launches.push(actorId);
    return { runId: `mock-${launches.length}`, status: "RUNNING", datasetId: "", usageUsd: null };
  });
  ctx.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "apify.test") return Response.json({ data: {} });
    if (url.hostname === "exa.test" && url.pathname === "/search") {
      return Response.json({ results: ["Aurora", "Borealis", "Cascade", "Daylight", "Evergreen"].map((name) => ({
        url: `https://${name.toLowerCase()}.test`, title: name, highlights: ["Wholesale lighting"],
      })) });
    }
    return Response.json({ error: { message: "offline test" } }, { status: 400 });
  });

  try {
    await runCampaigns();
    await drainAutopilot();
    assert.deepEqual(launches, ["compass/crawler-google-places"]);
    const [standard, enabled, disabledChannel] = tasks;
    assert.equal(await standard!.t.actorRuns.count(), 0);
    assert.equal(await enabled!.t.actorRuns.count(), 1);
    assert.equal(await disabledChannel!.t.actorRuns.count(), 0);
    const events = await enabled!.t.campaignEvents.list();
    const maps = events.filter((event) => event.type === "prospect_started" && JSON.parse(event.payload).channel === "maps");
    assert.deepEqual(maps.map((event) => JSON.parse(event.payload).round), [0]);
    for (const task of [standard!, disabledChannel!]) await applyCampaignAction(task.t, task.t.userId, task.id, "stop");

    await runCampaigns();
    await drainAutopilot();
    assert.equal(launches.length, 1);

    await enabled!.recordSearch(1);
    await runCampaigns();
    await drainAutopilot();
    assert.deepEqual(launches, ["compass/crawler-google-places"]);
  } finally {
    for (const { id, t } of tasks) await applyCampaignAction(t, t.userId, id, "stop");
    clearActorCache();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
