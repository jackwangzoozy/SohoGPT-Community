/**
 * 0121 · 模型链路（`streamChat` 本身）的故障注入测试。
 *
 * 上一版回执只有 request-pool 的同构用例，Codex 判定不够：这里直接打 `streamChat`，
 * 覆盖四件事：
 *   1. 已经有模型输出后断流 → 不换号重放（同一段对话不能付两次钱）；
 *   2. 结算写库真实失败 → 内容照常返回、不换号，预占保留（不假装没花钱）；
 *   3. 仅监控写失败（结算已提交）→ 租约 settled、金额正确、重复结算幂等；
 *   4. 长流续租：跑过名义 TTL 仍占着名额；结束后不再续租。
 *
 * 故障注入用 PG 触发器（只拦 UPDATE，不影响预占 INSERT），比替身更接近真实写库失败。
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { setupDb, teardownDb, schema } from "./helpers";
import { aiConfigResolved, streamChat, type Delta } from "../lib/ai";
import { createAccount } from "../lib/api-center/accounts";
import { settleAccountLease } from "../lib/api-center/request-pool";
import { ledgerSpend } from "../lib/api-center/quota";
import { asSystem } from "../lib/tenancy";

const originalFetch = globalThis.fetch;
const enc = (s: string) => new TextEncoder().encode(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(setupDb);
after(async () => {
  globalThis.fetch = originalFetch;
  await teardownDb();
});

beforeEach(async () => {
  globalThis.fetch = originalFetch;
  await asSystem(async (tx) => {
    await tx.delete(schema.apiAccountLeases);
    await tx.delete(schema.apiUsageLedger);
    await tx.delete(schema.apiRequestAttempts);
    await tx.delete(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.providerId, "deepseek"));
  });
  await createAccount({
    providerId: "deepseek", name: `ai-lease-${crypto.randomUUID()}`, apiKey: `key-${crypto.randomUUID()}`,
    priority: 1, quotaTotal: null, maxConcurrency: 1, verifyNow: false,
  });
});

const full = () =>
  new Response(
    'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\ndata: [DONE]\n\n',
    { headers: { "Content-Type": "text/event-stream" } },
  );

async function collect(opts: { leaseTtlMs?: number } = {}): Promise<Delta[]> {
  const out: Delta[] = [];
  for await (const d of streamChat(await aiConfigResolved(), [{ role: "user", content: "hi" }], { maxTokens: 10, ...opts })) out.push(d);
  return out;
}

const leaseRows = () => asSystem((tx) => tx.select().from(schema.apiAccountLeases));

/** 只拦 UPDATE 的触发器：预占 INSERT 照常，结算 UPDATE 失败 */
async function blockUpdates(table: "api_usage_ledger" | "api_provider_accounts") {
  const fn = `tmp_block_${table}`;
  await asSystem(async (tx) => {
    await tx.execute(sql.raw(`create or replace function ${fn}() returns trigger as $$ begin raise exception 'injected update failure'; end; $$ language plpgsql`));
    await tx.execute(sql.raw(`create trigger ${fn} before update on ${table} for each row execute function ${fn}()`));
  });
}
async function unblockUpdates(table: "api_usage_ledger" | "api_provider_accounts") {
  const fn = `tmp_block_${table}`;
  await asSystem(async (tx) => {
    await tx.execute(sql.raw(`drop trigger if exists ${fn} on ${table}`));
    await tx.execute(sql.raw(`drop function if exists ${fn}()`));
  });
}

test("0121 模型已有输出后断流：只打一次、租约 unknown、预占保留", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(new ReadableStream({
      start(c) {
        c.enqueue(enc('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        setTimeout(() => c.error(new Error("connection lost")), 20);
      },
    }));
  }) as typeof fetch;

  await assert.rejects(collect());
  assert.equal(calls, 1, "已经有输出还换了号重放，同一段对话会被付两次钱");
  const leases = await leaseRows();
  assert.equal(leases.length, 1);
  assert.equal(leases[0]!.state, "unknown", "断流后必须留成待核对，不能当成没花钱");
  const spend = await ledgerSpend({ providerId: "deepseek", unit: "token" });
  assert.ok(spend.units > 0, "未知结果必须保留预占（预算不能被抹平）");
});

test("0121 结算写库真实失败：内容照常返回、不换号、预占保留", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return full(); }) as typeof fetch;
  await blockUpdates("api_usage_ledger");
  try {
    const deltas = await collect();
    assert.ok(deltas.some((d) => d.type === "text"), "结算失败把已经生成的内容丢了");
    assert.equal(calls, 1, "结算失败被当成调用失败，换号重放了");

    const leases = await leaseRows();
    assert.equal(leases.length, 1);
    // 结算（租约状态 + 账本）在同一个事务里，账本 UPDATE 失败会整体回滚；
    // 随后 ai.ts 的兜底只把租约改成 unknown（不再动账本），所以预占原样保留。
    assert.equal(leases[0]!.state, "unknown", `结算失败后应留成待核对，实际 ${leases[0]!.state}`);
    const rows = await asSystem((tx) => tx.select().from(schema.apiUsageLedger));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.kind, "reserve", "结算失败后预占被覆盖了，预算就此丢失");
    assert.ok(rows[0]!.amount > 0);
  } finally {
    await unblockUpdates("api_usage_ledger");
  }
});

test("0121 仅监控写失败（结算已提交）：settled、金额正确、重复结算幂等", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return full(); }) as typeof fetch;
  await blockUpdates("api_provider_accounts");
  try {
    const deltas = await collect();
    assert.ok(deltas.some((d) => d.type === "text"));
    assert.equal(calls, 1, "监控写失败导致整轮重跑");

    const leases = await leaseRows();
    assert.equal(leases[0]!.state, "settled", "结算已经提交，后续 unknown 不能把它改回去");
    const spend = await ledgerSpend({ providerId: "deepseek", unit: "token" });
    assert.equal(spend.units, 5, `按响应里的 total_token 结算，实际 ${spend.units}`);

    await settleAccountLease(leases[0]!.id, { amount: 999 });
    const again = await ledgerSpend({ providerId: "deepseek", unit: "token" });
    assert.equal(again.units, 5, "重复结算把已知金额改掉了");
    assert.equal((await leaseRows())[0]!.state, "settled");
  } finally {
    await unblockUpdates("api_provider_accounts");
  }
});

test("0121 长流续租：跑过名义 TTL 仍占名额，结束后不再续租", async () => {
  globalThis.fetch = (async () =>
    new Response(new ReadableStream({
      async start(c) {
        for (let i = 0; i < 8; i += 1) {
          c.enqueue(enc('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'));
          await sleep(200);
        }
        c.enqueue(enc('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n'));
        c.close();
      },
    }))) as typeof fetch;

  const it = streamChat(await aiConfigResolved(), [{ role: "user", content: "hi" }], { maxTokens: 10, leaseTtlMs: 300 })[Symbol.asyncIterator]();
  const first = await it.next();
  assert.equal(first.done, false);
  // 租约 TTL 下限 1000ms；睡到 1200ms 时，没有心跳它已经过期了
  await sleep(1200);
  const mid = (await leaseRows())[0]!;
  assert.equal(mid.state, "reserved");
  assert.ok(mid.expiresAt.getTime() > Date.now(), "长流没有续租，并发名额已经被让出去了");

  while (!(await it.next()).done) { /* 消费完 */ }
  const done = (await leaseRows())[0]!;
  assert.equal(done.state, "settled");
  const expiry = done.expiresAt.getTime();
  await sleep(500);
  assert.equal((await leaseRows())[0]!.expiresAt.getTime(), expiry, "流结束后计时器还在续租");
});
