/**
 * 搜索服务的 HTTP 客户端：统一超时、错误分类、中文提示、限流排队重试。
 *
 * 分类的意义（三件事不能混）：
 *  1. “主服务确实没有结果” → 可以兜底，也可以直接告诉用户搜不到；
 *  2. “主服务被限流了” → **等一会儿重试**（`lib/throttle.ts`），别急着换服务：换过去多半也慢，
 *     而且用户看到的是“搜索服务异常”，其实是完全可以自愈的；
 *  3. “额度用完了” → 立刻停，明确说额度不足。重试到天亮也不会成。
 *
 * 各家的状态码口径不一样，所以这里不只看状态码，还看 body 文案：
 *  - Exa：402 = 额度耗尽，429 = 限流；
 *  - Hunter：**403 = 超速率**（官方文档原话），429 = 额度用完；账户被风控时也是 429（restricted_account，
 *    这个是业务限制不是限流，交给上层当鉴权/风控处理）；
 *  - Tavily：429 = 限流 / 额度。
 *
 * 错误信息里只有服务名和原因，不带 URL 参数和密钥。
 */
import type { SearchProvider } from "./types";
import { searchTimeoutMs } from "@/lib/env";
import { looksLikeQuota, parseRetryAfter, retryThrottled, throttlePolicy } from "@/lib/throttle";
import { noteRequestUsage } from "@/lib/api-center/request-usage";

export type ProviderErrorKind =
  | "not_configured"
  | "auth"
  | "forbidden"
  | "rate_limit"
  | "quota"
  | "timeout"
  | "invalid_input"
  | "upstream";

export const PROVIDER_LABEL: Record<SearchProvider, string> = {
  exa: "Exa",
  tavily: "Tavily",
};

export class ProviderError extends Error {
  constructor(
    public provider: SearchProvider,
    public kind: ProviderErrorKind,
    message: string,
    public status = 0,
    /** 对方通过 Retry-After 要求的等待时长（毫秒） */
    public retryAfterMs = 0,
  ) {
    super(message);
    this.name = "ProviderError";
  }

  /** 值得换个服务再试的错误。`quota` 故意不在这里：额度不足换谁都没用，得让用户去充值/等周期 */
  get retryable() {
    return this.kind === "rate_limit" || this.kind === "timeout" || this.kind === "upstream";
  }

  /** 等一会儿就能好（区别于额度不足） */
  get throttled() {
    return this.kind === "rate_limit";
  }
}

/**
 * 状态码 + body 文案 → 错误类型。
 * 判不准时按 rate_limit（多等几十秒的代价，比误报“要充值”小得多）。
 */
function kindOf(status: number, detail = ""): ProviderErrorKind {
  if (status === 401) return "auth";
  if (status === 402) return "quota";
  if (status === 429) {
    // 额度用完与限流有时是同一个码，靠 body 文案区分
    if (looksLikeQuota(detail)) return "quota";
    return "rate_limit";
  }
  // 有些供应商用 403 表示「超速率」而不是 429，
  // 也可能用 403 表示「密钥没权限」，靠文案区分：提到速率/太多请求才算限流。
  if (status === 403) return /rate.?limit|too many requests|请求过多|频率/i.test(detail) ? "rate_limit" : /invalid.?api.?key|invalid.?token|unauthorized|authentication|restricted_account/i.test(detail) ? "auth" : "forbidden";
  if (status === 400 || status === 422) return "invalid_input";
  return "upstream";
}

function pretty(provider: SearchProvider, kind: ProviderErrorKind, status: number): string {
  const name = PROVIDER_LABEL[provider];
  switch (kind) {
    case "not_configured":
      return `未配置 ${name} 密钥`;
    case "forbidden":
      return `${name} 当前账号不具备此接口权限（${status || 403}）`;
    case "auth":
      return `${name} 密钥无效或账户被限制（${status || 401}）`;
    case "quota":
      return `${name} 额度不足（${status || 402}）：这个周期内不会再有了，重试无效，请充值或等下个周期恢复`;
    case "rate_limit":
      return `${name} 请求过快被限流（${status || 429}）`;
    case "invalid_input":
      return `${name} 请求参数被拒绝（${status || 400}）`;
    case "timeout":
      return `${name} 响应超时`;
    default:
      return `${name} 服务暂时不可用（${status || "5xx"}）`;
  }
}

/** 单次请求，不重试。限流的重试在这一层之上做，避免两处各退避一次把节奏打乱。 */
async function requestOnce(
  provider: SearchProvider,
  url: string,
  init: RequestInit,
  timeoutMs?: number,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs ?? searchTimeoutMs()) });
  } catch (e) {
    const name = (e as Error).name;
    const kind: ProviderErrorKind = name === "TimeoutError" || name === "AbortError" ? "timeout" : "upstream";
    throw new ProviderError(provider, kind, pretty(provider, kind, 0));
  }

  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  if (!res.ok) {
    // 有些服务把原因放在 body 里（Hunter 的 usage limit、Exa 的 quota 都写在这儿），
    // 状态码之外还要看文案才能分清限流和额度
    const detail = typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body ?? {}).slice(0, 300);
    const kind = kindOf(res.status, detail);
    console.warn(`[search] ${PROVIDER_LABEL[provider]} ${res.status} ${kind}`, detail);
    throw new ProviderError(provider, kind, pretty(provider, kind, res.status), res.status, parseRetryAfter(res.headers));
  }
  noteRequestUsage(res);
  return body;
}

/**
 * POST/GET JSON，统一处理超时与非 2xx。
 * **限流会自动排队重试**（默认最多 4 次、累计 25 秒，可用 THROTTLE_SEARCH_* 调），
 * 额度不足则立刻抛出，不浪费任何一次请求。
 *
 * 2026-11-20（V2.0.1）：超时 / 5xx 也允许重试**一次**。
 * 原来 `classify` 只认 rate_limit，`ProviderError.retryable` 里的 timeout/upstream 在搜索层等于没用 ——
 * 一次网络抖动就直接切到付费兜底（审计结论 #4）。只给一次机会：对方真挂了的话，第二次仍然会失败，
 * 那时再兜底，不会把「等服务恢复」变成无限重试。
 */
export async function jsonRequest(
  provider: SearchProvider,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<unknown> {
  const { timeoutMs, ...rest } = init;
  return retryThrottled(() => requestOnce(provider, url, rest, timeoutMs), {
    policy: throttlePolicy("search"),
    classify: (e) => {
      if (!(e instanceof ProviderError)) return { throttled: false, quota: false };
      return {
        throttled: e.kind === "rate_limit" || e.kind === "timeout" || e.kind === "upstream",
        quota: e.kind === "quota",
        retryAfterMs: e.retryAfterMs,
        // 瞬时故障只再试一次；限流按 policy 的次数排队
        maxAttempts: e.kind === "timeout" || e.kind === "upstream" ? 2 : undefined,
      };
    },
    onWait: (delay, attempt, e) => {
      const err = e as ProviderError;
      console.warn(`[search] ${PROVIDER_LABEL[provider]} ${err.kind}，${delay}ms 后第 ${attempt + 1} 次尝试（${err.status || "-"}）`);
    },
  });
}

/** 把 ProviderError 压成一行日志/记录用的字符串（不含密钥） */
export function describeError(e: unknown): string {
  if (e instanceof ProviderError) return `${e.provider}/${e.kind}: ${e.message}`;
  return (e as Error)?.message ?? "未知错误";
}
