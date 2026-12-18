/** 与 lib/ai.ts 的 ToolCall 结构兼容；无项目内依赖，可独立复制。 */
export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

/**
 * chunks 是同一次响应的原始 SSE 文本片段（含 data: 和换行），可在任意字符处切分。
 * 只组装 choice 0，与当前 streamChat 的单候选请求一致；按 tool index 升序返回。
 * arguments 原样拼接（包括空串），不 JSON.parse、不补 {}，不执行工具。
 * 忽略坏 JSON/无效增量；[DONE] 后停止。EOF 时也处理尚无空行结尾的最后一个事件。
 * 没有 [DONE] 或流中途结束时返回已收集的部分数据，不保证 arguments 是完整 JSON。
 */
export function assembleToolCalls(chunks: string[]): ToolCall[] {
  const calls = new Map<number, ToolCall>();
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

  // 返回 true 表示收到 [DONE]。SSE 多个 data 行通过换行连接。
  const consume = (data: string[]): boolean => {
    if (data.length === 0) return false;
    const payload = data.join("\n");
    if (payload.trim() === "[DONE]") return true;

    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return false;
    }
    if (!isRecord(event) || !Array.isArray(event.choices)) return false;
    const choice = event.choices.find(
      (item: unknown) => isRecord(item) && item.index === 0,
    ) ?? event.choices[0];
    if (!isRecord(choice) || (choice.index !== undefined && choice.index !== 0)) return false;
    const delta = choice.delta;
    if (!isRecord(delta) || !Array.isArray(delta.tool_calls)) return false;

    for (const part of delta.tool_calls) {
      if (!isRecord(part)) continue;
      const index = part.index;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) continue;
      if (part.type !== undefined && part.type !== "function") continue;
      const fn = isRecord(part.function) ? part.function : {};
      if (typeof part.id !== "string" && typeof fn.name !== "string" && typeof fn.arguments !== "string") continue;

      let call = calls.get(index);
      if (!call) {
        call = { id: "", type: "function", function: { name: "", arguments: "" } };
        calls.set(index, call);
      }
      // id 是标识符而非 arguments 片段；允许元数据晚于参数到达。
      if (typeof part.id === "string" && part.id) call.id = part.id;
      if (typeof fn.name === "string") call.function.name += fn.name;
      if (typeof fn.arguments === "string") call.function.arguments += fn.arguments;
    }
    return false;
  };

  let data: string[] = [];
  // 先连接传输片段，避免将网络 chunk 边界误当成 SSE 事件边界。
  const lines = chunks.join("").replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  for (const line of lines) {
    if (line === "") {
      if (consume(data)) {
        data = [];
        break;
      }
      data = [];
    } else if (line === "data" || line.startsWith("data:")) {
      data.push(line === "data" ? "" : line.slice(5).replace(/^ /, ""));
    }
    // 注释、event、id 和 retry 等 SSE 字段不包含工具增量。
  }
  consume(data);
  return [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
}
