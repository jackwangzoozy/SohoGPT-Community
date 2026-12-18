/**
 * 0121 · 账户池的并发、租约与记账口径（专项核验 2026-11-29）
 *
 * 守的是四条「只在真实并发 / 真实进程边界上才会暴露」的约定：
 *   1. 请求还在跑，租约即便过了名义 TTL，也不能把并发名额让给下一个请求；
 *   2. 业务请求已经成功（钱已经花了），只是记账/监控写失败时，绝不能抛错让上层换号重放；
 *   3. 免费调用也要认账户状态：暂停 / 密钥失效的账户不能被「免费」这条近路放进来；
 *   4. 进程崩溃/重启留下的 reserved 租约要转成「未知待核对」，预算保留、并发释放。
 *
 * 另一个常被误解的点也在这里钉住：同一余额组的两把 Key，即使并发名额还空着，
 * 只要共享额度只剩一次，也只能放行一次。
 *
 * 这些用例必须跑在真实 Postgres 上（`npm run test:pg`）：租约靠 `select ... for update`
 * 串行化，PGlite 单进程跑不出「两个连接同时抢」的场面。
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { setupDb, teardownDb, schema } from "./helpers";
import { createAccount, updateAccount, deleteAccount } from "../lib/api-center/accounts";
import { accountCandidates } from "../lib/api-center/scheduler";
import { claimAccount, runAccountRequest, settleAccountLease, renewAccountLease } from "../lib/api-center/request-pool";
import { searchCompanyWebsite, CompanyWebsiteError } from "../lib/search";
import { ledgerSpend } from "../lib/api-center/quota";
import { asSystem } from "../lib/tenancy";

before(setupDb);
after(teardownDb);

const created: string[] = [];

async function account(patch: { maxConcurrency?: number; quotaTotal?: number | null; quotaGroup?: string; priority?: number } = {}) {
  const value = await createAccount({
    providerId: "tavily",
    name: `c0121-${crypto.randomUUID()}`,
    apiKey: `test-${crypto.randomUUID()}`,
    priority: patch.priority ?? 1,
    quotaTotal: patch.quotaTotal === undefined ? null : patch.quotaTotal,
    quotaUnit: "credit",
    quotaGroup: patch.quotaGroup,
    maxConcurrency: patch.maxConcurrency,
    verifyNow: false,
  });
  created.push(value.id);
  return value.id;
}

async function clear() {
  for (const id of created.splice(0)) await deleteAccount(id);
}

// 每个用例从干净的账户池开始：上一个用例留下的额度/租约会让并发断言互相污染
beforeEach(async () => {
  await clear();
  await asSystem(async (tx) => {
    await tx.delete(schema.apiAccountLeases);
    await tx.delete(schema.apiUsageLedger);
    await tx.delete(schema.apiRequestAttempts);
    await tx.delete(schema.apiAlerts);
    await tx.delete(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.providerId, "tavily"));
  });
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const req = (extra: Record<string, unknown> = {}) => ({ operation: "c0121", units: 1, unit: "credit", paid: true, ...extra });

test("0121 请求还在跑时，租约过了 TTL 也不能把并发名额让出去", async () => {
  const id = await account({ maxConcurrency: 1, quotaTotal: null });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // TTL 下限是 1 秒；请求实际跑 1800ms，第 1300ms 时租约已过期但请求还在跑
  const running = runAccountRequest("tavily", req({ ttlMs: 1000 }), async () => {
    await gate;
    return ["ok"];
  });
  await sleep(1300);
  const second = await claimAccount("tavily", req());
  release();
  const value = await running;
  if (second) await settleAccountLease(second.id, { amount: 0, usd: 0 });
  assert.deepEqual(value, ["ok"]);
  assert.equal(second, null, `并发上限是 1，长请求还在跑时又发了第二个（账号 ${id}）`);
});

test("0121 业务已成功、只是监控写入失败，不能抛错让上层换号重放", async () => {
  await account({ maxConcurrency: 2, quotaTotal: null });
  let calls = 0;
  const value = await runAccountRequest(
    "tavily",
    req(),
    async () => {
      calls += 1;
      return ["paid-result"];
    },
    {
      onAttempt: async () => {
        throw new Error("attempts 表写入失败（模拟）");
      },
    },
  );
  assert.equal(calls, 1, "已成功的请求被重放了");
  assert.deepEqual(value, ["paid-result"], "结果被记账失败吞掉了");
});

test("0121 免费请求也不能用已暂停 / 密钥失效的账户", async () => {
  const paused = await account({ quotaTotal: null });
  const broken = await account({ quotaTotal: null });
  await updateAccount(paused, { status: "paused" });
  await updateAccount(broken, { status: "auth_failed" });
  const free = await accountCandidates("tavily", { free: true });
  const ids = free.map((c) => c.accountId);
  assert.equal(ids.includes(paused), false, "暂停的账户被免费请求放进了候选");
  assert.equal(ids.includes(broken), false, "密钥失效的账户被免费请求放进了候选");
});

test("0121 并发占满时第二个请求排队等待，而不是记成失败", async () => {
  await account({ maxConcurrency: 1, quotaTotal: null });
  const order: string[] = [];
  const run = (tag: string) =>
    runAccountRequest("tavily", req({ ttlMs: 30_000 }), async () => {
      order.push(`${tag}-start`);
      await sleep(250);
      order.push(`${tag}-end`);
      return [tag];
    });
  // 第二个请求必须等第一个跑完才拿到名额（waitForAccount 默认最多等 30 秒）
  const [a, b] = await Promise.all([run("A"), run("B")]);
  assert.deepEqual(a, ["A"]);
  assert.deepEqual(b, ["B"]);
  assert.deepEqual(order, ["A-start", "A-end", "B-start", "B-end"], `并发上限 1 却没有串行：${order.join(",")}`);
});

test("0121 同余额组只剩一次额度时，并发 2 也只能放行一次", async () => {
  const wallet = `wallet-${crypto.randomUUID()}`;
  await account({ maxConcurrency: 2, quotaTotal: 1, quotaGroup: wallet });
  await account({ maxConcurrency: 2, quotaTotal: 1, quotaGroup: wallet, priority: 2 });
  const leases = await Promise.all([claimAccount("tavily", req()), claimAccount("tavily", req())]);
  const granted = leases.filter(Boolean).length;
  for (const lease of leases) if (lease) await settleAccountLease(lease.id, { amount: 0, usd: 0 });
  assert.equal(granted, 1, "共享额度只有 1，却放行了 2 个请求");
});

test("0121 进程留下的过期 reserved 租约要转成未知待核对，预算保留", async () => {
  const id = await account({ maxConcurrency: 2, quotaTotal: 100 });
  const stale = await claimAccount("tavily", req({ ttlMs: 1000 }));
  assert.ok(stale);
  await sleep(1200);
  // 模拟「进程崩了，没来得及结算」：再取一次名额时应该把那条过期租约收成 unknown
  const next = await claimAccount("tavily", req());
  assert.ok(next, "同名账户并发 2，第二条应该能拿到名额");
  const [row] = await asSystem((tx) =>
    tx.select().from(schema.apiAccountLeases).where(eq(schema.apiAccountLeases.id, stale!.id)),
  );
  assert.equal(row.state, "unknown", `过期租约仍停在 ${row.state}，控制台看不到待核对、预算也无人认领`);
  const spend = await ledgerSpend({ providerId: "tavily", accountIds: [id] });
  assert.ok(spend.units >= 1, `未知结果必须保留预占，实际 units=${spend.units}`);
  await settleAccountLease(next!.id, { amount: 1, usd: 0 });
});

test("0121 创建类请求超时（结果未知）不能跨号重放，租约留 unknown", async () => {
  await account({ maxConcurrency: 2, quotaTotal: null });
  await account({ maxConcurrency: 2, quotaTotal: null, priority: 2 });
  const hits: string[] = [];
  await assert.rejects(runAccountRequest(
    "tavily",
    req(),
    async (c) => {
      hits.push(c.accountId);
      throw Object.assign(new Error("socket hang up"), { code: "ETIMEDOUT" });
    },
    { creation: true },
  ));
  assert.equal(hits.length, 1, `结果未知的创建请求被换号重放了 ${hits.length} 次`);
  const [lease] = await asSystem((tx) => tx.select().from(schema.apiAccountLeases));
  assert.equal(lease.state, "unknown", "未知的创建结果必须留成待核对，不能当成没花钱");
});

test("0121 续期只延长还在跑的租约，已结算的不动", async () => {
  await account({ maxConcurrency: 1, quotaTotal: null });
  const lease = await claimAccount("tavily", req({ ttlMs: 1000 }));
  assert.ok(lease);
  const row = async () => (await asSystem((tx) =>
    tx.select().from(schema.apiAccountLeases).where(eq(schema.apiAccountLeases.id, lease!.id)),
  ))[0];
  const before = (await row()).expiresAt.getTime();
  await renewAccountLease(lease!.id, 10_000);
  const renewed = (await row()).expiresAt.getTime();
  assert.ok(renewed > before + 5000, `续期没生效：${before} -> ${renewed}`);
  await settleAccountLease(lease!.id, { amount: 0, usd: 0 });
  const settled = (await row()).expiresAt.getTime();
  await renewAccountLease(lease!.id, 10_000);
  assert.equal((await row()).expiresAt.getTime(), settled, "已结算的租约被续期了，名额会被它一直占着");
});

test("0121 租约状态机：已结算的租约重复结算不会再改账本", async () => {
  const id = await account({ maxConcurrency: 1, quotaTotal: 100 });
  const lease = await claimAccount("tavily", req({ units: 2 }));
  assert.ok(lease);
  await settleAccountLease(lease!.id, { amount: 2 });
  await settleAccountLease(lease!.id, { amount: 5 });
  const spend = await ledgerSpend({ providerId: "tavily", accountIds: [id] });
  assert.equal(spend.units, 2, `重复结算把账本改了：units=${spend.units}`);
  const [row] = await asSystem((tx) =>
    tx.select().from(schema.apiAccountLeases).where(and(eq(schema.apiAccountLeases.id, lease!.id))),
  );
  assert.equal(row.state, "settled");
});

/* ---------------- 公司官网池化入口（12 步第 4 步） ---------------- */

const knowledge = (name: string, site: string) => ({
  results: [{ title: name, url: `https://tavily.com/knowledge/company/${name.toLowerCase()}`, content: `# ${name}\nWebsite: ${site}\nHeadquarters: San Diego, CA` }],
});

const withFetch = async <T>(reply: () => Response, run: () => Promise<T>): Promise<T> => {
  const before = globalThis.fetch;
  globalThis.fetch = (async () => reply()) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = before;
  }
};

test("0121 补公司官网走账号池：拿到域名并记 1 credit（USD 0）", async () => {
  const id = await account({ maxConcurrency: 1, quotaTotal: 100 });
  const profile = await withFetch(
    () => new Response(JSON.stringify(knowledge("Petco", "https://www.client065.test/")), { status: 200 }),
    () => searchCompanyWebsite({ companyName: "Petco", country: "US" }, { stepId: "海关补域名" }),
  );
  assert.equal(profile?.domain, "client065.test");
  const spend = await ledgerSpend({ providerId: "tavily", accountIds: [id] });
  assert.equal(spend.units, 1, `请求次数没落账：units=${spend.units}`);
  assert.equal(spend.usd, 0, "Tavily 单价未核实，不应凭空写美元");
  const [lease] = await asSystem((tx) => tx.select().from(schema.apiAccountLeases));
  assert.equal(lease.state, "settled", "池化入口必须走完租约结算，不能直连");
});

test("0121 补公司官网查不到：返回 null，但请求照样计一次", async () => {
  const id = await account({ maxConcurrency: 1, quotaTotal: 100 });
  const profile = await withFetch(
    () => new Response(JSON.stringify({ results: [] }), { status: 200 }),
    () => searchCompanyWebsite({ companyName: "NoSuchCompanyXyz" }),
  );
  assert.equal(profile, null, "知识库里没有必须返回 null，调用方才敢落 miss");
  const spend = await ledgerSpend({ providerId: "tavily", accountIds: [id] });
  assert.equal(spend.units, 1, "查不到也是一次真实请求，不能漏记成 0");
});

test("0121 补公司官网没有可用额度：抛 quota，不能吞成 null", async () => {
  const id = await account({ maxConcurrency: 1, quotaTotal: 1 });
  await updateAccount(id, { status: "quota_exhausted" });
  await assert.rejects(
    searchCompanyWebsite({ companyName: "Petco" }),
    (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "quota",
    "额度不足被吞成 null，调用方会落永久 miss",
  );
});

test("0121 补公司官网被上游拒参：抛 invalid_input，且不换号重试", async () => {
  await account({ maxConcurrency: 1, quotaTotal: 100 });
  await account({ maxConcurrency: 1, quotaTotal: 100, priority: 2 });
  let calls = 0;
  await withFetch(
    () => {
      calls += 1;
      return new Response(JSON.stringify({ detail: "bad request" }), { status: 400 });
    },
    async () => {
      await assert.rejects(
        searchCompanyWebsite({ companyName: "Petco" }),
        (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "invalid_input",
      );
    },
  );
  assert.equal(calls, 1, `参数被拒还换了号重试 ${calls} 次，白花请求`);
});

test("0121 真实 PG 多连接：并发的池操作确实落在不同后端连接上", {
  // 这条只能在真实 Postgres 上跑：PGlite 是单进程嵌入式，没有 pg_backend_pid，也没有多连接
  skip: process.env.TEST_DATABASE_URL ? false : "仅真实 Postgres（PGlite 单进程，无多连接）",
}, async () => {
  const pids = await Promise.all(
    Array.from({ length: 4 }, () =>
      asSystem(async (tx) => {
        const res = await tx.execute(sql`select pg_backend_pid() as pid`);
        const rows = (res as unknown as { rows?: { pid: number }[] }).rows ?? (res as unknown as { pid: number }[]);
        return Number(rows?.[0]?.pid ?? 0);
      }),
    ),
  );
  assert.ok(new Set(pids).size >= 2, `并发只用了 ${new Set(pids).size} 条后端连接，测不出多连接竞争（${pids.join(",")}）`);
});

test("0121 请求失败后心跳必须停：租约不能被计时器续租", async () => {
  await account({ maxConcurrency: 1, quotaTotal: 100 });
  await assert.rejects(runAccountRequest("tavily", req({ ttlMs: 1000 }), async () => {
    throw Object.assign(new Error("upstream boom"), { status: 500 });
  }));
  const [lease] = await asSystem((tx) => tx.select().from(schema.apiAccountLeases));
  const expiry = lease.expiresAt.getTime();
  await sleep(1200); // 超过心跳间隔（TTL/3 ≈ 333ms）
  const [again] = await asSystem((tx) => tx.select().from(schema.apiAccountLeases).where(eq(schema.apiAccountLeases.id, lease.id)));
  assert.equal(again.expiresAt.getTime(), expiry, "请求结束后计时器还在续租，租约永远不会过期");
  assert.equal(again.state, "settled");
});
