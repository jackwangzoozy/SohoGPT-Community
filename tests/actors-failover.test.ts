/**
 * 主账号顶不住 → 自动切备用号（真的走一遍账户轮换，不联网、不花钱）。
 *
 * 这份测试守的是 2026-11-22 那次故障里最贵的一条：备用号 Key 一直是好的，
 * 却因为一次 403 被标成 `auth_failed`（而 `auth_failed` 既不参与调度、auto-verify 又不重验它），
 * 于是「主账号额度耗尽自动切备用号」这个 PRD 承诺实际上从来没有发生过。
 *
 * 四条断言，对应四处修复：
 *   1. 402 且对账确认「真没钱」 → 换备用号，主账号标 quota_exhausted
 *   2. 402 但账户还有余量 → 不判死账户，报 call_rejected
 *   3. 403 跨账户读别人的 run → 不算 auth，账户状态不动，但换个账户继续
 *   4. 403 且文案是「密钥无效」 → 第 1 次只冷却（cooldown），第 2 次才隔离（auth_failed）
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setupDb, teardownDb } from "./helpers";

type Behavior = "ok" | "exhausted" | "has-headroom" | "cross-account" | "bad-token" | "unauthorized" | "rate-limited";

/** 每个 Key 在假平台上的行为，测试里随手改 */
const behavior = new Map<string, Behavior>();
const hits: { key: string; path: string }[] = [];

let server: http.Server;
let P: typeof import("../lib/actors/provider");
let accounts: typeof import("../lib/api-center/accounts");
let mainId = "";
let backupId = "";

const limitBody = (used: number, limit: number | null) => ({
  data: { current: { monthlyUsageUsd: used }, limits: { maxMonthlyUsageUsd: limit } },
});

before(async () => {
  await setupDb();
  // 绝不能落到真实环境变量那把 Key 上，否则测试会打到线上
  delete process.env.APIFY_TOKEN;
  delete process.env.APIFY_API_TOKEN;

  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const key = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      const path = new URL(req.url ?? "/", "http://x").pathname;
      hits.push({ key, path });
      const how = behavior.get(key) ?? "ok";
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };

      if (path === "/users/me/limits") {
        if (how === "exhausted") return send(200, limitBody(10, 10));
        if (how === "has-headroom") return send(200, limitBody(2.9, 10));
        return send(200, limitBody(0.28, 10));
      }
      if (path.endsWith("/runs") && req.method === "POST") {
        if (how === "exhausted") return send(402, { error: { type: "not-enough-usage", message: "Not enough usage credits" } });
        if (how === "has-headroom") return send(402, { error: { type: "not-enough-usage", message: "By launching this job you will exceed your limit" } });
        if (how === "cross-account") return send(403, { error: { type: "insufficient-permissions", message: "User is not authorized to access this resource" } });
        if (how === "bad-token") return send(403, { error: { type: "user-or-token-not-found", message: "Invalid token" } });
        if (how === "unauthorized") return send(401, { error: { type: "unauthorized", message: "Invalid token" } });
        if (how === "rate-limited") {
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
          res.end(JSON.stringify({ error: { type: "rate-limit-exceeded", message: "You have exceeded the rate limit" } }));
          return;
        }
        return send(201, { data: { id: `run-${key}`, status: "SUCCEEDED", defaultDatasetId: `ds-${key}`, usageTotalUsd: 0.01 } });
      }
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.APIFY_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  P = await import("../lib/actors/provider");
  accounts = await import("../lib/api-center/accounts");
  const a = await accounts.createAccount({ providerId: "apify", name: "主账号", apiKey: "key-main-0001", priority: 1, verifyNow: false });
  const b = await accounts.createAccount({ providerId: "apify", name: "备用号", apiKey: "key-backup-0002", priority: 2, verifyNow: false });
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
  // 每个用例都从「两个账户都可用」开始：上一个用例把主账号标成 quota_exhausted 之后，
  // 它会被 canTake 排除，后面的用例就绕过了主账号，测不到想测的分支。
  const { schema } = await import("../lib/db");
  const { asSystem } = await import("../lib/tenancy");
  await asSystem((tx) => tx.delete(schema.apiAccountBlocks));
  await asSystem((tx) =>
    tx
      .update(schema.apiProviderAccounts)
      .set({ status: "active", health: "healthy", lastError: "", cooldownUntil: null })
      .where(inIds(schema, [mainId, backupId])),
  );
});

const statusOf = async (id: string) => (await accounts.listAccounts()).find((r) => r.id === id)?.status ?? "";

const start = () =>
  P.startRun("someone~probe-actor", { q: "x" }, { maxTotalChargeUsd: 0.5, timeoutSecs: 60, waitSecs: 0 });

test("402 且对账确认真的没钱：换备用号，并把主账号标成额度耗尽", async () => {
  behavior.set("key-main-0001", "exhausted");
  const run = await start();
  assert.equal(run.accountId, backupId, "应该由备用号起这个 run");
  assert.ok(hits.some((h) => h.key === "key-main-0001"), "主账号必须先被尝试过");
  assert.equal(await statusOf(mainId), "quota_exhausted");
  assert.equal(await statusOf(backupId), "active");
});

test("402 但账户还有余量：不判死账户，换备用号继续（2026-11-25 修复）", async () => {
  // 以前这里是 throw：一抛就退出账户循环，备用号（只用过 $0.28）永远轮不到 ——
  // 老板「两个账号、额度一直都有」却全都报 will exceed your limit，根因就是这一行。
  behavior.set("key-main-0001", "has-headroom");
  const run = await start();
  assert.equal(run.accountId, backupId, "主账号被平台按估价拒单，备用号必须接着试");
  assert.ok(hits.some((h) => h.key === "key-main-0001"), "主账号必须先被尝试过");
  assert.equal(await statusOf(mainId), "active", "有余量的账户不能被标额度耗尽");
});

test("两个账户都被平台按估价拒单：报 call_rejected，且账户都还可用", async () => {
  behavior.set("key-main-0001", "has-headroom");
  behavior.set("key-backup-0002", "has-headroom");
  await assert.rejects(start(), /每个账户都拒绝了这次请求/);
  assert.equal(await statusOf(mainId), "active", "被拒单不是额度耗尽");
  assert.equal(await statusOf(backupId), "active", "被拒单不是额度耗尽");
});

test("403 跨账户无权限：账户状态不动，但换备用号继续跑", async () => {
  behavior.set("key-main-0001", "cross-account");
  const run = await start();
  assert.equal(run.accountId, backupId);
  assert.equal(await statusOf(mainId), "active", "403 跨账户不是密钥问题，账户必须保持可用");
});

test("403 且确实是密钥无效：第 1 次只冷却，不隔离", async () => {
  behavior.set("key-main-0001", "bad-token");
  const run = await start();
  assert.equal(run.accountId, backupId);
  assert.equal(await statusOf(mainId), "cooldown", "第一次鉴权失败只冷却 15 分钟");
  assert.equal(await statusOf(backupId), "active");
});

test("401 密钥失效：换备用号跑完，并把主账号冷却（不能一直排第一反复撞）", async () => {
  behavior.set("key-main-0001", "unauthorized");
  const run = await start();
  assert.equal(run.accountId, backupId, "401 之后必须换号把这一单跑完");
  assert.equal(await statusOf(mainId), "cooldown", "401 也是一次鉴权失败，第一次只冷却");
  assert.equal(await statusOf(backupId), "active");
  // 再发一次：主账号在冷却里，不该再被派活
  hits.length = 0;
  await start();
  assert.equal(hits.some((h) => h.key === "key-main-0001"), false, "冷却中的账户还在被派活");
});

test("同一账户连续第 2 次鉴权失败才隔离", async () => {
  behavior.set("key-main-0001", "bad-token");
  await start();
  assert.equal(await statusOf(mainId), "cooldown");
  // 冷却结束后（把 cooldownUntil 拨到过去）再来一次
  behavior.set("key-main-0001", "bad-token");
  const { schema } = await import("../lib/db");
  const { asSystem } = await import("../lib/tenancy");
  await asSystem((tx) => tx.update(schema.apiProviderAccounts).set({ cooldownUntil: new Date(Date.now() - 1000) }).where(inIds(schema, [mainId])));
  // 主账号在冷却期里，候选顺序会把它排到「已确认可用」的备用号后面；
  // 让备用号这次也无权限，才轮得到主账号再挨一次鉴权失败（第二次）。
  behavior.set("key-backup-0002", "cross-account");
  // 两个账户这次都不成，整单必然失败 —— 关键是失败之后主账号的状态要正确
  await assert.rejects(start());
  assert.equal(await statusOf(mainId), "auth_failed", "连续第 2 次才允许隔离");
  assert.equal(await statusOf(backupId), "active", "备用号只是 403 无权限，不该被牵连");
});

test("429 并发/限流：换备用号跑完，主账号只冷却、不判额度也不隔离", async () => {
  behavior.set("key-main-0001", "rate-limited");
  const run = await start();
  assert.equal(run.accountId, backupId, "429 是暂时忙，必须换号把这一单跑完");
  assert.equal(await statusOf(mainId), "cooldown", "限流只冷却，不能记成额度耗尽");
  assert.equal(await statusOf(backupId), "active");
});

test("环境变量那把 Key 就是已登记账户本人时不算「另一路兜底」", async () => {
  const { envKeyIsRegisteredAccount } = await import("../lib/api-center/scheduler");
  assert.equal(await envKeyIsRegisteredAccount("apify", "key-main-0001"), true);
  assert.equal(await envKeyIsRegisteredAccount("apify", "key-not-registered"), false);
});

/** 小工具：一行 where，避免为几个 id 铺一堆 import */
function inIds(schemaMod: typeof import("../lib/db").schema, ids: string[]) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { inArray } = require("drizzle-orm") as typeof import("drizzle-orm");
  return inArray(schemaMod.apiProviderAccounts.id, ids);
}
