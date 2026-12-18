/**
 * 托管「找负责人」的输入必须能在**本地**被 actor 的真实 schema 挡住（专项核验 2026-11-30，第 1 条）
 *
 * 背景：生产那 20 条没写成的线索里，有 13 次停在「找人」这一步，其中 10 次的原因是
 * `输入不符合该 actor 的 schema（1 处）… jobTitles：不是该 actor 的字段`。
 * 这句话是应用自己拼的（`lib/actors/schema.ts` 的 `describeIssues`），
 * 说明请求**根本没发出去**，当然也不是上游 400 —— 但业务侧一直把它当成「平台不好用」。
 *
 * 真正的问题是 `DECISION_MAKERS.build()` 里的字段名跟 build 的 inputSchema 对不上：
 * memo23 的 `linkedin-company-employees-scraper`（buildId k1j7cLy3iGcV2rsPN，47 个字段）
 * 没有 `jobTitles`，对应的字段叫 `targetTitles`。
 *
 * 这个文件守三件事：
 *   1. `build()` 产出的每个字段都必须真实存在于 schema（防止再手滑写错名字）；
 *   2. 拿旧写法（带 jobTitles）去调，必须**本地**就被拒绝，且一个 run 都没启动；
 *   3. 拒绝理由属于「本地 schema 拒绝」这一类，与「账号不满足条件」是两码事，不能混。
 *
 * 假平台只回 schema 与定价，不产生任何真实调用与费用。
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { sql } from "drizzle-orm";
import { createUser, schema, setupDb, teardownDb } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { clearActorCache } from "../lib/actors/provider";
import { planCall } from "../lib/actors/runs";
import { DECISION_MAKERS, PEOPLE_COMPANIES_PER_RUN } from "../lib/actors/catalog";
import { validateInput } from "../lib/actors/schema";

/** 真实 schema 快照（抓取时间 2026-12-01，build k1j7cLy3iGcV2rsPN） */
const SCHEMA = JSON.parse(readFileSync(new URL("./fixtures/memo23-input-schema.json", import.meta.url), "utf8"));

const ACTOR_ID = DECISION_MAKERS.actorId;

/** 记录假平台收到过哪些请求：用来证明「本地拒绝 = 没有发起 run」 */
const requests: { method: string; path: string }[] = [];
let provider: http.Server;

before(async () => {
  await setupDb();
  provider = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      requests.push({ method: req.method ?? "", path: url.pathname });
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] === "acts" && parts.length === 2) {
        return send(200, {
          data: {
            username: "memo23",
            name: "linkedin-company-employees-scraper",
            title: "LinkedIn Company Employees Scraper",
            isDeprecated: false,
            taggedBuilds: { latest: { buildId: SCHEMA.buildId } },
            pricingInfos: [{ pricingModel: "PRICE_PER_DATASET_ITEM", pricePerUnitUsd: 0.004, unitName: "employee" }],
          },
        });
      }
      if (parts[0] === "actor-builds" && parts.length === 2) {
        return send(200, { data: { inputSchema: JSON.stringify(SCHEMA) } });
      }
      // 任何 POST 都是「启动 run」：这一层不该被走到
      if (parts[0] === "acts" && parts[2] === "runs") {
        return send(201, { data: { id: "run-should-not-happen", defaultDatasetId: "d1", status: "READY" } });
      }
      return send(404, { error: { type: "record-not-found", message: "not found" } });
    });
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  process.env.APIFY_API_BASE = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  process.env.APIFY_API_TOKEN = "test-token";
  clearActorCache();
});

after(async () => {
  await new Promise<void>((r) => provider.close(() => r()));
  delete process.env.APIFY_API_BASE;
  delete process.env.APIFY_API_TOKEN;
  await teardownDb();
});

const params = () => ({
  keywords: ["Pet Supplies Plus", "Chewy", "Petco"],
  location: "United States",
  limit: 15,
});

test("build() 的每个字段都必须真实存在于 actor 的 inputSchema", () => {
  const input = DECISION_MAKERS.build(params());
  const allowed = new Set(Object.keys(SCHEMA.properties));
  const unknown = Object.keys(input).filter((k) => !allowed.has(k));
  assert.deepEqual(unknown, [], `这些字段 memo23 不认，发出去必被本地拒绝：${unknown.join(", ")}`);
});

test("build() 产出的输入能通过真实 schema 校验", () => {
  const input = DECISION_MAKERS.build(params());
  const v = validateInput(SCHEMA, input);
  assert.equal(v.ok, true, v.ok ? "" : JSON.stringify(v.issues));
});

test("旧写法带 jobTitles：本地拒绝，且不发起任何 run", async () => {
  const u = await createUser(1000);
  requests.length = 0;

  const input = { ...DECISION_MAKERS.build(params()), jobTitles: ["Buyer", "Purchasing Manager"] };
  const r = await planCall(u.id, { actorId: ACTOR_ID, input, channel: "linkedin", params: params() });

  assert.equal(r.ok, false, "jobTitles 不是该 actor 的字段，必须在本地就被挡下");
  const msg = r.ok ? "" : r.error;
  assert.match(msg, /输入不符合该 actor 的 schema/);
  assert.match(msg, /jobTitles/);
  // 与生产那 10 次一字不差的形状：`- jobTitles：不是该 actor 的字段`
  // （`closest()` 对 jobTitles→targetTitles 判不出近似，所以没有「是否想用 X？」这一句）
  assert.match(msg, /-\s*jobTitles：不是该 actor 的字段/);

  const startedRuns = requests.filter((q) => q.method === "POST" || /\/runs$/.test(q.path));
  assert.deepEqual(startedRuns, [], "本地校验失败时绝不能发起 run（更不该产生上游 400）");

  // 本地拒绝连「一次调用」都不该留下：api_request_attempts 是上游调用台账，
  // 记进去就等于对外宣称「平台返回了 400」，而真实情况是请求根本没发。
  const attempts = await asSystem((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(schema.apiRequestAttempts));
  assert.equal(Number(attempts[0]?.n ?? 0), 0, "本地 schema 拒绝不该写进 api_request_attempts（那会被当成上游失败）");
});

test("按真实 schema 传参：预检通过（这一步才是允许 startRun 的前提）", async () => {
  const u = await createUser(1000);
  requests.length = 0;
  const r = await planCall(u.id, {
    actorId: ACTOR_ID,
    input: DECISION_MAKERS.build(params()),
    channel: "linkedin",
    params: params(),
  });
  assert.equal(r.ok, true, r.ok ? "" : r.error);
});

test("build() 不按公司重复收费：companies 至少能放下 PEOPLE_COMPANIES_PER_RUN 家", () => {
  const many = Array.from({ length: PEOPLE_COMPANIES_PER_RUN + 3 }, (_, i) => `Co ${i}`);
  const input = DECISION_MAKERS.build({ keywords: many, location: "United States", limit: 40 }) as Record<string, unknown>;
  assert.equal((input.companies as string[]).length, PEOPLE_COMPANIES_PER_RUN);
});
