import { aiBase, aiKey, aiModel, aiModelFor } from "./env";
import { resolveProviderKey } from "./api-center/runtime";
import { waitForAccount, settleAccountLease, failAccountLease, renewAccountLease, poolErrorKind, AccountPoolError } from "./api-center/request-pool";
import { reportCandidate } from "./api-center/scheduler";
import { log } from "./logger";

export type ChatMessage =
  | { role: "system" | "user" | "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type ToolDef = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type Delta =
  | { type: "text"; value: string }
  | { type: "thinking"; value: string }
  | { type: "usage"; value: { prompt: number; completion: number; total: number } }
  | { type: "tool_start"; index: number; id: string; name: string }
  | { type: "tool_args"; index: number; chunk: string }
  | { type: "finish"; reason: string };

export type AiConfig = { base: string; model: string; key: string; managed?: boolean };

/** 大模型配置：DEEPSEEK_* 优先，AI_* 兜底（见 lib/env.ts） */
export function aiConfig(): AiConfig {
  return { base: aiBase().replace(/\/+$/, ""), model: aiModel(), key: aiKey() };
}

/**
 * 大模型配置（异步版，运行时用这个）。
 *
 * 密钥优先取 API管理中心里的独立账户（`deepseek` 供应商），没有账户才回落环境变量。
 * 保留同步版 `aiConfig()` 是给「只想知道有没有配 key」这类纯判断用的；
 * 真正发请求必须走这里，否则后台换了 Key 还得重启才生效。
 *
 * 取账户失败（表未迁移 / 库短暂异常）时静默回落环境变量：一次管理中心的故障不应该让全站模型调用挂掉。
 */
export async function aiConfigResolved(): Promise<AiConfig> {
  const env = aiConfig();
  try {
    const cand = await resolveProviderKey("deepseek");
    if (!cand?.key) return { ...env, managed: true };
    return { ...env, key: cand.key, model: cand.model || env.model, managed: true };
  } catch {
    return { ...env, managed: true };
  }
}

export function estimateTokens(text: string) {
  return Math.max(1, Math.ceil(text.length / 3));
}

/**
 * AI 网关报错 → 给用户看的中文（0056）。原始 JSON 只写服务端日志，不给用户看。
 * 例：403 {"code":"INSUFFICIENT_BALANCE"} 是中转站账户余额用完了，不是用户的SohoGPT2.0积分。
 */
export function friendlyAiError(status: number, detail: string, what = "AI"): string {
  const d = detail.toLowerCase();
  if (/insufficient_balance|insufficient_quota|余额不足|quota|billing|balance/.test(d)) return `${what} 服务额度用完了，请联系管理员充值（没有扣你的积分）`;
  if (status === 401 || /invalid_api_key|unauthorized|invalid token/.test(d)) return `${what} 服务密钥失效，请联系管理员（没有扣你的积分）`;
  if (status === 429 || /rate.?limit|concurrency/.test(d)) return `${what} 服务太忙，请过一会儿再试`;
  if (status === 404 || /model_not_found|does not exist/.test(d)) return `${what} 模型暂时不可用，请联系管理员`;
  if (status >= 500) return `${what} 服务暂时出故障，请稍后再试`;
  return status >= 400 ? `${what} 请求失败（${status}），请稍后再试` : `${what} 请求失败，请稍后再试`;
}

/** 流式调用 OpenAI 兼容接口，逐块产出 delta（文本 / 推理 / 工具调用增量 / 结束原因） */
export async function* streamChat(
  cfg: AiConfig,
  messages: ChatMessage[],
  opts: {
    tools?: ToolDef[];
    signal?: AbortSignal;
    toolChoice?: "auto" | "none";
    maxTokens?: number;
    temperature?: number;
    /** 租约 TTL（默认 10 分钟）。超长工具链可以调大；测试用短值验证续租与停止。 */
    leaseTtlMs?: number;
  } = {},
): AsyncGenerator<Delta> {
  if (!cfg.managed) { yield* streamChatOnce(cfg, messages, opts); return; }
  const tried: string[] = [];
  let last: unknown;
  const leaseTtlMs = Math.max(1000, opts.leaseTtlMs ?? 10 * 60_000);
  for (;;) {
    const lease = await waitForAccount("deepseek", { operation: `model:${cfg.model}`, units: messages.reduce((n, m) => n + estimateTokens(m.content || ""), 0) + (opts.maxTokens || 4096), unit: "token", paid: true, ttlMs: leaseTtlMs, exclude: tried });
    if (!lease) throw last || new AccountPoolError("not_configured", "模型服务暂无满足余额、预算和并发条件的账号");
    tried.push(lease.candidate.accountId);
    let visible = false, finished = false;
    let total: number | undefined;
    // 长对话/长工具链可能超过租约 TTL：跑着就续期，别把并发名额让给下一个请求
    const beat = lease.id ? setInterval(() => { void renewAccountLease(lease.id, leaseTtlMs).catch(() => null); }, Math.max(250, Math.floor(leaseTtlMs / 3))) : null;
    beat?.unref?.();
    try {
      for await (const delta of streamChatOnce({ ...cfg, key: lease.candidate.key }, messages, opts)) {
        if (["text", "thinking", "tool_start", "tool_args"].includes(delta.type)) visible = true;
        if (delta.type === "usage") total = delta.value.total;
        yield delta;
      }
      /**
       * 文字/工具调用已经吐给调用方了，这一轮就算成功。收尾的记账和监控写失败
       * 不能往外抛 —— 抛出去上层会整轮重跑，等于同一段对话付两次钱。
       */
      try {
        await settleAccountLease(lease.id, total === undefined ? {} : { amount: total });
        await reportCandidate(lease.candidate, { ok: true });
      } catch (bookkeeping) {
        log.warn("[ai] 模型调用已成功，但记账/监控写入失败；不再重跑", {
          account: lease.candidate.accountName,
          err: String((bookkeeping as Error)?.message ?? bookkeeping).split("\n")[0]!.slice(0, 160),
        });
        await settleAccountLease(lease.id, {}, "unknown").catch(() => null);
      }
      finished = true;
      return;
    } catch (error) {
      const kind = poolErrorKind(error);
      const unknown = visible || opts.signal?.aborted || kind === "timeout" || (kind === "upstream" && !(error as { status?: number }).status);
      await failAccountLease(lease, error, Boolean(unknown));
      finished = true;
      if (unknown || kind === "invalid_input") throw error;
      last = error;
    } finally {
      if (beat) clearInterval(beat);
      if (!finished) await settleAccountLease(lease.id, {}, "unknown");
    }
  }
}

async function* streamChatOnce(
  cfg: AiConfig,
  messages: ChatMessage[],
  opts: { tools?: ToolDef[]; signal?: AbortSignal; toolChoice?: "auto" | "none"; maxTokens?: number; temperature?: number } = {},
): AsyncGenerator<Delta> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.tools?.length) {
    body.tools = opts.tools;
    // none：工具定义还带着（历史里有工具调用时有的网关要求），但这一轮只许写文字
    body.tool_choice = opts.toolChoice ?? "auto";
  }

  const res = await fetch(`${cfg.base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify(body),
    signal: opts.signal,
  });

  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    console.error("ai upstream error", res.status, detail.slice(0, 300));
    throw Object.assign(new Error(friendlyAiError(res.status, detail)), { status: res.status,
      kind: /余额|额度/.test(friendlyAiError(res.status, detail)) ? "quota" : res.status === 401 ? "auth" : res.status === 403 ? "forbidden" : res.status === 429 ? "rate_limit" : res.status === 400 || res.status === 422 ? "invalid_input" : "upstream" });
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") return;

      let json: Record<string, unknown>;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      // 有的网关流到一半才报错（额度用完、限流），也换成中文
      if (json.error && typeof json.error === "object") {
        const err = json.error as { code?: unknown; type?: unknown; message?: unknown };
        console.error("ai upstream stream error", JSON.stringify(err).slice(0, 300));
        throw new Error(friendlyAiError(500, `${String(err.code ?? "")} ${String(err.type ?? "")} ${String(err.message ?? "")}`));
      }

      const choice = (json.choices as Record<string, unknown>[] | undefined)?.[0] as
        | { delta?: Record<string, unknown>; finish_reason?: string | null }
        | undefined;
      const delta = choice?.delta ?? {};
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        yield { type: "thinking", value: delta.reasoning_content };
      }
      if (typeof delta.content === "string" && delta.content) {
        yield { type: "text", value: delta.content };
      }

      const calls = delta.tool_calls as
        | { index: number; id?: string; function?: { name?: string; arguments?: string } }[]
        | undefined;
      if (Array.isArray(calls)) {
        for (const c of calls) {
          if (c.function?.name) yield { type: "tool_start", index: c.index, id: c.id ?? "", name: c.function.name };
          if (c.function?.arguments) yield { type: "tool_args", index: c.index, chunk: c.function.arguments };
        }
      }

      if (choice?.finish_reason) yield { type: "finish", reason: choice.finish_reason };

      if (json.usage) {
        const u = json.usage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        yield {
          type: "usage",
          value: { prompt: u.prompt_tokens ?? 0, completion: u.completion_tokens ?? 0, total: u.total_tokens ?? 0 },
        };
      }
    }
  }
}

export class AiUnavailableError extends Error {
  constructor(message = "未配置模型密钥（DEEPSEEK_API_KEY），无法生成开发信") {
    super(message);
    this.name = "AiUnavailableError";
  }
}

/**
 * 分任务选模型：DEEPSEEK_MODEL_JUDGE（背调评分、报告、回复意图）、DEEPSEEK_MODEL_WRITE（写开发信/跟进信），
 * 不设就用 DEEPSEEK_MODEL。
 *
 * 找公司/找人/补邮箱**不走模型**：全部由 lib/search 的供应商层（Exa / Hunter / Tavily）取数，
 * 模型只负责挑选结果、写中文简介（completeChat）。所以 DeepSeek 这类只有 Chat Completions 的网关也能跑。
 */
export type AiTask = "judge" | "write";
export function modelFor(task?: AiTask) {
  return task ? aiModelFor(task) : "";
}

/** 非流式补全。没有密钥时直接失败，调用方自己决定是否降级，不套模板。 */

export async function completeChat(messages: ChatMessage[], signal?: AbortSignal, task?: AiTask, options: { maxTokens?: number; temperature?: number } = {}): Promise<string> {
  const base = await aiConfigResolved();
  const cfg = modelFor(task) ? { ...base, model: modelFor(task) } : base;
  if (!cfg.key) throw new AiUnavailableError();
  let text = "";
  for await (const delta of streamChat(cfg, messages, { signal, ...options })) {
    if (delta.type === "text") text += delta.value;
  }
  if (!text.trim()) throw new Error("模型没有返回正文");
  return text;
}

/** 无 API Key 时的本地演示流，用于验证 SSE 链路 */
export async function* mockChat(messages: ChatMessage[], signal?: AbortSignal): AsyncGenerator<Delta> {
  const last = [...messages].reverse().find((m) => m.role === "user");
  const text = typeof last?.content === "string" ? last.content : "";
  const answer = [
    `（演示模式）我已收到你的任务：「${text.slice(0, 60)}」`,
    "",
    "当前没有配置模型密钥，所以这是一段本地占位输出，用来验证流式链路是否正常。",
    "配置 DEEPSEEK_BASE_URL / DEEPSEEK_MODEL / DEEPSEEK_API_KEY 后即可接入真实模型。",
  ].join("\n");
  for (const ch of answer) {
    if (signal?.aborted) return;
    await new Promise((r) => setTimeout(r, 6));
    yield { type: "text", value: ch };
  }
  yield {
    type: "usage",
    value: { prompt: estimateTokens(text), completion: estimateTokens(answer), total: estimateTokens(text) + estimateTokens(answer) },
  };
  yield { type: "finish", reason: "stop" };
}
