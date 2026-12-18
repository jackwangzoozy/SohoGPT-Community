import assert from "node:assert/strict";
import { before, after, afterEach, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";
import { createAccount, deleteAccount, getAccount, updateAccount } from "../lib/api-center/accounts";
import { aiConfigResolved, streamChat, type Delta } from "../lib/ai";
import { generateImage } from "../lib/image-gen";
import { ledgerSpend } from "../lib/api-center/quota";
import { noteRequestUsage } from "../lib/api-center/request-usage";
import { runAccountRequest, resolveUnknownLease, claimAccount, settleAccountLease, waitForAccount } from "../lib/api-center/request-pool";
import { asSystem, schema } from "../lib/tenancy";
import { eq } from "drizzle-orm";
const originalFetch = globalThis.fetch;
const created: string[] = [];
before(setupDb); after(teardownDb);
afterEach(async () => { globalThis.fetch = originalFetch; for (const id of created.splice(0)) await deleteAccount(id); });
async function account(providerId: string, priority: number, extra: Record<string, unknown> = {}) {
  const { id } = await createAccount({ providerId, priority, name: `routing-${priority}`, apiKey: `routing-${providerId}-${priority}`, verifyNow: false, ...extra });
  created.push(id); return id;
}
async function collect() { const deltas: Delta[] = []; for await (const d of streamChat(await aiConfigResolved(), [{ role: "user", content: "hello" }], { maxTokens: 10 })) deltas.push(d); return deltas; }
const sse = () => new Response('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } });

test("0110 模型入口首号额度拒绝后切备用，下次直接用备用，按实际 token 结算", async () => {
  const a = await account("deepseek", 1), b = await account("deepseek", 2); const hits: string[] = [];
  globalThis.fetch = async (_url, init) => { const key = new Headers(init?.headers).get("Authorization")!; hits.push(key); return key.endsWith("-1") ? new Response('{"error":"insufficient_quota"}', { status: 402 }) : sse(); };
  assert.ok((await collect()).some((d) => d.type === "text")); await collect();
  assert.deepEqual(hits, ["Bearer routing-deepseek-1", "Bearer routing-deepseek-2", "Bearer routing-deepseek-2"]);
  assert.equal((await getAccount(a))?.status, "quota_exhausted");
  assert.equal((await ledgerSpend({ providerId: "deepseek", accountId: b, unit: "token" })).units, 10);
});

test("0110 模型已有输出后断流不得用备用账号重复生成", async () => {
  await account("deepseek", 1); await account("deepseek", 2); let calls = 0;
  globalThis.fetch = async () => {
    calls++; let chunk = 0;
    return new Response(new ReadableStream({ pull(controller) { if (!chunk++) controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')); else controller.error(new Error("connection lost")); } }));
  };
  await assert.rejects(collect()); assert.equal(calls, 1);
  const held = await asSystem((tx) => tx.select().from(schema.apiAccountLeases).where(eq(schema.apiAccountLeases.providerId, "deepseek")));
  assert.ok(held.some((r) => r.state === "unknown"));
});

test("0110 生图使用各自 Account ID，首号额度不足自动用备用账号", async () => {
  await account("cloudflare", 1, { externalAccountId: "cf-account-1" }); await account("cloudflare", 2, { externalAccountId: "cf-account-2" });
  const urls: string[] = [];
  const image = await generateImage({ prompt: "test" }, { fetchImpl: async (url) => {
    urls.push(String(url)); if (String(url).includes("cf-account-1")) return new Response("billing authorization required", { status: 402 });
    return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
  } });
  assert.equal(image.mime, "image/png"); assert.equal(urls.length, 2); assert.match(urls[1]!, /cf-account-2/);
});

// 1129：Hunter 全套已删除，原来这里的两条 Hunter 直查用例（账号池调度、官方零扣费结算）
// 随 provider 一起移除。账号池/结算机制本身仍由下面的 tavily 用例守。

test("0110 官方半个 credit、零用量都按响应元数据结算，不混记 request", async () => {
  const id = await account("tavily", 1, { quotaTotal: 1, quotaUnit: "credit" });
  await runAccountRequest("tavily", { operation: "metadata", units: 1, unit: "credit" }, async () => { noteRequestUsage(new Response("{}", { headers: { "X-Credits-Used": "0.5", "X-Credits-Unit": "credit" } })); return "ok"; });
  assert.equal((await ledgerSpend({ providerId: "tavily", accountId: id, unit: "credit" })).units, 0.5);
});

test("0110 请求等待并发释放，管理员核对未知结果必须提供依据", async () => {
  await account("tavily", 1, { maxConcurrency: 1, quotaTotal: 10, quotaUnit: "credit" });
  const request = { operation: "wait", units: 1, unit: "credit" };
  const a = await claimAccount("tavily", request); assert.ok(a);
  const pending = waitForAccount("tavily", request, 2000);
  await settleAccountLease(a.id, { amount: 0 });
  const b = await pending; assert.ok(b); await settleAccountLease(b.id, {}, "unknown");
  await assert.rejects(resolveUnknownLease(b.id, { amount: 0, usd: 0 }, "无"));
  await resolveUnknownLease(b.id, { amount: 0, usd: 0 }, "供应商账单及运行记录已核对，确认未扣费");
  const rows = await asSystem((tx) => tx.select().from(schema.apiAccountLeases).where(eq(schema.apiAccountLeases.id, b.id)));
  assert.equal(rows[0]?.state, "settled");
});

test("0110 业务请求完成不能覆盖其间的人工暂停", async () => {
  const id = await account("tavily", 1);
  await runAccountRequest("tavily", { operation: "pause-race", paid: false }, async () => { await updateAccount(id, { status: "paused" }); return "ok"; });
  assert.equal((await getAccount(id))?.status, "paused");
});


test("0110 搜索 HTTP 的接口权限不足应归操作限制，不归密钥失效", async () => {
  const { jsonRequest } = await import("../lib/search/http");
  globalThis.fetch = async () => new Response('{"error":"subscription does not allow this endpoint"}', { status: 403 });
  await assert.rejects(jsonRequest("tavily", "https://test.invalid/permission"), (e: unknown) => (e as { kind: string }).kind === "forbidden");
});

// 1129：`searchContacts`（Hunter Discover People）已删除，对应的两条用例一并移除。
