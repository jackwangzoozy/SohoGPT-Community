import assert from "node:assert/strict";
import test from "node:test";
import { assembleToolCalls, type ToolCall } from "../lib/assemble-tool-calls";

const event = (tool_calls: unknown[]) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls } }] })}\n\n`;
const call = (id: string, name: string, args: string): ToolCall =>
  ({ id, type: "function", function: { name, arguments: args } });
const start = (index: number, id: string, name: string, args = "") =>
  ({ index, id, type: "function", function: { name, arguments: args } });
const args = (index: number, value: string) => ({ index, function: { arguments: value } });

test("单工具 arguments 跨多个事件续接", () => {
  assert.deepEqual(assembleToolCalls([
    event([start(0, "call_1", "weather", '{"city":')]),
    event([args(0, '"上海"')]), event([args(0, "}")]), "data: [DONE]\n\n",
  ]), [call("call_1", "weather", '{"city":"上海"}')]);
});

test("双工具交错增量，参数不串线", () => {
  assert.deepEqual(assembleToolCalls([
    event([start(0, "a", "weather", '{"city":'), start(1, "b", "search", '{"q":')]),
    event([args(1, '"供应商"'), args(0, '"杭州"')]),
    event([args(0, "}"), args(1, "}")]),
  ]), [call("a", "weather", '{"city":"杭州"}'), call("b", "search", '{"q":"供应商"}')]);
});

test("空 arguments 与未提供 arguments 均保留为空串", () => {
  assert.deepEqual(assembleToolCalls([event([
    start(0, "a", "ping"), { index: 1, id: "b", function: { name: "pong" } },
  ]), event([args(0, "")])]), [call("a", "ping", ""), call("b", "pong", "")]);
});

test("乱序且稀疏的 index 按数字升序输出", () => {
  assert.deepEqual(assembleToolCalls([
    event([start(10, "c", "third", "3"), start(2, "b", "second", "2")]),
    event([start(0, "a", "first", "1"), args(10, "0")]),
  ]), [call("a", "first", "1"), call("b", "second", "2"), call("c", "third", "30")]);
});

test("网络可在 data、JSON、转义字符、CRLF 和 DONE 的任意位置断开", () => {
  const value = JSON.stringify({ q: '中文\n"quoted"\\path😀' });
  const wire = (event([start(0, "a", "search", value)]) + "data: [DONE]\n\n").replace(/\n/g, "\r\n");
  // 遍历每一个双片段切分点，包括 UTF-16 代理项之间。
  for (let i = 0; i <= wire.length; i++) {
    assert.deepEqual(assembleToolCalls([wire.slice(0, i), wire.slice(i)]), [call("a", "search", value)]);
  }
  assert.deepEqual(assembleToolCalls(wire.split("")), [call("a", "search", value)]);
});

test("同一个 chunk 可含多个事件；DONE 后的事件全部忽略", () => {
  assert.deepEqual(assembleToolCalls([
    event([start(0, "a", "ping", "{")]) + event([args(0, "}")]) +
    "data: [DONE]\n\n" + event([args(0, "BAD"), start(1, "b", "ignored")]),
  ]), [call("a", "ping", "{}")]);
});

test("忽略文本、推理、usage、finish 和心跳，不把 finish_reason 当 DONE", () => {
  const other = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
  assert.deepEqual(assembleToolCalls([
    ": heartbeat\n\nevent: message\nid: 123\nretry: 1000\n\n",
    other({ choices: [{ delta: { content: "hi", reasoning_content: "thinking" }, finish_reason: null }] }),
    event([start(0, "a", "ping", "{")]),
    other({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    other({ choices: [], usage: { total_tokens: 10 } }), event([args(0, "}")]),
  ]), [call("a", "ping", "{}")]);
});

test("支持 BOM、多个 data 行及没有末尾换行的事件", () => {
  const json = JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [start(0, "a", "ping", "{}")] } }] });
  assert.deepEqual(assembleToolCalls([
    `\uFEFFdata: {\rdata: ${json.slice(1)}`,
  ]), [call("a", "ping", "{}")]);
});

test("坏 JSON、异常结构和非法 index 不影响后续有效事件", () => {
  assert.deepEqual(assembleToolCalls([
    "data: broken\n\ndata: null\n\ndata: {}\n\ndata: []\n\n",
    event([null, { index: -1 }, { index: 1.5 }, { index: "0" }, { index: 0 },
      { index: 0, type: "custom", function: { name: "ignored" } }, start(0, "a", "ping", "{}")]),
  ]), [call("a", "ping", "{}")]);
});

test("参数先到、元数据后到及函数名分片", () => {
  assert.deepEqual(assembleToolCalls([
    event([args(0, '{"x":')]), event([start(0, "a", "get_", "1")]),
    event([{ index: 0, function: { name: "value", arguments: "}" } }]),
  ]), [call("a", "get_value", '{"x":1}')]);
});

test("仅处理 choice 0，避免不同候选相同 tool index 混合", () => {
  assert.deepEqual(assembleToolCalls([`data: ${JSON.stringify({ choices: [
    { index: 1, delta: { tool_calls: [start(0, "bad", "ignored", "bad")] } },
    { index: 0, delta: { tool_calls: [start(0, "a", "ping", "{}")] } },
  ] })}\n\n`]), [call("a", "ping", "{}")]);
});

test("空流及仅 DONE 返回空数组；中断流保留原始部分参数", () => {
  assert.deepEqual(assembleToolCalls([]), []);
  assert.deepEqual(assembleToolCalls(["data: [DONE]"]), []);
  assert.deepEqual(assembleToolCalls([event([start(0, "a", "ping", '{"partial":')])]),
    [call("a", "ping", '{"partial":')]);
});
