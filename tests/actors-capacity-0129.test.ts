/**
 * 0129：采集并发额度跟着账户池走，不再写死。
 *
 * 现场（2026-12-04）：生产把 `SOHOGPT_APIFY_MAX_CONCURRENCY` 配成 10，
 * 而平台免费版**每账户**只给 5 个并发、16GB 内存，渲染型 run 每个要 4GB —— 16÷4=4。
 * 第 5 个 run 被放行后平台回 402 `resource_limit`，任务每 10 分钟空转一轮，
 * 日志写“运行资源排满了”，但看的人容易误判成“额度用光”。
 *
 * 现在：实际并发 = 可用账户数 × 每账户并发（min(并发上限, 内存池÷单 run 内存)），
 * 再用环境变量封顶。这里既测算错的边界，也测“账户变了额度跟着变”。
 */
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { eq } from "drizzle-orm";
import { createUser, setupDb, teardownDb, schema } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { createAccount, listAccounts, setAccountStatus } from "../lib/api-center/accounts";
import { apifyAccountConcurrency } from "../lib/api-center/scheduler";
import {
  apifyAccountConcurrencyLimit, apifyAccountMemoryMb, apifyConcurrencyCeiling, apifyPerAccountConcurrency, apifyRunMemoryMb,
} from "../lib/api-center/apify-concurrency";
import { apifyCapacity } from "../lib/actors/capacity";

const ENV_KEYS = [
  "APIFY_MAX_CONCURRENT_PER_ACCOUNT", "APIFY_ACCOUNT_MEMORY_MB", "APIFY_RUN_MEMORY_MB",
  "APIFY_RENDER_MEMORY_MB", "SOHOGPT_APIFY_MAX_CONCURRENCY", "ACTOR_MAX_CONCURRENT",
];
let saved: Record<string, string | undefined> = {};

function setEnv(patch: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

before(async () => {
  await setupDb();
  delete process.env.APIFY_TOKEN;
  delete process.env.APIFY_API_TOKEN;
});
after(teardownDb);

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  setEnv(Object.fromEntries(ENV_KEYS.map((k) => [k, undefined])));
  await asSystem(async (tx) => {
    await tx.delete(schema.apiAccountLeases);
    await tx.delete(schema.apiUsageLedger);
    await tx.delete(schema.actorRuns);
    await tx.delete(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.providerId, "apify"));
  });
});

afterEach(() => { setEnv(saved); });

async function addAccount(name: string, extra: { maxConcurrency?: number } = {}) {
  return createAccount({
    providerId: "apify", name, apiKey: `key-${crypto.randomUUID()}`,
    priority: 1, quotaTotal: null, maxConcurrency: extra.maxConcurrency ?? 0, verifyNow: false,
  });
}

/* ---------------- 一、每账户并发：内存才是真瓶颈 ---------------- */

test("免费版默认：min(并发 5, 内存 16384/4096=4) = 4，不能算出 5", () => {
  assert.equal(apifyAccountConcurrencyLimit(), 5);
  assert.equal(apifyAccountMemoryMb(), 16_384);
  assert.equal(apifyRunMemoryMb(), 4_096);
  assert.equal(apifyPerAccountConcurrency(), 4, "算成 5 就会让第 5 个 run 撞 402 resource_limit");
});

test("付费版/调小内存后跟着变：并发上限与内存池都是可覆盖的输入", () => {
  setEnv({ APIFY_MAX_CONCURRENT_PER_ACCOUNT: "32", APIFY_ACCOUNT_MEMORY_MB: "131072" });
  assert.equal(apifyPerAccountConcurrency(), 32, "大账户应允许更多并发");

  setEnv({ APIFY_MAX_CONCURRENT_PER_ACCOUNT: "5", APIFY_ACCOUNT_MEMORY_MB: "16384", APIFY_RUN_MEMORY_MB: "8192" });
  assert.equal(apifyPerAccountConcurrency(), 2, "单 run 内存翻倍时并发必须减半");

  // 内存再大也不能超过平台的并发硬上限
  setEnv({ APIFY_MAX_CONCURRENT_PER_ACCOUNT: "5", APIFY_ACCOUNT_MEMORY_MB: "1048576" });
  assert.equal(apifyPerAccountConcurrency(), 5);
});

test("极端配置不产出 0 或负数：至少 1 个并发", () => {
  setEnv({ APIFY_ACCOUNT_MEMORY_MB: "1000", APIFY_RUN_MEMORY_MB: "4096" });
  assert.equal(apifyPerAccountConcurrency(), 1);
  setEnv({ APIFY_MAX_CONCURRENT_PER_ACCOUNT: "0" });
  assert.ok(apifyPerAccountConcurrency() >= 1);
});

test("环境变量是封顶值，不是实际值：留空/0 = 不封顶", () => {
  assert.equal(apifyConcurrencyCeiling(), null);
  setEnv({ SOHOGPT_APIFY_MAX_CONCURRENCY: "10" });
  assert.equal(apifyConcurrencyCeiling(), 10);
  setEnv({ SOHOGPT_APIFY_MAX_CONCURRENCY: "0" });
  assert.equal(apifyConcurrencyCeiling(), null, "配 0 以前会把并发算成 0 直接停摆，现在当不封顶");
});

/* ---------------- 二、总容量：跟着可用账户数变 ---------------- */

test("可用账户数变了，并发额度跟着变：1 个=4，3 个=12", async () => {
  await addAccount("a1");
  const one = await apifyCapacity();
  assert.equal(one.accounts, 1);
  assert.equal(one.perAccount, 4);
  assert.equal(one.total, 4);
  assert.equal(one.source, "accounts");

  await addAccount("a2");
  await addAccount("a3");
  const three = await apifyCapacity();
  assert.equal(three.accounts, 3);
  assert.equal(three.total, 12, "多账户时应该放大容量，而不是被一个固定值锁死");
});

test("封顶值压制总容量：3 个账户 × 4 = 12，配 10 就只给 10", async () => {
  await addAccount("b1");
  await addAccount("b2");
  await addAccount("b3");
  setEnv({ SOHOGPT_APIFY_MAX_CONCURRENCY: "10" });
  const cap = await apifyCapacity();
  assert.equal(cap.total, 10);
  assert.equal(cap.ceiling, 10);
  assert.match(cap.detail, /封顶/);
});

test("暂停的账户不算容量：真实可用数是会变的", async () => {
  const a1 = await addAccount("c1");
  await addAccount("c2");
  assert.equal((await apifyCapacity()).accounts, 2);
  await setAccountStatus(a1.id, "paused");
  const after = await apifyCapacity();
  assert.equal(after.accounts, 1, "暂停的账户不能再算进并发额度");
  assert.equal(after.total, 4);
});

test("一个可用账户都没有：总容量 0，并给出能读懂的原因", async () => {
  const cap = await apifyCapacity();
  assert.equal(cap.accounts, 0);
  assert.equal(cap.total, 0);
  assert.equal(cap.source, "none");
  assert.match(cap.detail, /没有可用|读取失败/);
});

test("没有账户但配了环境变量 Key：按 1 个账户兜底，不清零", async () => {
  process.env.APIFY_API_TOKEN = `env-key-${crypto.randomUUID()}`;
  try {
    const cap = await apifyCapacity();
    assert.equal(cap.accounts, 1);
    assert.equal(cap.source, "env");
    assert.equal(cap.total, 4);
  } finally {
    delete process.env.APIFY_API_TOKEN;
  }
});

test("钥匙建用户不参与容量：容量只跟采集账户有关", async () => {
  await createUser(1000);
  assert.equal((await apifyCapacity()).accounts, 0);
});

/* ---------------- 三、显式配置也要受内存约束 ---------------- */

test("账户显式配了 5 也必须被内存压到 4：早先按平台并发写死 5 的那批账户", async () => {
  const a = await addAccount("e1", { maxConcurrency: 5 });
  const row = (await listAccounts("apify")).find((r) => r.id === a.id)!;
  const r = await apifyAccountConcurrency(row);
  assert.equal(r.cap, 4, "写死的 5 会让第 5 个 run 撞 402 resource_limit");
  assert.equal(r.full, false);
});

test("人工配得比真实上限小时尊重人工值", async () => {
  const a = await addAccount("e2", { maxConcurrency: 2 });
  const row = (await listAccounts("apify")).find((r) => r.id === a.id)!;
  assert.equal((await apifyAccountConcurrency(row)).cap, 2);
});

test("没配上限的账户按真实上限算，不再是 0（0 等于这道核对永久关闭）", async () => {
  const a = await addAccount("e3");
  const row = (await listAccounts("apify")).find((r) => r.id === a.id)!;
  assert.equal((await apifyAccountConcurrency(row)).cap, 4);
});
