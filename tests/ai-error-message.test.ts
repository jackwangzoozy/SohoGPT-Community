import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { friendlyAiError, streamChat } from "../lib/ai";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("AI 网关报错给用户看中文，不露原始 JSON", () => {
  const raw = '{"code":"INSUFFICIENT_BALANCE","message":"Insufficient account balance"}';
  assert.equal(friendlyAiError(403, raw), "AI 服务额度用完了，请联系管理员充值（没有扣你的积分）");
  assert.match(friendlyAiError(401, "invalid_api_key"), /密钥/);
  assert.match(friendlyAiError(429, ""), /太忙/);
  assert.match(friendlyAiError(502, "<html>bad gateway</html>"), /暂时出故障/);
  assert.match(friendlyAiError(400, "", "联网搜索"), /^联网搜索/);
});

test("对话流：403 余额不足时抛出的错误是中文，没有 HTTP 和 JSON", async () => {
  const raw = '{"code":"INSUFFICIENT_BALANCE","message":"Insufficient account balance"}';
  globalThis.fetch = (async () => new Response(raw, { status: 403 })) as typeof fetch;
  const origErr = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      async () => {
        for await (const _ of streamChat({ base: "http://ai.test", key: "k", model: "m" } as never, [{ role: "user", content: "hi" }])) void _;
      },
      (e: Error) => {
        assert.equal(e.message, "AI 服务额度用完了，请联系管理员充值（没有扣你的积分）");
        assert.doesNotMatch(e.message, /HTTP|INSUFFICIENT|\{/);
        return true;
      },
    );
  } finally {
    console.error = origErr;
  }
});
