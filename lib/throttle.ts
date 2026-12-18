/**
 * 外部服务的「限流排队」与「额度不足」判定。
 *
 * 两件事必须分开（混在一起会把人带偏）：
 *  - **限流 / 并发占满**：对方还好好的，只是现在不接。等一会儿再来就能成 —— 所以要**排队重试**，
 *    等到并发释放或配额窗口滑过去，接着把任务做完，而不是把「等一下就好」变成用户眼里的失败；
 *  - **额度不足**：这个周期内不会再有了（Exa 每月 $10、Hunter 每月 50 credits、Cloudflare 每天
 *    10,000 neurons、Apify 余额/月度额度）。重试一万次也是失败，必须**立刻停**并明确说「额度不足」。
 *
 * 各家的信号不一样，特别注意：
 *  - Exa 额度耗尽返回 **402**，限流才是 429；
 *  - Hunter **超速率返回 403**（官方文档明确），额度耗尽返回 429 且 errors[0].id / details 里写
 *    「You have reached your usage limit」；
 *  - Cloudflare 429 有两种语义，靠文案区分（`daily free allocation` = 额度，其余 = 限流）；
 *  - Apify 额度问题走 402 或 error.type 里带 insufficient / monthly-usage。
 *
 * 只看状态码不够，所以 `looksLikeQuota` 认文案。兜底原则：**判不准时按「限流」处理**
 * （多等一会儿最多浪费几十秒，误判成额度不足会让用户以为要充值）。
 */

export type ThrottlePolicy = {
  /** 最多试几次（含第一次） */
  maxAttempts: number;
  /** 第一次退避的基数 */
  baseMs: number;
  /** 单次退避上限 */
  capMs: number;
  /** 全部重试累计最多等多久，超了就当这次任务失败 */
  maxWaitMs: number;
};

const num = (raw: string | undefined, dflt: number) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

/**
 * 每个调用点一套策略，可用 `THROTTLE_<NAME>_MAX_WAIT_MS` / `_MAX_ATTEMPTS` 覆盖。
 * 默认值的量级考虑：
 *  - 搜索是同步链路（用户/托管在等），排队太久反而更糟 → 25 秒封顶；
 *  - 采集平台一次 run 要几十秒，等 40 秒换一次不用重来是划算的；
 *  - 自建抓取是本地并发池，等太久会把整轮拖死 → 15 秒。
 */
export const THROTTLE = {
  search: { maxAttempts: 4, baseMs: 800, capMs: 8_000, maxWaitMs: 25_000 },
  actors: { maxAttempts: 4, baseMs: 2_000, capMs: 10_000, maxWaitMs: 40_000 },
  image: { maxAttempts: 3, baseMs: 3_000, capMs: 15_000, maxWaitMs: 30_000 },
  crawl: { maxAttempts: 3, baseMs: 1_000, capMs: 6_000, maxWaitMs: 15_000 },
} as const;

export type ThrottleName = keyof typeof THROTTLE;

export function throttlePolicy(name: ThrottleName): ThrottlePolicy {
  const base = THROTTLE[name];
  const key = name.toUpperCase();
  return {
    maxAttempts: Math.max(1, Math.floor(num(process.env[`THROTTLE_${key}_MAX_ATTEMPTS`], base.maxAttempts))),
    baseMs: Math.max(1, num(process.env[`THROTTLE_${key}_BASE_MS`], base.baseMs)),
    capMs: Math.max(1, num(process.env[`THROTTLE_${key}_CAP_MS`], base.capMs)),
    maxWaitMs: num(process.env[`THROTTLE_${key}_MAX_WAIT_MS`], base.maxWaitMs),
  };
}

/**
 * 这段错误信息是不是「额度用完了」。
 *
 * 只认明确的额度措辞，别把 `rate limit` 也算进来 —— 那是最常见的误判。
 *
 * 2026-11-20 补：Hunter 免费版把搜到的额度耗尽回成
 * `You've reached the limit for the number of searches per billing period included in your plan.`
 * 原来的词表只认 `reached your usage limit`，认不出这句 → 被判成限流 → 每个域名白重试 4 次，
 * 额度耗尽后还在无限重试。所以把「按计费周期」「搜索次数」这几种说法也认进来。
 */
const QUOTA_RE =
  /(daily free allocation|used up your daily|reached your usage limit|reached the limit for|billing period|number of searches|included in your plan|usage[- ]limit|monthly[- ]usage|not[- ]enough[- ]usage|insufficient|out of credits|credit balance|credit limit|quota exceeded|exceeded your quota|余额不足|额度不足|额度已用完|已用完)/i;

export function looksLikeQuota(detail: string): boolean {
  return QUOTA_RE.test(String(detail ?? ""));
}

/** Retry-After 支持两种写法：秒数（`120`）和 HTTP 日期。认不出返回 0。 */
export function parseRetryAfter(headers: Headers | null | undefined, now = Date.now()): number {
  const raw = headers?.get("retry-after")?.trim();
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(Math.round(secs * 1000), 10 * 60_000);
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return 0;
  return Math.max(0, Math.min(at - now, 10 * 60_000));
}

/**
 * 这次该等多久。对方给了 Retry-After 就听它的（这是最准的信号），
 * 否则指数退避 + 20% 抖动（避免同一批任务在同一秒集体重试，把刚释放的并发又挤爆）。
 *
 * Retry-After **不按 capMs 截断**：capMs 管的是我们自己估算的指数退避，而 Retry-After 是对方
 * 明确告知的窗口，猜小它只会白烧一次重试次数。等不等得起交给 `maxWaitMs` 预算判断。
 */
export function backoffMs(attempt: number, policy: Pick<ThrottlePolicy, "baseMs" | "capMs">, retryAfterMs = 0): number {
  if (retryAfterMs > 0) return retryAfterMs;
  const exp = Math.min(policy.capMs, policy.baseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.round(exp * 0.2 * (Math.random() * 2 - 1));
  // 抖动后仍不能突破 capMs —— 否则「上限」就不是上限了
  return Math.min(policy.capMs, Math.max(50, exp + jitter));
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

export type ThrottleVerdict = {
  /** 等一会儿再来就能成 */
  throttled: boolean;
  /** 这个周期内不会有了：立刻停 */
  quota: boolean;
  /** 对方通过 Retry-After 告诉我们要等多久 */
  retryAfterMs?: number;
  /**
   * 这类错误最多允许试几次（只能收紧，不能超过 policy.maxAttempts）。
   *
   * 用途：同样是「可以重试」，代价不一样 —— 限流是排队等对方腾出名额，多等几轮值得；
   * 对方 5xx 是自己坏了，多试几次只是让用户多等十几秒，所以给个更小的次数。
   */
  maxAttempts?: number;
};

export type RetryOptions = {
  policy: ThrottlePolicy;
  /** 从异常里读出限流/额度的语义 */
  classify: (e: unknown) => ThrottleVerdict;
  /** 每次真的要等之前回调一次（打日志、测试断言用） */
  onWait?: (delayMs: number, attempt: number, e: unknown) => void;
  /** 注入 sleep，测试里换成假的就能瞬间跑完 */
  wait?: (ms: number) => Promise<void>;
};

/** 排队等到成功的本次结果，或者把最后一次的错误原样抛出去 */
export async function retryThrottled<T>(run: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const { policy, classify } = opts;
  const wait = opts.wait ?? sleep;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(attempt);
    } catch (e) {
      const v = classify(e);
      // 额度不足：重试没有意义，立刻抛给上层去提示「额度不足」
      if (v.quota) throw e;
      if (!v.throttled) throw e;
      const limit = Math.min(policy.maxAttempts, v.maxAttempts ?? policy.maxAttempts);
      if (attempt >= limit) throw e;
      const delay = backoffMs(attempt, policy, v.retryAfterMs ?? 0);
      // 排队预算用完：这次任务失败，但错误保持原样（上层能看出是限流而不是业务失败）。
      // 对方要求的等待超过预算也走这里 —— 与其硬等一个远超预期的窗口，不如把「现在不行」如实报上去
      if (waited + delay > policy.maxWaitMs) throw e;
      opts.onWait?.(delay, attempt, e);
      await wait(delay);
      waited += delay;
    }
  }
}
