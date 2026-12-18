/**
 * SSE → `completeChat` 的解析回归（2026-12-01 真实 E2E 卡点定位后补）。
 *
 * 事故经过：批量背调的浏览器 E2E 在「真实 completeChat 打 fake SSE」这一路两条都失败，
 * 备注只有 `draft_null:degraded`，看不出原因。直连诊断后确认**流解析本身没问题** ——
 * 网关把整段 JSON 塞进一个 delta 时，`completeChat` 能逐字节还原；真正的原因是
 * 测试夹具把模型账号建成了 `ownerScope: "tenant"`，而 `lib/ai.ts` 取账号时不带租户上下文，
 * 池子直接抛「暂无满足余额、预算和并发条件的账号」，草稿才降级。
 *
 * 所以这里钉两件事：
 *   1. 解析对三种网关写法都要还原（单块 / CRLF / 跨 read 切块）—— 防以后改坏；
 *   2. 租户作用域的模型账号确实不可见，抛的是池错误而不是解析错误 —— 别再往解析上找。
 */
process.env.PGLITE_DIR = "memory://";
process.env.WORKER_MODE = "off";
process.env.DEEPSEEK_API_KEY = "sse-test-key";
process.env.DEEPSEEK_MODEL = "sse-test-model";

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { setupDb, teardownDb, createUser } from "./helpers";

const FIXTURE = JSON.stringify({
  subjects: ["Pet feeders for your range", "Slow feeders for US buyers", "Spec sheet for your team"],
  body: "You supply wholesale goods across the United States. Our pet feeders support small trial orders for retail ranges. Would a one-page spec help?",
  personalization: "引用客户经营地区。",
});

type Mode = "single" | "crlf" | "split";
let mode: Mode = "single";
let hits = 0;
let server: ReturnType<typeof createServer> | null = null;
let completeChat: typeof import("../lib/ai").completeChat;
let officialReady = false;
let userId = "";

const payload = (m: Mode) => {
  const nl = m === "crlf" ? "\r\n" : "\n";
  return `data: ${JSON.stringify({ choices: [{ delta: { content: FIXTURE } }] })}${nl}${nl}data: [DONE]${nl}${nl}`;
};

before(async () => {
  server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      hits += 1;
      const body = payload(mode);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mode === "split") {
        // 半个 JSON 先出去，剩下的下一次 write：守 buffer 累积，别把半行当整行丢
        const cut = Math.floor(body.length / 2);
        res.write(body.slice(0, cut));
        setTimeout(() => res.end(body.slice(cut)), 5);
        return;
      }
      res.end(body);
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const addr = server!.address() as { port: number };
  process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${addr.port}/v1`;
  await setupDb();
  const user = await createUser();
  userId = user.id;
  // 动态引入：此时 DEEPSEEK_BASE_URL 已指向假网关
  ({ completeChat } = await import("../lib/ai"));
});

after(async () => { server?.close(); await teardownDb(); });

async function tenantAccount(token: string) {
  const { createAccount } = await import("../lib/api-center/accounts");
  const { markProviderChanged } = await import("../lib/api-center/runtime");
  await createAccount({
    providerId: "deepseek", name: token, apiKey: "sse-test-key", ownerScope: "tenant", tenantId: userId,
    verifyNow: false, quotaTotal: 1_000_000, quotaUsed: 0, quotaUnit: "token", unitCostUsd: 0, maxConcurrency: 2,
  } as never);
  await markProviderChanged();
}

/** 官方账号：`lib/ai.ts` 不带租户上下文，只有这种才看得见 */
async function officialAccount() {
  if (officialReady) return;
  const { createAccount } = await import("../lib/api-center/accounts");
  const { markProviderChanged } = await import("../lib/api-center/runtime");
  await createAccount({
    providerId: "deepseek", name: "sse-official", apiKey: "sse-test-key-official", ownerScope: "official",
    verifyNow: false, quotaTotal: 1_000_000, quotaUsed: 0, quotaUnit: "token", unitCostUsd: 0, maxConcurrency: 2,
  } as never);
  await markProviderChanged();
  officialReady = true;
}

const ask = () => completeChat([{ role: "user", content: "写一封开发信" }], undefined, "write");

test("租户作用域的模型账号对 lib/ai.ts 不可见：抛池错误，不是解析失败", async () => {
  await tenantAccount("sse-tenant-only");
  const before2 = hits;
  await assert.rejects(ask, (err: unknown) => {
    const text = String((err as Error)?.message ?? err);
    // 池错误原文；绝不能长得像「模型没有返回正文」那种解析错误
    assert.match(text, /账号|余额|预算|并发|密钥/, "报错必须是账号池范畴：" + text);
    assert.doesNotMatch(text, /没有返回正文/);
    return true;
  });
  assert.equal(hits, before2, "池子拒了就不该发 HTTP 请求");
});

test("单块 SSE：completeChat 逐字节还原网关给的 JSON", async () => {
  await officialAccount();
  mode = "single";
  const text = await ask();
  assert.equal(text, FIXTURE);
  assert.doesNotThrow(() => JSON.parse(text), "还原出来的必须是合法 JSON");
});

test("CRLF 行尾的 SSE 同样还原（很多网关用 \\r\\n）", async () => {
  await officialAccount();
  mode = "crlf";
  assert.equal(await ask(), FIXTURE);
});

test("跨 read 切块的 SSE 同样还原（半行不能被当整行丢掉）", async () => {
  await officialAccount();
  mode = "split";
  assert.equal(await ask(), FIXTURE);
});
