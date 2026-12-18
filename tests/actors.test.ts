/**
 * 任务包 #5：动态 actor 工具集。
 * 本地起两个假服务：OpenAI 兼容的假模型（产生 tool_calls）+ 假的采集平台 API（store / acts / builds / runs / datasets）。
 * 不调用任何真实外部服务，不产生费用。
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { eq, sql } from "drizzle-orm";
import { call, createUser, setupDb, teardownDb, schema, userRow, type TestUser } from "./helpers";
import * as chat from "../app/api/chat/route";
import * as actorsRoute from "../app/api/actors/route";
import * as runRoute from "../app/api/actors/runs/[id]/route";
import * as customerById from "../app/api/customers/[id]/route";
import { asSystem, inTenant, tenant } from "../lib/tenancy";
import { describeIssues, schemaToParams, validateInput } from "../lib/actors/schema";
import { clearActorCache } from "../lib/actors/provider";
import { planCall, planChannel, executePlan, pollActorRuns } from "../lib/actors/runs";
import { runTool } from "../lib/tools";
import { matchCustomer, extract } from "../lib/actors/leads";
import { channelById } from "../lib/actors/catalog";

/* ---------------- 假采集平台 ---------------- */

const MAPS_SCHEMA = {
  title: "Maps",
  type: "object",
  schemaVersion: 1,
  properties: {
    searchStringsArray: { title: "Search terms", type: "array", editor: "stringList", description: "What to search", prefill: ["restaurant"] },
    locationQuery: { title: "Location", type: "string", description: "City, country" },
    maxCrawledPlacesPerSearch: { title: "Max places", type: "integer", minimum: 1, maximum: 500 },
    language: { title: "Language", type: "string", enum: ["en", "de", "ar"], default: "en" },
    scrapeContacts: { type: "boolean" },
    maximumLeadsEnrichmentRecords: { type: "integer", minimum: 0 },
  },
  required: ["searchStringsArray", "locationQuery"],
};
const CONTACT_SCHEMA = {
  type: "object",
  properties: {
    startUrls: { type: "array", editor: "requestListSources" },
    proxyConfig: { type: "object" },
    maxRequestsPerStartUrl: { type: "integer" },
    maxDepth: { type: "integer" },
    sameDomain: { type: "boolean" },
    mergeContacts: { type: "boolean" },
  },
  required: ["startUrls"],
};

type FakeActor = { schema: unknown; unit: number; items: unknown[]; status?: string; failStart?: number; deprecated?: boolean };
const ACTORS: Record<string, FakeActor> = {};
function resetActors() {
  for (const k of Object.keys(ACTORS)) delete ACTORS[k];
  ACTORS["compass~crawler-google-places"] = {
    schema: MAPS_SCHEMA,
    unit: 0.004,
    items: [
      { title: "Acme Lighting LLC", website: "https://www.acmelighting.sa/", phone: "+966 11 000 0000", url: "https://maps.google.com/?cid=1", countryCode: "SA", categoryName: "Lighting store" },
      { title: "Desert Lamps", url: "https://maps.google.com/?cid=2", countryCode: "SA" },
    ],
  };
  ACTORS["compass~google-maps-extractor"] = { schema: MAPS_SCHEMA, unit: 0.004, items: [{ title: "Fallback Lights", website: "https://fallbacklights.sa", url: "https://maps.google.com/?cid=3" }] };
  ACTORS["vdrmota~contact-info-scraper"] = {
    schema: CONTACT_SCHEMA,
    unit: 0.003,
    items: [{ originalStartUrl: "https://acmelighting.sa", emails: ["sales@acmelighting.sa", "logo@2x.png"], phones: [] }],
  };
  ACTORS["someone~empty-actor"] = { schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }, unit: 0.01, items: [] };
  ACTORS["someone~slow-actor"] = { schema: { type: "object", properties: { q: { type: "string" } } }, unit: 0.01, items: [{ companyName: "Slow Trading GmbH", website: "https://client096.test", email: "info@client096.test" }], status: "RUNNING" };
}

type Started = { actor: string; query: URLSearchParams; body: unknown };
let started: Started[] = [];
const runs = new Map<string, { actor: string; status: string; dataset: string }>();

let provider: http.Server;
let ai: http.Server;
let nextTool: { name: string; args: string } | null = null;

function json(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

before(async () => {
  resetActors();
  await setupDb();
  provider = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      assert.equal(req.headers.authorization, "Bearer test-token");
      const url = new URL(req.url ?? "/", "http://x");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] === "store") {
        const q = url.searchParams.get("search") ?? "";
        const items = Object.keys(ACTORS)
          .filter((k) => k.includes(q.split(" ")[0] ?? ""))
          .map((k) => ({ username: k.split("~")[0], name: k.split("~")[1], title: k, description: "fake", stats: { totalUsers30Days: 10 }, currentPricingInfo: { pricingModel: "PRICE_PER_DATASET_ITEM", pricePerUnitUsd: ACTORS[k]!.unit, unitName: "result" } }));
        return json(res, 200, { data: { items } });
      }
      if (parts[0] === "acts" && parts.length === 2) {
        const a = ACTORS[parts[1]!];
        if (!a) return json(res, 404, { error: { type: "record-not-found", message: "Actor was not found" } });
        return json(res, 200, { data: { username: parts[1]!.split("~")[0], name: parts[1]!.split("~")[1], title: parts[1], isDeprecated: Boolean(a.deprecated), taggedBuilds: { latest: { buildId: `b-${parts[1]}` } }, pricingInfos: [{ pricingModel: "PRICE_PER_DATASET_ITEM", pricePerUnitUsd: a.unit, unitName: "result" }] } });
      }
      if (parts[0] === "actor-builds") {
        const a = ACTORS[parts[1]!.slice(2)];
        return json(res, 200, { data: { inputSchema: JSON.stringify(a?.schema ?? {}) } });
      }
      if (parts[0] === "acts" && parts[2] === "runs" && req.method === "POST") {
        const a = ACTORS[parts[1]!];
        if (!a) return json(res, 404, { error: { type: "record-not-found" } });
        if (a.failStart) return json(res, a.failStart, { error: { type: "internal", message: "boom" } });
        const id = `run-${started.length + 1}-${Math.random().toString(36).slice(2, 7)}`;
        started.push({ actor: parts[1]!, query: url.searchParams, body: JSON.parse(raw || "{}") as unknown });
        const status = a.status ?? "SUCCEEDED";
        runs.set(id, { actor: parts[1]!, status, dataset: `ds-${id}` });
        return json(res, 201, { data: { id, status, defaultDatasetId: `ds-${id}`, usageTotalUsd: status === "SUCCEEDED" ? 0.01 : null } });
      }
      if (parts[0] === "actor-runs") {
        const r = runs.get(parts[1]!);
        if (!r) return json(res, 404, {});
        return json(res, 200, { data: { id: parts[1], status: r.status, defaultDatasetId: r.dataset, usageTotalUsd: r.status === "SUCCEEDED" ? 0.02 : null } });
      }
      if (parts[0] === "datasets") {
        const id = parts[1]!.replace(/^ds-/, "");
        const r = runs.get(id);
        return json(res, 200, r ? ACTORS[r.actor]?.items ?? [] : []);
      }
      json(res, 404, {});
    });
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  process.env.APIFY_API_BASE = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  process.env.APIFY_TOKEN = "test-token";
  process.env.ACTOR_WAIT_SECS = "0";

  ai = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msgs = (JSON.parse(body) as { messages: { role: string; content: string }[] }).messages;
      const last = msgs[msgs.length - 1]!;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (last.role === "user" && nextTool) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_m", function: { name: nextTool.name, arguments: nextTool.args } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else {
        send({ choices: [{ delta: { content: "好的" } }] });
        send({ choices: [{ delta: {}, finish_reason: "stop" }] });
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => ai.listen(0, "127.0.0.1", r));
  process.env.AI_BASE_URL = `http://127.0.0.1:${(ai.address() as AddressInfo).port}`;
  process.env.AI_API_KEY = "test-key";
  process.env.TOOL_CONFIRM_TIMEOUT_MS = "3000";
});

after(async () => {
  provider.close();
  ai.close();
  await teardownDb();
});

beforeEach(() => {
  started = [];
  resetActors();
  clearActorCache();
  delete process.env.ACTOR_MAX_USD_PER_DAY;
  delete process.env.ACTOR_MAX_USD_PER_CALL;
  delete process.env.ACTOR_CREDITS_PER_USD;
  delete process.env.ACTOR_MAX_CONCURRENT;
});

type Ev = Record<string, unknown> & { type: string };
async function chatStream(u: TestUser, message: string, onEvent: (ev: Ev) => Promise<void> | void, deepMode: boolean) {
  const res = await chat.POST(
    new Request("http://client099.test/api/chat", {
      method: "POST",
      headers: { cookie: u.cookie, "content-type": "application/json" },
      body: JSON.stringify({ message, deepMode }),
    }),
  );
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const events: Ev[] = [];
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const ev = JSON.parse(buf.slice(0, i).replace(/^data: /, "")) as Ev;
      buf = buf.slice(i + 2);
      events.push(ev);
      await onEvent(ev);
    }
  }
  return events;
}
const confirm = (u: TestUser, callId: string, approved: boolean) =>
  chat.POST(new Request("http://client099.test/api/chat", { method: "POST", headers: { cookie: u.cookie, "content-type": "application/json" }, body: JSON.stringify({ toolConfirm: callId, approved }) }));

const customersOf = (uid: string) => asSystem((tx) => tx.select().from(schema.customers).where(eq(schema.customers.userId, uid)));
const runsOf = (uid: string) => asSystem((tx) => tx.select().from(schema.actorRuns).where(eq(schema.actorRuns.userId, uid)));
const sourcesOf = (uid: string) => asSystem((tx) => tx.select().from(schema.leadSources).where(eq(schema.leadSources.userId, uid)));

const VALID_MAPS = { searchStringsArray: ["lighting"], locationQuery: "Riyadh, Saudi Arabia", maxCrawledPlacesPerSearch: 5 };

/* ---------------- schema 校验 ---------------- */

test("schema 校验：漏必填 / 类型错 / 越界 / 枚举 / 编造字段 → 逐条可读错误", () => {
  const v = validateInput(MAPS_SCHEMA, { searchStringsArray: "lighting", maxCrawledPlacesPerSearch: 9999, language: "zh", maxPlaces: 3 });
  assert.equal(v.ok, false);
  const msg = describeIssues(v.ok ? [] : v.issues);
  assert.match(msg, /locationQuery：必填字段缺失（字符串/);
  assert.match(msg, /searchStringsArray：应为数组，收到字符串/);
  assert.match(msg, /maxCrawledPlacesPerSearch：不能大于 500/);
  assert.match(msg, /language：只能取 "en", "de", "ar"/);
  assert.match(msg, /maxPlaces：不是该 actor 的字段/);
  assert.ok(validateInput(MAPS_SCHEMA, VALID_MAPS).ok);
  // URL 列表编辑器
  const u = validateInput(CONTACT_SCHEMA, { startUrls: ["not a url"] });
  assert.equal(u.ok, false);
  assert.match(describeIssues(u.ok ? [] : u.issues), /startUrls\[0\]：应为 \{"url":"https:\/\/…"\}/);
});

test("schema → 函数参数提示：必填在前、带示例与枚举", () => {
  const { parameters, fields } = schemaToParams(MAPS_SCHEMA);
  assert.deepEqual((parameters as { required: string[] }).required, ["searchStringsArray", "locationQuery"]);
  assert.equal(fields[0]!.name, "searchStringsArray");
  assert.match(fields[0]!.type, /字符串数组，例如 \["restaurant"\]/);
  assert.deepEqual(fields.find((f) => f.name === "language")?.enum, ["en", "de", "ar"]);
});

test("call_actor 参数非法：不弹确认、不启动，返回可读错误让模型修正（不是 500）", async () => {
  const u = await createUser();
  nextTool = { name: "call_actor", args: JSON.stringify({ actorId: "compass/crawler-google-places", input: { searchStringsArray: ["lighting"], maxCrawledPlacesPerSearch: "5" } }) };
  const evs = await chatStream(u, "找客户", () => {}, true);
  assert.ok(!evs.some((e) => e.type === "confirm_tool"), "非法参数不应打扰用户确认");
  const r = evs.find((e) => e.type === "tool_result")!;
  assert.equal(r.ok, false);
  assert.match(String(r.error), /locationQuery：必填字段缺失/);
  assert.match(String(r.error), /maxCrawledPlacesPerSearch：应为整数，收到字符串/);
  assert.equal(started.length, 0);
  assert.equal((await runsOf(u.id)).length, 0);
  assert.ok(evs.some((e) => e.type === "done"));
});

test("未知 actor / 格式错误的 actorId → 可读错误", async () => {
  const u = await createUser();
  const a = await runTool("fetch_actor_details", JSON.stringify({ actorId: "nobody/nothing" }), { userId: u.id, conversationId: "c" });
  assert.equal(a.ok, false);
  assert.match(String(a.error), /找不到这个 actor/);
  const b = await planCall(u.id, { actorId: "../etc", input: {} });
  assert.equal(b.ok, false);
  assert.match(b.ok ? "" : b.error, /格式不对/);
});

/* ---------------- 付费采集：深度模式开着直接扣费执行，不弹确认（0052） ---------------- */

test("深度模式没开：付费采集不执行、不扣钱，返回“请打开深度模式”", async () => {
  const u = await createUser();
  nextTool = { name: "call_actor", args: JSON.stringify({ actorId: "compass/crawler-google-places", input: VALID_MAPS, budgetUsd: 0.5 }) };
  const evs = await chatStream(u, "找客户", () => {}, false);
  const r = evs.find((e) => e.type === "tool_result")!;
  assert.equal(r.ok, false);
  assert.match(String(r.error), /深度模式/);
  assert.equal(started.length, 0);
  assert.equal((await runsOf(u.id)).length, 0);
});

test("call_actor：深度模式开着直接执行（不弹确认），带花费上限，线索带来源入库", async () => {
  const u = await createUser();
  nextTool = { name: "call_actor", args: JSON.stringify({ actorId: "compass/crawler-google-places", input: VALID_MAPS, budgetUsd: 0.5 }) };

  const evs = await chatStream(u, "找客户", () => {}, true);
  assert.ok(!evs.some((e) => e.type === "confirm_tool"), "付费工具不应弹确认框，直接扣费");

  const r = evs.find((e) => e.type === "tool_result")!;
  assert.equal(r.ok, true, String(r.error));
  assert.equal(started.length, 1);
  assert.equal(started[0]!.query.get("maxTotalChargeUsd"), "0.5");
  assert.equal(started[0]!.query.get("maxItems"), "5");
  assert.deepEqual(started[0]!.body, VALID_MAPS);

  const [run] = await runsOf(u.id);
  assert.equal(run!.status, "SUCCEEDED");
  assert.equal(run!.channel, "maps");
  assert.equal(run!.estimatedUsd, 0.04);
  assert.equal(run!.actualUsd, 0.01);
  assert.equal(run!.itemCount, 2);
  assert.equal(run!.importedAdded, 2);
  assert.ok(run!.callId.startsWith("call_"));
  assert.equal((JSON.parse(run!.rawSample) as unknown[]).length, 2);

  const leads = await customersOf(u.id);
  const acme = leads.find((c) => c.companyName === "Acme Lighting LLC")!;
  assert.equal(acme.source, run!.id);
  assert.equal(acme.channel, "maps");
  assert.equal(acme.sourceUrl, "https://maps.google.com/?cid=1");
  assert.equal(acme.confidence, "high"); // 官网 + 电话 + 数据源公司名 + 结构化渠道
  assert.equal(leads.find((c) => c.companyName === "Desert Lamps")?.confidence, "low");
  const ev = (await sourcesOf(u.id)).find((s) => s.customerId === acme.id)!;
  assert.equal(ev.runId, run!.id);
  assert.equal(ev.actorId, "compass/crawler-google-places");
  assert.equal((JSON.parse(ev.evidence) as { title: string }).title, "Acme Lighting LLC");
});

test("run_channel：深度模式开着直接执行；默认数据源挂了自动换备用（同一预算）", async () => {
  const u = await createUser();
  ACTORS["compass~crawler-google-places"]!.failStart = 500;
  nextTool = { name: "run_channel", args: JSON.stringify({ channel: "maps", keywords: ["lamp"], location: "Jeddah", limit: 3, budgetUsd: 0.3 }) };
  const evs = await chatStream(u, "找客户", () => {}, true);
  assert.ok(!evs.some((e) => e.type === "confirm_tool"), "付费工具不应弹确认框");
  const r = evs.find((e) => e.type === "tool_result")!;
  assert.equal(r.ok, true, String(r.error));
  const rows = await runsOf(u.id);
  const failed = rows.find((x) => x.status === "START_FAILED")!;
  const ok = rows.find((x) => x.status === "SUCCEEDED")!;
  assert.equal(failed.actorId, "compass/crawler-google-places");
  assert.equal(failed.actualUsd, 0);
  assert.equal(ok.actorId, "compass/google-maps-extractor");
  assert.equal(ok.fallbackOf, failed.id);
  assert.equal(ok.budgetUsd, 0.5);
  assert.deepEqual((await customersOf(u.id)).map((c) => c.companyName), ["Fallback Lights"]);
});

/* ---------------- 成本与频控 ---------------- */

test("预算：超过单次上限 / 预估超预算 / 24h 额度不足 / 积分不足 → 提示可执行的降级方案", async () => {
  const u = await createUser(10);
  const over = await planCall(u.id, { actorId: "compass/crawler-google-places", input: VALID_MAPS, budgetUsd: 5 });
  assert.equal(over.ok, false);
  assert.match(over.ok ? "" : over.error, /超过单次上限 \$2/);

  const tooSmall = await planCall(u.id, { actorId: "compass/crawler-google-places", input: { ...VALID_MAPS, maxCrawledPlacesPerSearch: 400 }, budgetUsd: 0.5 });
  assert.equal(tooSmall.ok, false);
  assert.match(tooSmall.ok ? "" : tooSmall.error, /预估花费 \$0\.82.*超过预算 \$0\.5/);

  process.env.ACTOR_MAX_USD_PER_DAY = "1";
  await tenant(u.id).actorRuns.insert({ id: crypto.randomUUID(), actorId: "x/y", status: "SUCCEEDED", budgetUsd: 1, actualUsd: 0.9, createdAt: new Date() });
  const day = await planCall(u.id, { actorId: "compass/crawler-google-places", input: VALID_MAPS, budgetUsd: 0.5 });
  assert.equal(day.ok, false);
  assert.match(day.ok ? "" : day.error, /剩余 \$0\.1.*低于平台单次至少 \$0\.50/);
  delete process.env.ACTOR_MAX_USD_PER_DAY;

  process.env.ACTOR_CREDITS_PER_USD = "100";
  const credits = await planCall(u.id, { actorId: "compass/crawler-google-places", input: VALID_MAPS, budgetUsd: 0.5 });
  assert.equal(credits.ok, false);
  assert.match(credits.ok ? "" : credits.error, /积分不足.*预扣 50 积分，你还有 10.*充值/);
  assert.equal(started.length, 0);
});

test("积分折算：启动时预扣，结束按实际花费退回多余部分", async () => {
  process.env.ACTOR_CREDITS_PER_USD = "100";
  const u = await createUser(100);
  const plan = await planCall(u.id, { actorId: "compass/crawler-google-places", input: VALID_MAPS, budgetUsd: 0.5 });
  assert.ok(plan.ok);
  const r = await executePlan(u.id, plan.data, { origin: "manual", waitSecs: 0 });
  assert.ok(r.ok);
  // 预扣 50，实际 $0.01 → 1 积分，退回 49
  assert.equal((await userRow(u.id))!.credits, 99);
});

test("并发：同一用户同时启动多个，超过并发/额度的被拒绝（行锁串行化）", async () => {
  process.env.ACTOR_MAX_USD_PER_DAY = "1";
  const u = await createUser();
  ACTORS["someone~slow-actor"]!.status = "RUNNING";
  const plans = await Promise.all([0, 1, 2, 3].map((i) => planCall(u.id, { actorId: "someone/slow-actor", input: { q: `x${i}` }, budgetUsd: 0.4 })));
  assert.ok(plans.every((p) => p.ok));
  const results = await Promise.all(plans.map((p) => (p.ok ? executePlan(u.id, p.data, { origin: "manual", waitSecs: 0 }) : Promise.resolve(p))));
  const okCount = results.filter((r) => r.ok).length;
  assert.equal(okCount, 2, "每日 $1、单次 $0.4：最多两个能启动");
  assert.equal(started.length, 2);
});

test("相同参数 24 小时内不重复花钱（force 才重采）；没有结果如实返回空", async () => {
  const u = await createUser();
  const first = await planCall(u.id, { actorId: "someone/empty-actor", input: { q: "nothing" }, budgetUsd: 0.1 });
  assert.ok(first.ok);
  const r = await executePlan(u.id, first.data, { origin: "manual", waitSecs: 0 });
  assert.ok(r.ok);
  assert.equal(r.data.items, 0);
  assert.match(r.data.note, /没有返回任何结果.*不要编造/);
  assert.equal((await customersOf(u.id)).length, 0);

  const again = await planCall(u.id, { actorId: "someone/empty-actor", input: { q: "nothing" }, budgetUsd: 0.1 });
  assert.equal(again.ok, false);
  assert.match(again.ok ? "" : again.error, /已用相同参数跑过/);
  assert.ok((await planCall(u.id, { actorId: "someone/empty-actor", input: { q: "nothing" }, budgetUsd: 0.1, force: true })).ok);
});

/* ---------------- 来源、合并、去重 ---------------- */

test("0109 actor 显示成功但数据集只有升级限制提示，应记失败而非成功取到一条", async () => {
  const u = await createUser();
  ACTORS["someone~empty-actor"]!.items = [{ _upgradeRequired: true, _message: "Free plan limited to 10 runs. Upgrade your Apify plan." }];
  const plan = await planCall(u.id, { actorId: "someone/empty-actor", input: { q: "subscription-limit" }, budgetUsd: 0.5 });
  assert.ok(plan.ok);
  const result = await executePlan(u.id, plan.data, { origin: "manual", waitSecs: 0 });
  assert.ok(result.ok);
  const row = (await runsOf(u.id)).find((r) => r.id === result.data.runId)!;
  assert.equal(row.status, "FAILED");
  assert.equal(row.itemCount, 0);
  assert.match(row.error, /订阅|次数限制/);
  assert.match(row.rawSample, /_upgradeRequired/);
  assert.equal((await customersOf(u.id)).length, 0);
});

test("多渠道命中同一公司：合并到一条客户，保留最强证据，标记多渠道", async () => {
  const u = await createUser();
  const maps = await planChannel(u.id, { channel: "maps", params: { keywords: ["lighting"], location: "Riyadh", limit: 5 }, budgetUsd: 0.2 });
  assert.ok(maps.ok);
  assert.ok((await executePlan(u.id, maps.data, { origin: "manual", waitSecs: 0 })).ok);
  const contacts = await planChannel(u.id, { channel: "contacts", params: { urls: ["https://acmelighting.sa"] }, budgetUsd: 0.2 });
  assert.ok(contacts.ok, contacts.ok ? "" : contacts.error);
  assert.ok((await executePlan(u.id, contacts.data, { origin: "manual", waitSecs: 0 })).ok);

  const leads = await customersOf(u.id);
  assert.equal(leads.length, 2, "官网域名相同 → 合并，不新增");
  const acme = leads.find((c) => c.companyName === "Acme Lighting LLC")!;
  assert.equal(acme.email, "sales@acmelighting.sa", "空字段被补上；logo@2x.png 这类不是邮箱的被过滤");
  assert.equal(acme.phone, "+966 11 000 0000", "已有字段不被覆盖");
  assert.ok((JSON.parse(acme.tags) as string[]).includes("多渠道命中"));
  assert.equal(acme.confidence, "high");
  const ev = (await sourcesOf(u.id)).filter((s) => s.customerId === acme.id);
  assert.deepEqual(ev.map((e) => e.channel).sort(), ["contacts", "maps"]);
  const contactEv = ev.find((e) => e.channel === "contacts")!;
  assert.ok((JSON.parse(contactEv.evidence) as { _confidenceReasons: string[] })._confidenceReasons.includes("邮箱与官网同域"));
});

test("去重：邮箱域名 == 官网域名 视为同一公司；免费邮箱不算", () => {
  const base = { emailIssue: "", issueAddress: "", userId: "u", stage: "新线索", source: "", notes: "", updatedAt: new Date(), altEmails: "[]", altWebsites: "[]", channel: "", sourceUrl: "", confidence: "", tags: "[]", fitScore: null, fitReason: "", qualified: null, lastSeenAt: null, phone: "", whatsapp: "", qualifiedBy: "", country: "", timezone: "", contactName: "", replyIntent: "", lastContactAt: null, managed: false, ownerCompanyId: "", ownedAt: null, touchedBy: "[]", emailConfidence: "", emailConfirmedAt: null, language: "" };
  const all = [
    { ...base, id: "a", companyName: "Acme", website: "https://www.acme-tools.de", email: "" },
    { ...base, id: "b", companyName: "Gmail Guy", website: "", email: "boss@gmail.com" },
  ];
  const ch = channelById("contacts")!;
  const [cand] = extract(ch, { url: "https://directory.example.org/acme", email: "info@acme-tools.de", companyName: "ACME Tools GmbH" });
  assert.equal(matchCustomer(all, cand!)?.id, "a");
  const [other] = extract(ch, { companyName: "Another", email: "x@gmail.com" });
  assert.equal(matchCustomer(all, other!), undefined);
});

/* ---------------- 跨租户隔离 ---------------- */

test("跨租户：B 拿不到 A 的采集运行、原始数据、证据和线索", async () => {
  const a = await createUser();
  const b = await createUser();
  const plan = await planCall(a.id, { actorId: "compass/crawler-google-places", input: VALID_MAPS, budgetUsd: 0.2 });
  assert.ok(plan.ok);
  const r = await executePlan(a.id, plan.data, { origin: "manual", waitSecs: 0 });
  assert.ok(r.ok);
  const runId = r.data.runId;
  const lead = (await customersOf(a.id))[0]!;

  // A 自己能看到
  const mine = await call(runRoute.GET, "GET", `/api/actors/runs/${runId}`, { cookie: a.cookie, params: { id: runId } });
  assert.equal(mine.status, 200);
  assert.equal((mine.json.leads as unknown[]).length, 2);
  assert.equal(((mine.json.run as { rawSample: unknown[] }).rawSample).length, 2);
  assert.doesNotMatch(JSON.stringify(mine.json), /apify/i, "客户端拿到的数据不出现供应商名称");

  // B：接口 404、列表为空、AI 工具也拿不到
  assert.equal((await call(runRoute.GET, "GET", `/api/actors/runs/${runId}`, { cookie: b.cookie, params: { id: runId } })).status, 404);
  assert.equal((await call(runRoute.POST, "POST", `/api/actors/runs/${runId}`, { cookie: b.cookie, params: { id: runId } })).status, 404);
  const dash = await call(actorsRoute.GET, "GET", "/api/actors", { cookie: b.cookie });
  assert.equal(dash.status, 200);
  assert.deepEqual(dash.json.runs, []);
  assert.equal((dash.json.usage as { used24h: number }).used24h, 0);
  const tool = await runTool("get_actor_run", JSON.stringify({ runId }), { userId: b.id, conversationId: "c" });
  assert.equal(tool.ok, false);
  assert.equal((await call(customerById.GET, "GET", `/api/customers/${lead.id}`, { cookie: b.cookie, params: { id: lead.id } })).status, 404);

  // 数据库层（RLS）：B 的租户事务里不带 where 直接查，也是 0 行
  const raw = await inTenant(b.id, async (tx) => ({
    runs: await tx.select({ n: sql<number>`count(*)::int` }).from(schema.actorRuns),
    sources: await tx.select({ n: sql<number>`count(*)::int` }).from(schema.leadSources),
  }));
  assert.deepEqual(raw.runs, [{ n: 0 }]);
  assert.deepEqual(raw.sources, [{ n: 0 }]);

  // A 的客户详情带来源证据
  const detail = await call(customerById.GET, "GET", `/api/customers/${lead.id}`, { cookie: a.cookie, params: { id: lead.id } });
  const sources = detail.json.sources as { runId: string; actor: string; runInput: unknown }[];
  assert.equal(sources[0]!.runId, runId);
  assert.deepEqual(sources[0]!.runInput, VALID_MAPS);
});

test("我的 actor：填 id 加入目录（先校验存在）；重复 409；别人删不掉", async () => {
  const a = await createUser();
  const b = await createUser();
  const bad = await call(actorsRoute.POST, "POST", "/api/actors", { cookie: a.cookie, body: { action: "add_actor", actorId: "nobody/missing" } });
  assert.equal(bad.status, 404);
  const ok = await call(actorsRoute.POST, "POST", "/api/actors", { cookie: a.cookie, body: { action: "add_actor", actorId: "someone/slow-actor", channel: "customs", inputTemplate: { q: "lighting" } } });
  assert.equal(ok.status, 200);
  assert.equal((await call(actorsRoute.POST, "POST", "/api/actors", { cookie: a.cookie, body: { action: "add_actor", actorId: "someone~slow-actor" } })).status, 409);
  const id = (ok.json.actor as { id: string }).id;
  assert.equal((await call(actorsRoute.POST, "POST", "/api/actors", { cookie: b.cookie, body: { action: "remove_actor", id } })).status, 404);

  // 模板作为默认值；渠道标签（海关线索）跟着走；运行中的任务由 worker 轮询完成导入
  const plan = await planCall(a.id, { actorId: "someone/slow-actor", input: {}, budgetUsd: 0.1 });
  assert.ok(plan.ok, plan.ok ? "" : plan.error);
  assert.deepEqual(plan.data.input, { q: "lighting" });
  const r = await executePlan(a.id, plan.data, { origin: "manual", waitSecs: 0 });
  assert.ok(r.ok);
  assert.equal(r.data.finished, false);
  for (const v of runs.values()) v.status = "SUCCEEDED";
  assert.ok((await pollActorRuns()) >= 1);
  const lead = (await customersOf(a.id)).find((c) => c.companyName === "Slow Trading GmbH")!;
  assert.ok((JSON.parse(lead.tags) as string[]).includes("海关线索"));
  assert.equal(lead.confidence, "high");
});

test("search_actors / list_channels：只读，返回目录、推荐与预算余量", async () => {
  const u = await createUser();
  const s = await runTool("search_actors", JSON.stringify({ query: "compass" }), { userId: u.id, conversationId: "c" });
  assert.equal(s.ok, true);
  const actors = (s.data as { actors: { actorId: string; requiredFields: string[] }[] }).actors;
  assert.ok(actors.some((a) => a.actorId === "compass/crawler-google-places" && a.requiredFields.some((f) => f.startsWith("searchStringsArray"))));
  const l = await runTool("list_channels", JSON.stringify({ buyerType: "照明进口商" }), { userId: u.id, conversationId: "c" });
  const d = l.data as { recommended: { channel: string }[]; channels: { id: string }[]; budget: { perDayUsd: number } };
  assert.ok(d.channels.length >= 7);
  assert.equal(d.recommended[0]!.channel, "linkedin");
  assert.ok(d.recommended.some((x) => x.channel === "maps"));
  assert.equal(d.budget.perDayUsd, 10);
  assert.equal(started.length, 0);
});
