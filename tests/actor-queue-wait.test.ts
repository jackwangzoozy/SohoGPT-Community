/**
 * 采集 run 的**真实排队时间**（专项核验 2026-11-30，第 3 条）
 *
 * 之前的问题：`executePlan()` 并发满时会进等待循环（最多 ACTOR_QUEUE_WAIT_SECS），
 * 但 run 行是**等完之后**才插库的，`created_at` 已经是「拿到名额」的时刻 ——
 * 于是「这次排了多久」在库里没有痕迹，只能拿平台响应耗时冒充（那是两回事）。
 *
 * 0060 加了 `actor_runs.queued_at`：
 *   非空 = 确实排过队，值为开始排队的时刻，时长 = created_at − queued_at
 *   为空 = 没排队（或历史数据，统计时算未知，不猜）
 *
 * 这个文件把三件事钉死：没排队不写假数据、排了队能算出真实时长、排队超时不留半条 run。
 * 假平台只回 JSON，不产生真实调用与费用。
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { createUser, schema, setupDb, teardownDb, type TestUser } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { clearActorCache } from "../lib/actors/provider";
import { executePlan, planCall, type Plan } from "../lib/actors/runs";

const ACTOR = "someone/queue-actor";
const SCHEMA = { type: "object", properties: { q: { type: "string" }, maxItems: { type: "integer" } }, required: [] };

let provider: http.Server;
const started: string[] = [];

before(async () => {
  await setupDb();
  provider = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] === "acts" && parts.length === 2) {
        return send(200, {
          data: {
            username: "someone",
            name: "queue-actor",
            title: "Queue Actor",
            isDeprecated: false,
            taggedBuilds: { latest: { buildId: "b-queue" } },
            pricingInfos: [{ pricingModel: "PRICE_PER_DATASET_ITEM", pricePerUnitUsd: 0.01, unitName: "result" }],
          },
        });
      }
      if (parts[0] === "actor-builds") return send(200, { data: { inputSchema: JSON.stringify(SCHEMA) } });
      if (parts[0] === "acts" && parts[2] === "runs" && req.method === "POST") {
        const id = `run-${started.length + 1}`;
        started.push(id);
        return send(201, { data: { id, status: "SUCCEEDED", defaultDatasetId: `ds-${id}`, usageTotalUsd: 0.01 } });
      }
      if (parts[0] === "actor-runs") return send(200, { data: { id: parts[1], status: "SUCCEEDED", defaultDatasetId: `ds-${parts[1]}`, usageTotalUsd: 0.01 } });
      if (parts[0] === "datasets") return send(200, []);
      return send(404, { error: { type: "record-not-found" } });
    });
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  process.env.APIFY_API_BASE = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  process.env.APIFY_API_TOKEN = "test-token";
  process.env.ACTOR_WAIT_SECS = "0";
  process.env.ACTOR_MAX_CONCURRENT = "1"; // 单租户只允许 1 个并发：第二个必然要排队
  clearActorCache();
});

after(async () => {
  await new Promise<void>((r) => provider.close(() => r()));
  delete process.env.APIFY_API_BASE;
  delete process.env.APIFY_API_TOKEN;
  delete process.env.ACTOR_WAIT_SECS;
  delete process.env.ACTOR_MAX_CONCURRENT;
  delete process.env.ACTOR_QUEUE_WAIT_SECS;
  await teardownDb();
});

beforeEach(async () => {
  started.length = 0;
  process.env.ACTOR_QUEUE_WAIT_SECS = "3";
  await asSystem((tx) => tx.delete(schema.actorRuns));
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function plan(u: TestUser): Promise<Plan> {
  const p = await planCall(u.id, { actorId: ACTOR, input: { q: "pets" }, budgetUsd: 0.5 });
  assert.equal(p.ok, true, p.ok ? "" : p.error);
  return p.ok ? p.data : (null as never);
}

/** 占满并发：插一条 ACTIVE 状态的 run，模拟「前面还有活没跑完」 */
async function occupy(u: TestUser) {
  const id = crypto.randomUUID();
  await asSystem((tx) =>
    tx.insert(schema.actorRuns).values({
      id,
      userId: u.id,
      actorId: ACTOR,
      status: "RUNNING",
      budgetUsd: 0.5,
      input: "{}",
      createdAt: new Date(),
    }),
  );
  return id;
}

async function release(id: string) {
  await asSystem((tx) => tx.update(schema.actorRuns).set({ status: "SUCCEEDED", finishedAt: new Date() }).where(eq(schema.actorRuns.id, id)));
}

async function rowOf(runId: string) {
  const [row] = await asSystem((tx) => tx.select().from(schema.actorRuns).where(eq(schema.actorRuns.id, runId)).limit(1));
  return row;
}

test("没排队：queuedAt 为空，不写 0 假装测过", async () => {
  const u = await createUser(1000);
  const p = await plan(u);
  const r = await executePlan(u.id, p, { origin: "manual", waitSecs: 0 });
  assert.equal(r.ok, true, r.ok ? "" : r.error);
  const row = await rowOf(r.ok ? r.data.runId : "");
  assert.ok(row, "run 行应当落库");
  assert.equal(row.queuedAt, null, "一次都没等过就应当是 null（null=没排队/未记录，不是 0 毫秒）");
});

test("排了队：queuedAt 记下开始时刻，排队时长 = createdAt − queuedAt", async () => {
  const u = await createUser(1000);
  const p = await plan(u);
  const occupied = await occupy(u);

  // 不 await：让它先进等待循环，中途把名额放出来
  const pending = executePlan(u.id, p, { origin: "manual", waitSecs: 0 });
  await sleep(1200);
  await release(occupied);
  const r = await pending;
  assert.equal(r.ok, true, r.ok ? "" : r.error);

  const row = await rowOf(r.ok ? r.data.runId : "");
  assert.ok(row?.queuedAt, `排队过的 run 必须记 queuedAt，实际是 ${String(row?.queuedAt)}`);
  const waitMs = row!.createdAt.getTime() - row!.queuedAt!.getTime();
  assert.ok(waitMs >= 800, `排队时长应当接近真实的等待时间，实测 ${waitMs}ms`);
  assert.ok(waitMs <= 5000, `排队时长不该超过等待上限，实测 ${waitMs}ms`);
});

test("排队超时：明确报「已经排队等了 N 秒」，且不留下半条 run", async () => {
  const u = await createUser(1000);
  process.env.ACTOR_QUEUE_WAIT_SECS = "1";
  const p = await plan(u);
  await occupy(u); // 一直占着，不放

  const before = await asSystem((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(schema.actorRuns));
  const r = await executePlan(u.id, p, { origin: "manual", waitSecs: 0 });
  assert.equal(r.ok, false, "并发一直满，等到上限就该明确失败");
  assert.match(r.ok ? "" : r.error, /已经排队等了 1 秒仍没空出来/);

  const afterCount = await asSystem((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(schema.actorRuns));
  assert.equal(Number(afterCount[0]?.n), Number(before[0]?.n), "没启动就不该插 run 行（否则账单与并发都被虚增）");
  assert.deepEqual(started, [], "更不该向平台发起 run");
});

test("排队上限读的是调用时的环境变量，不是模块加载时的快照", async () => {
  const u = await createUser(1000);
  const p = await plan(u);
  await occupy(u);
  process.env.ACTOR_QUEUE_WAIT_SECS = "1";
  const t0 = Date.now();
  const r = await executePlan(u.id, p, { origin: "manual", waitSecs: 0 });
  const spent = Date.now() - t0;
  assert.equal(r.ok, false);
  assert.ok(spent < 2500, `上限设成 1 秒就不该等 30 秒，实测 ${spent}ms`);
});
