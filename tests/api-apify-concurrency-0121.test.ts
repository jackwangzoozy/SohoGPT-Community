/**
 * 0121 高优先级：Apify 并发账必须「一次 run 只占一个名额」。
 *
 * 漏洞形态（Codex 2026-11-29 审查）：
 *   claimAccount 里 `active` 只数 `expiresAt > now` 的租约，
 *   但 Apify 去重用的 `resources` 取的是**所有** reserved/unknown 租约的 resourceId。
 *   于是一个 RUNNING 的 run，只要它的租约过期了：
 *     - 租约侧：过期 → 不计入 active；
 *     - run 侧：resourceId 在 resources 里 → 也被跳过；
 *   同一份占用被数成 0，maxConcurrency=1 时仍然放行第二个 run。
 *
 * 数据走真实业务入口：`executePlan()` 自己 INSERT actor_runs、绑定 apiAccountId，
 * 并把租约与平台 run id 绑在一起；这里只把那条租约的 expiresAt 拨到过去模拟时间流逝。
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { createUser, setupDb, teardownDb, schema } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { createAccount, updateAccount, listAccounts } from "../lib/api-center/accounts";

process.env.ACTOR_QUEUE_WAIT_SECS = "0";
process.env.SOHOGPT_APIFY_MAX_CONCURRENCY = "10";

type RunsMod = typeof import("../lib/actors/runs");
let runs: RunsMod;
let server: http.Server;
let accountId = "";
let userId = "";
const posts: string[] = [];
let seq = 0;

before(async () => {
  await setupDb();
  delete process.env.APIFY_TOKEN;
  delete process.env.APIFY_API_TOKEN;

  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/users/me/limits") {
      return send(200, { data: { current: { monthlyUsageUsd: 0.1 }, limits: { maxMonthlyUsageUsd: 10 } } });
    }
    if (req.method === "POST" && url.pathname.endsWith("/runs")) {
      seq += 1;
      posts.push(url.pathname);
      // RUNNING（非终态）：租约会绑上 resourceId，且不会被马上结算掉
      return send(201, { data: { id: `run-${seq}`, status: "RUNNING", defaultDatasetId: `ds-${seq}`, usageTotalUsd: 0 } });
    }
    send(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.APIFY_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  runs = await import("../lib/actors/runs");
});

after(async () => {
  server?.close();
  await teardownDb();
});

beforeEach(async () => {
  posts.length = 0;
  seq = 0;
  await asSystem(async (tx) => {
    await tx.delete(schema.apiAccountLeases);
    await tx.delete(schema.apiUsageLedger);
    await tx.delete(schema.actorRuns);
    await tx.delete(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.providerId, "apify"));
  });
  const created = await createAccount({
    providerId: "apify", name: `apify-conc-${crypto.randomUUID()}`, apiKey: `key-${crypto.randomUUID()}`,
    priority: 1, quotaTotal: null, maxConcurrency: 1, verifyNow: false,
  });
  accountId = created.id;
  userId = (await createUser(1000)).id;
});

/**
 * 真实业务入口。先试 planCall（会读 store 拿 schema/单价）；
 * 假平台没有 store 端点时退回「只走 executePlan」——执行与落库仍然全部由业务代码完成，
 * 这里只是省掉预检。
 */
async function startViaBusiness() {
  const plan = await runs.planCall(userId, {
    actorId: "compass/crawler-google-places",
    input: { searchStringsArray: ["pet bowl"], locationQuery: "New York, USA", maxCrawledPlacesPerSearch: 1 },
    budgetUsd: 0.05,
  }).catch(() => null);
  if (plan && plan.ok) return runs.executePlan(userId, plan.data, { origin: "manual", waitSecs: 0 });
  const fallback = {
    actorId: "compass/crawler-google-places",
    channel: { id: "maps", label: "地图" },
    input: { searchStringsArray: ["pet bowl"], locationQuery: "New York, USA" },
    params: null, budgetUsd: 0.05, estimatedUsd: 0.01, basis: "", items: 1,
    pricingNote: "", credits: 0, used24h: 0, warnings: [],
  };
  return runs.executePlan(userId, fallback as unknown as Parameters<RunsMod["executePlan"]>[1], { origin: "manual", waitSecs: 0 });
}

async function runningRun() {
  const rows = await asSystem((tx) => tx.select().from(schema.actorRuns));
  assert.equal(rows.length, 1, `actor_runs 应该只有一行，实际 ${rows.length}`);
  assert.equal(rows[0]!.status, "RUNNING");
  assert.ok(rows[0]!.apiAccountId, "run 必须绑定创建它的账户");
  return rows[0]!;
}

/** 模拟「时间流逝」：只拨租约的 expiresAt，不动 run 数据 */
async function expireLeaseOf(providerRunId: string) {
  const rows = await asSystem((tx) =>
    tx.update(schema.apiAccountLeases)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.apiAccountLeases.resourceId, providerRunId))
      .returning({ id: schema.apiAccountLeases.id }),
  );
  assert.ok(rows.length > 0, `run ${providerRunId} 没有绑定到任何租约（这个用例测不到目标分支）`);
}

test("0121 绑定资源且租约过期、actor 仍 RUNNING：maxConcurrency=1 必须拦住第二个 run", async () => {
  const first = await startViaBusiness();
  assert.equal(first.ok, true, `第一次启动应该成功：${first.ok ? "" : first.error}`);
  const run = await runningRun();
  assert.equal(posts.length, 1);
  await expireLeaseOf(run.providerRunId || "run-1");

  const second = await startViaBusiness();
  assert.equal(second.ok, false, `放行了第二个 run（平台收到 ${posts.length} 次启动），并发账把同一份占用数成了 0`);
  assert.equal(posts.length, 1, "被拦住时不应该再发启动请求");
});

test("0121 同一时间只数一次：maxConcurrency=2 时第二个 run 可以起，不会被重复计数挡住", async () => {
  await updateAccount(accountId, { maxConcurrency: 2 });
  const first = await startViaBusiness();
  assert.equal(first.ok, true, `第一次启动应该成功：${first.ok ? "" : first.error}`);
  const run = await runningRun();
  await expireLeaseOf(run.providerRunId || "run-1");

  const second = await startViaBusiness();
  assert.equal(second.ok, true, `同一条 RUNNING run 被数了两次，把第二个 run 挡在门外：${second.ok ? "" : second.error}`);
  assert.equal(posts.length, 2);

  const accounts = await listAccounts("apify");
  assert.equal(accounts.find((a) => a.id === accountId)?.status, "active", "并发满不是账户故障，不能改状态");
});
