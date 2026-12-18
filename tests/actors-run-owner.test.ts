/**
 * 「启动时账户可换、读结果时钉死创建者」（2026-11-25）。
 *
 * 背景：Apify 的 run / dataset 只归**创建它的账户**。同一个供应商配了两个账户之后，
 * 用 A 起 run、拿 B 去读，平台回 403 `insufficient-permissions` —— 那不是密钥坏了，
 * 是账户不对。11-22 线上就是这么丢掉结果的：轮询时轮换到了另一个账户，
 * 每 10 秒刷一次 403，最后只能把 run 判死（`api_account_id` 无归属的老行更容易踩）。
 *
 * 这份测试用一个「按 run id 认主人」的假平台把四条边界钉死：
 *   1. 用创建者账户读 → 通，且只用创建者那一把 Key；
 *   2. 用别的账户读 → 抛 forbidden，账户状态不动（403 不是密钥问题）；
 *   3. 创建者账户被删 → 直接报「账户已不存在」，**不许**退回轮换（一次请求都不该发）；
 *   4. 老行没记归属 → 第一次读通的账户回填进 `api_account_id`，之后钉死。
 *
 * 另外守一条回归：启动时的账户轮换不能被「钉死」污染 —— 主账号没钱仍然要能换备用号起 run。
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createUser, setupDb, teardownDb } from "./helpers";

/** 假平台的每个 Key 能干什么，测试里随手改 */
const behavior = new Map<string, "ok" | "exhausted">();
/** 记下每一次请求，用来断言「到底用了哪把 Key」「有没有偷偷换账户」 */
const hits: { key: string; method: string; path: string }[] = [];

let server: http.Server;
let P: typeof import("../lib/actors/provider");
let accounts: typeof import("../lib/api-center/accounts");
let runsMod: typeof import("../lib/actors/runs");
let mainId = "";
let backupId = "";
const MAIN = "key-main-0001";
const BACKUP = "key-backup-0002";

/** run / dataset 的 id 里嵌着创建者的 Key：run-key-main-0001、ds-key-main-0001 */
const ownerOf = (id: string, prefix: string) => id.slice(prefix.length);
const forbidden = (res: http.ServerResponse) => {
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { type: "insufficient-permissions", message: "User is not authorized to access this resource" } }));
};
const ok = (res: http.ServerResponse, body: unknown) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

before(async () => {
  await setupDb();
  // 绝不能落到真实环境变量那把 Key 上，否则测试会打到线上
  delete process.env.APIFY_TOKEN;
  delete process.env.APIFY_API_TOKEN;

  server = http.createServer((req, res) => {
    const key = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.push({ key, method: req.method ?? "", path });

    if (path === "/users/me/limits") return ok(res, { data: { current: { monthlyUsageUsd: 0 }, limits: { maxMonthlyUsageUsd: 10 } } });

    if (path.endsWith("/runs") && req.method === "POST") {
      if (behavior.get(key) === "exhausted")
        return res.writeHead(402, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { type: "not-enough-usage", message: "Not enough usage credits" } }));
      return res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { id: `run-${key}`, status: "RUNNING", defaultDatasetId: `ds-${key}`, usageTotalUsd: 0.01 } }));
    }

    // 读运行：只有创建者读得通
    const runMatch = path.match(/^\/actor-runs\/(.+)$/);
    if (runMatch && req.method === "GET") {
      const id = decodeURIComponent(runMatch[1]!);
      if (ownerOf(id, "run-") !== key) return forbidden(res);
      return ok(res, { data: { id, status: "SUCCEEDED", defaultDatasetId: `ds-${key}`, usageTotalUsd: 0.02 } });
    }

    // 读结果集：同样只有创建者读得通
    const dsMatch = path.match(/^\/datasets\/(.+)\/items$/);
    if (dsMatch && req.method === "GET") {
      const id = decodeURIComponent(dsMatch[1]!);
      if (ownerOf(id, "ds-") !== key) return forbidden(res);
      return ok(res, [{ title: "ok" }]);
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { type: "not-found", message: "no route" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.APIFY_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  P = await import("../lib/actors/provider");
  accounts = await import("../lib/api-center/accounts");
  runsMod = await import("../lib/actors/runs");
  const a = await accounts.createAccount({ providerId: "apify", name: "主账号", apiKey: MAIN, priority: 1, verifyNow: false });
  const b = await accounts.createAccount({ providerId: "apify", name: "备用号", apiKey: BACKUP, priority: 2, verifyNow: false });
  mainId = a.id;
  backupId = b.id;
});

after(async () => {
  server?.close();
  await teardownDb();
});

beforeEach(async () => {
  hits.length = 0;
  behavior.clear();
  // 每个用例都从「两个账户都可用」开始：上一个用例把账户改过之后，后面的用例会绕过它、测不到想测的分支
  const { schema } = await import("../lib/db");
  const { asSystem } = await import("../lib/tenancy");
  const { inArray } = await import("drizzle-orm");
  await asSystem((tx) =>
    tx
      .update(schema.apiProviderAccounts)
      .set({ status: "active", health: "healthy", lastError: "", cooldownUntil: null })
      .where(inArray(schema.apiProviderAccounts.id, [mainId, backupId])),
  );
  // 起一个真实 run 拿到 id（不管谁起的，读的时候都用它当「别人的 run」）
});

const statusOf = async (id: string) => (await accounts.listAccounts()).find((r) => r.id === id)?.status ?? "";

test("用创建者账户读运行：通，且只用创建者那一把 Key", async () => {
  const run = await P.getRun(`run-${BACKUP}`, 0, backupId);
  assert.equal(run.status, "SUCCEEDED");
  assert.equal(run.accountId, backupId, "钉死读取时必须回报「就是这个账户读的」");
  const reads = hits.filter((h) => h.path.startsWith("/actor-runs/"));
  assert.deepEqual(reads.map((h) => h.key), [BACKUP], "只许用创建者那把 Key，一次别的都不许发");
});

test("用别的账户读同一个运行：抛 forbidden，账户状态一律不动", async () => {
  // 主账号去读备用号建的 run
  await assert.rejects(() => P.getRun(`run-${BACKUP}`, 0, mainId), /不属于当前采集账户/);
  assert.equal(await statusOf(mainId), "active", "跨账户 403 不是密钥问题，不能把账户标坏");
  assert.equal(await statusOf(backupId), "active");
  const reads = hits.filter((h) => h.path.startsWith("/actor-runs/"));
  assert.deepEqual(reads.map((h) => h.key), [MAIN], "钉死时不许偷偷换账户再试一次");
});

test("创建者账户已被删除：直接报「账户已不存在」，不许退回轮换", async () => {
  const gone = await accounts.createAccount({ providerId: "apify", name: "临时号", apiKey: "key-gone-0003", priority: 9, verifyNow: false });
  // 这个 run 是「临时号」起的，然后把临时号删掉
  await accounts.deleteAccount(gone.id);

  await assert.rejects(() => P.getRun("run-key-gone-0003", 0, gone.id), /已不存在或密钥不可用/);
  // 关键断言：一次请求都没发出去 —— 退回轮换会拿主账号去读，注定 403
  assert.equal(hits.filter((h) => h.path.startsWith("/actor-runs/") || h.path.startsWith("/datasets/")).length, 0, "创建者账户没了就不该再打扰平台");
});

test("读结果集同样是「只让创建者读」", async () => {
  const items = await P.getItems(`ds-${BACKUP}`, 10, backupId);
  assert.deepEqual(items, [{ title: "ok" }]);
  await assert.rejects(() => P.getItems(`ds-${BACKUP}`, 10, mainId), /不属于当前采集账户/);
  const reads = hits.filter((h) => h.path.startsWith("/datasets/"));
  assert.deepEqual(reads.map((h) => h.key), [BACKUP, MAIN], "两次读各用各的账户，绝不互相顶替");
});

test("老行没记归属：第一次读通的账户回填进 api_account_id，之后钉死", async () => {
  const u = await createUser();
  const { tenant } = await import("../lib/tenancy");
  const id = crypto.randomUUID();
  // 11-22 之前建的 run：provider_run_id 有，api_account_id 是空的
  await tenant(u.id).actorRuns.insert({
    id,
    providerRunId: `run-${BACKUP}`,
    actorId: "someone~probe-actor",
    status: "RUNNING",
    budgetUsd: 0.5,
    createdAt: new Date(),
  });

  const before = await tenant(u.id).actorRuns.get(id);
  assert.equal(before?.apiAccountId, "", "前置条件：这一行本来没有归属账户");

  await runsMod.refreshActorRun(u.id, id);

  const after = await tenant(u.id).actorRuns.get(id);
  assert.equal(after?.apiAccountId, backupId, "读通它的那个账户就是创建者，必须回填");
  assert.equal(after?.status, "SUCCEEDED", "状态也要跟着更新");
});

test("老行的归属账户被删掉：这一次刷新就把运行收尾，不再无限重试", async () => {
  const u = await createUser();
  const { tenant } = await import("../lib/tenancy");
  const gone = await accounts.createAccount({ providerId: "apify", name: "临时号2", apiKey: "key-gone-0004", priority: 9, verifyNow: false });
  const id = crypto.randomUUID();
  await tenant(u.id).actorRuns.insert({
    id,
    providerRunId: "run-key-gone-0004",
    actorId: "someone~probe-actor",
    status: "RUNNING",
    budgetUsd: 0.5,
    apiAccountId: gone.id,
    createdAt: new Date(),
  });
  await accounts.deleteAccount(gone.id);

  const res = await runsMod.refreshActorRun(u.id, id);
  assert.match(res?.error ?? "", /已不存在或密钥不可用/);
  const row = await tenant(u.id).actorRuns.get(id);
  assert.equal(row?.status, "FAILED", "读不出来的运行必须有了断，否则每 10 秒刷一次同样的错");
});

test("回归：启动时仍然可以换账户（钉死只作用于读取）", async () => {
  behavior.set(MAIN, "exhausted");
  const run = await P.startRun("someone~probe-actor", { q: "x" }, { maxTotalChargeUsd: 0.5, timeoutSecs: 60, waitSecs: 0 });
  assert.equal(run.accountId, backupId, "主账号没钱，必须换备用号起 run");
  assert.ok(hits.some((h) => h.key === MAIN), "主账号必须先被尝试过");
});
