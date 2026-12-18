import { apifyBase, apifyConfigured, apifyToken } from "@/lib/env";
import { parseRetryAfter, retryThrottled, throttlePolicy } from "@/lib/throttle";
import { accountCandidateById, accountCandidates, envKeyIsRegisteredAccount, reportCandidate, type AccountCandidate } from "@/lib/api-center/scheduler";
import { log } from "@/lib/logger";
import { claimAccount, bindAccountResource, failAccountLease, settleAccountLease, settleAccountResource } from "@/lib/api-center/request-pool";
/**
 * 采集平台（actor 市场）HTTP 客户端。
 *
 * - 只在服务端使用；密钥优先取 API管理中心里的独立账户，没有账户时回落环境变量 APIFY_TOKEN（兼容旧部署），
 *   地址可用 APIFY_API_BASE 覆盖（测试用本地假服务）。
 * - 一个 Key = 一个独立账户：某个账户额度耗尽/密钥失效时自动换下一个，全部不可用才报错。
 * - 对外返回与供应商无关的结构（ActorSummary / ActorDetail / ProviderRun），错误统一成 ProviderError，
 *   message 是给模型和用户看的中文、可操作的提示，不含供应商名称与密钥。
 */

export const providerBase = () => apifyBase();
export const providerConfigured = () => apifyConfigured();

export type ProviderErrorCode =
  | "not_configured"
  | "not_found"
  | "invalid_input"
  | "insufficient_funds"
  | "rate_limited"
  | "auth"
  | "timeout"
  | "upstream"
  /** 平台拒绝了这一次请求（输入、预算、actor 不可用），但账户本身还能用 —— 不许拿它给账户记失败 */
  | "call_rejected"
  /** 这个运行 / 这个 actor 不属于当前账户（跨账户读别人的 run 会被 403 insufficient-permissions） */
  | "forbidden"
  /** 平台回了 402，但读不到账户用量（探测接口超时或不可用）—— 真假未知，不许给账户记失败 */
  | "quota_unknown"
  /**
   * 平台资源被占满：运行内存池 / 并发 job 数（免费版每账户 16GB 内存池、5 个并发 job）。
   * 平台把这类也用 **402** 报出来（`actor-memory-limit-exceeded`），和「没钱」长得一模一样，
   * 但含义完全相反：钱还在，只是现在排不下。等前面的跑完、或换一个账户（各有各的 16GB）就能起。
   */
  | "resource_limit"
  /** 账户池里已经没有任何可用的独立账户了（都是额度耗尽/密钥失效），别再拿环境变量那把重复撞 */
  | "accounts_exhausted";

export class ProviderError extends Error {
  constructor(
    public code: ProviderErrorCode,
    message: string,
    public httpStatus = 0,
    /** 对方通过 Retry-After 要求的等待时长（毫秒） */
    public retryAfterMs = 0,
  ) {
    super(message);
  }
  /** 值得换备用 actor / 稍后重试的错误 */
  get retryable() {
    return this.code === "not_found" || this.code === "upstream" || this.code === "timeout" || this.code === "rate_limited" || this.code === "resource_limit";
  }
  /** 等一会儿就能好（区别于账户额度不足） */
  get throttled() {
    return this.code === "rate_limited";
  }
}

/** actor id 规范化：允许 `user/name`、`user~name` 或 17 位平台 id；返回 URL 用的 `user~name` */
export function normalizeActorId(raw: string): string | null {
  const v = String(raw ?? "").trim();
  if (/^[A-Za-z0-9]{17}$/.test(v)) return v;
  const m = /^([A-Za-z0-9][\w.-]{0,59})[~/]([A-Za-z0-9][\w.-]{0,99})$/.exec(v);
  return m ? `${m[1]}~${m[2]}` : null;
}
/** 展示/落库用的 `user/name` 形式 */
export const displayActorId = (id: string) => id.replace("~", "/");

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const s = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * 可用的采集账户（按调度策略排好序）。
 *
 * 数据库里有账户就只用账户；一个账户都没有时才回落环境变量 —— 和搜索层同一套兼容规则，
 * 升级当天不会因为「还没在后台加 Key」而停摆。
 */
async function credentials(free = false): Promise<AccountCandidate[]> {
  let list: AccountCandidate[] = [];
  try {
    list = await accountCandidates("apify", { free });
  } catch (e) {
    // 账户表不可用（迁移没跑 / 库短暂异常）：先记一条，再走下面的环境变量兜底，不要让采集整体挂掉
    log.warn("[actors] 账户表不可用，改用环境变量密钥", { message: String((e as Error)?.message ?? e).slice(0, 160) });
  }
  if (list.length) return list;

  const env = apifyToken();
  if (!env) return [];

  /**
   * 环境变量那把 Key 如果就是**某个已登记账户本人**，它不算「另一路兜底」，而是同一张卡的第二次尝试。
   *
   * 线上就是这样：`APIFY_API_TOKEN` 与「主账号」的密钥指纹完全一致（2026-11-22 实测）。于是
   * 「账户全部不可用 → 回落到环境变量」的结果是：刚被判定额度耗尽的主账号又被原样撞一次，
   * 白打一个请求、刷一条看不懂的错误，还掩盖了「真的没有账户可用」这个事实。
   * 判重不需要解密：账户表里存着 sha256 指纹。
   */
  const duplicated = await envKeyIsRegisteredAccount("apify", env).catch(() => false);
  if (duplicated) {
    throw new ProviderError(
      "accounts_exhausted",
      "采集平台的所有独立账户目前都不可用（额度耗尽或密钥失效），已停止发起新的采集。请到「API 凭据」查看原因，或补充一个新的账户。",
    );
  }
  return [{ accountId: "", accountName: "Apify（环境变量）", providerId: "apify", key: env, source: "env" }];
}

async function callOnce(path: string, init: RequestInit & { timeoutMs?: number }, token: string): Promise<unknown> {
  if (!token) throw new ProviderError("not_configured", "采集服务未配置：管理员需要在服务端设置采集平台密钥后才能使用。");
  let res: Response;
  try {
    res = await fetch(`${providerBase()}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(init.timeoutMs ?? 25_000),
    });
  } catch (e) {
    const name = (e as Error).name;
    if (name === "TimeoutError" || name === "AbortError") throw new ProviderError("timeout", "采集平台响应超时，请稍后重试。");
    throw new ProviderError("upstream", "无法连接采集平台，请稍后重试。");
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (res.ok) return body;

  const err = obj(obj(body).error);
  const type = s(err.type);
  const detail = s(err.message).slice(0, 300);
  throw classifyPlatformError(res.status, type, detail, parseRetryAfter(res.headers));
}

/**
 * 平台文案里「这是密钥的问题」的特征。
 *
 * 只认这些，是因为 403 有两大类、后果完全相反：
 *  - `Invalid token` / `user-or-token-not-found` → 密钥真坏了，该隔离，要人换 Key；
 *  - `insufficient-permissions`（读别人账户建的 run、actor 不给这个账户用）→ **密钥是好的**，
 *    拿它给账户记 `auth_failed` 会把一个好账户永久踢出调度（2026-11-22：备用号躺了一整天）。
 * 所以默认按「没权限」处理，只有文案明确指向凭据才判 `auth`。
 */
const AUTH_HINT = /invalid token|token (?:is )?(?:invalid|expired|revoked)|invalid api key|api key (?:is )?(?:invalid|revoked)|not authenticated|authenticat|user-or-token-not-found|user (?:was )?not found|missing (?:token|api key)|unauthori[sz]ed/i;

/**
 * 把平台返回的 HTTP 错误归类成 ProviderError。
 *
 * 抽成纯函数是为了能单测：这条分支判错的代价不是「报错文案难看」，而是
 * 「一个好账户被永久移出调度」，只能在测试里把每种响应都钉死。
 */
export function classifyPlatformError(status: number, type: string, detail: string, retryAfterMs = 0): ProviderError {
  const hint = `${type} ${detail}`;
  if (status === 404) return new ProviderError("not_found", "找不到这个 actor（id 错误、已下架或无权访问）。", 404);
  /**
   * 并发占满必须**排在 403 之前**判：它在平台侧也是 403，但和密钥、额度都无关，
   * 等前面的 run 结束就能起。以前这段排在鉴权后面，于是「并发满了」被记成「密钥失效」，
   * 又把好账户踢出调度（同一个坑的第二种走法）。
   */
  if (/concurrent|too many.*runs|running.*limit/i.test(hint))
    return new ProviderError(
      "rate_limited",
      "采集平台的并发名额已满（免费版是每账户 5 个并发运行），已排队等前面的任务结束。",
      status,
      retryAfterMs,
    );
  if (status === 401) return new ProviderError("auth", "采集服务密钥无效或没有权限（也可能是需要订阅的付费 actor）。", 401);
  if (status === 403) {
    if (AUTH_HINT.test(hint)) return new ProviderError("auth", "采集服务密钥无效或没有权限（也可能是需要订阅的付费 actor）。", 403);
    return new ProviderError(
      "forbidden",
      `采集平台拒绝了这个账户访问该资源（不是密钥失效，是这个 actor/运行不归它）：${detail || type || "403"}`,
      403,
    );
  }
  /**
   * 402 有两种完全不同的含义，必须分开：
   *
   *  - `actor-memory-limit-exceeded` / 并发 job 满：**资源排不下**，钱还在。
   *    免费版每账户 16GB 内存池，而 playwright 渲染的抓取默认一个 run 就要 8GB ——
   *    两个并发就把池子占满，第三个起不来。2026-11-24 线上就是这样：账户还剩 $6.4，
   *    却被判成「余额不足」，于是内容抓取的浏览器兜底一整天没起来过。
   *  - 其余 402：余额/月度额度相关（下面那条）。
   * 判定顺序很重要：资源类必须排在 402 兜底之前。
   */
  if (/memory[-_ ]?limit|exceed the memory|maximum.*memory|actor-jobs-limit|concurrent[-_ ]?jobs/i.test(hint)) {
    return new ProviderError(
      "resource_limit",
      `采集平台的运行资源被占满了（免费版每账户 16GB 内存池、5 个并发）：${detail || type || "资源不足"}。不是余额问题，前面的任务跑完或换个账户就能起。`,
      status,
      retryAfterMs,
    );
  }
  if (status === 402 || /not-enough-usage|insufficient-funds|insufficient-balance|usage-limit|monthly-usage/i.test(type))
    return new ProviderError(
      "insufficient_funds",
      // 把平台自己的说法带上：不带的话，出了别的 402 就只能靠猜（11-24 就猜错过一次）
      `采集平台账户余额或月度额度不足（${type || status}${detail ? `：${detail}` : ""}），本次未启动、不会扣费。请联系管理员充值或调高额度。`,
      status,
    );
  if (status === 429) return new ProviderError("rate_limited", "采集平台限流，已自动排队重试。", 429, retryAfterMs);
  if (status === 400 && /input|schema|validation/i.test(hint))
    return new ProviderError("invalid_input", `平台拒绝了输入参数：${detail || "格式不符合要求"}`, 400);
  if (status === 400) return new ProviderError("invalid_input", `平台拒绝了请求：${detail || "参数错误"}`, 400);
  return new ProviderError("upstream", `采集平台暂时不可用（HTTP ${status}），请稍后重试。`, status);
}

/**
 * 402 到底是「账户真没钱」还是「这一次请求被拒」。
 * 读不到用量时给 `unknown` —— 不许因为一次探测失败就把账户判死。
 */
export function judgeQuota(usage: { used: number | null; limit: number | null }): "headroom" | "exhausted" | "unknown" {
  if (usage.used == null) return "unknown";
  if (usage.limit == null) return "headroom"; // 免费计划没有硬上限，$10 只是自动充值阈值
  return usage.used < usage.limit - 0.01 ? "headroom" : "exhausted";
}

/**
 * 还能花多少美元（读不到就是 null）。
 *
 * 2026-11-25 复盘：只看 `maxMonthlyUsageUsd` 会得出「还有 $5.69，没问题」的错误结论 ——
 * 平台真正用来卡启动的是「本次任务的**估价**」加在已用额度上会不会超过上限。
 * 免费计划（`plan.monthlyUsageCreditsUsd = $5`）下，一次要查 10 个域名的付费 actor 估价足以顶到天花板，
 * 平台就回 `By launching this job you will exceed your limit`。所以这里把余量算出来给门控用。
 */
export function headroomOf(usage: { used: number | null; limit: number | null }): number | null {
  if (usage.used == null || usage.limit == null) return null;
  return Math.max(0, usage.limit - usage.used);
}

/** 给用户看的一句话额度对账 */
export function quotaLine(usage: { used: number | null; limit: number | null }) {
  if (usage.used == null) return "读不到账户用量";
  const left = headroomOf(usage);
  return left == null
    ? `账户已用 $${usage.used.toFixed(2)}（额度不限）`
    : `账户已用 $${usage.used.toFixed(2)} / $${usage.limit!.toFixed(2)}，还剩 $${left.toFixed(2)}`;
}

/**
 * 已知「平台按估价拒单」的账户（Key → 到期时间）。
 * 只对这类账户在**下一次启动前**多对一次账：正常账户一个请求都不多打。
 */
const suspectUntil = new Map<string, number>();
const SUSPECT_TTL_MS = 30 * 60_000;

/** 所有账户都失败时，按「最能说明问题」的顺序挑一个错误抛出去 */
const ERROR_ORDER: ProviderErrorCode[] = ["insufficient_funds", "auth", "quota_unknown", "resource_limit", "rate_limited", "call_rejected"];

function finalError(failures: { account: string; error: ProviderError }[], lastError: unknown): ProviderError {
  const names = failures.map((f) => f.account).join("、");
  for (const code of ERROR_ORDER) {
    const hit = failures.find((f) => f.error.code === code)?.error;
    if (!hit) continue;
    if (code === "call_rejected")
      return new ProviderError(
        "call_rejected",
        `采集平台的每个账户都拒绝了这次请求（${names}）：${hit.message}。账户本身还有额度，多半是这一批的预估花费超过了平台剩下的月度额度 —— 把单次上限调小，或少报几家公司再试。`,
        hit.httpStatus,
      );
    if (code === "resource_limit")
      return new ProviderError("resource_limit", `${hit.message}（${names} 的运行资源都排满了，不是余额问题：等前面的任务跑完再试）`, hit.httpStatus, hit.retryAfterMs);
    return hit;
  }
  return lastError instanceof ProviderError ? lastError : new ProviderError("insufficient_funds", "采集平台的所有账户都不可用，已停止发起新的采集。");
}

/**
 * 对平台 API 的调用。**限流和并发占满会自动排队重试**（默认最多 4 次、累计 40 秒，
 * 可用 THROTTLE_ACTORS_* 调），额度不足和鉴权问题立刻抛 —— 那两种等多久都不会变好。
 *
 * 只重试 rate_limited：它一定意味着这次请求没有被受理，所以不会重复创建 run、不会重复扣钱。
 *
 * 换账户：额度不足 / 密钥失效是**账户级**问题，同供应商还有别的独立账户就继续用下一个
 * （PRD「同供应商额度耗尽自动切换其他账户」）。换账户时不重试同一个请求 —— 第一次的失败已经
 * 说明这个账户不能用了，用下一个账户重新发一次是全新的请求。
 */
/**
 * 这个账户在平台上**真实**用了多少、上限多少（美元）。
 *
 * 只用来核对「402 到底是账户没钱，还是这一次请求被拒」，别处不要拿它做预算判断 ——
 * 预算口径在 `lib/actors/budget.ts`。查不到就返回空，调用方按原来的方式处理。
 */
async function accountUsage(token: string): Promise<{ used: number | null; limit: number | null }> {
  try {
    const body = await callOnce("/users/me/limits", { timeoutMs: 15_000 }, token);
    const data = obj(obj(body).data);
    // 字段名以平台实际返回为准：`current.monthlyUsageUsd` 对比 `limits.maxMonthlyUsageUsd`
    // （写成 monthlyUsageLimitUsd 会永远读到 null，等于这段核对从来没生效过）
    const used = num(obj(data.current).monthlyUsageUsd);
    const limit = num(obj(data.limits).maxMonthlyUsageUsd);
    return { used, limit };
  } catch {
    return { used: null, limit: null };
  }
}

async function callWithAccount(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
  opts: { pinAccountId?: string; needUsd?: number; leaseTtlMs?: number } = {},
): Promise<{ body: unknown; accountId: string }> {
  // 指定账户：只发一次，只有它建的东西它才读得出来（见 accountCandidateById 的注释）。
  // 失败也不换账户、更不给账户记失败：一次 403 说明的是「这个 run 不归这个账户」，不是密钥坏了。
  if (opts.pinAccountId) {
    const pinned = await accountCandidateById(opts.pinAccountId).catch(() => null);
    if (!pinned) {
      /**
       * 创建者账户不在了（被删除，或密钥解不开）：**不能**退回账户轮换。
       *
       * 平台上的 run / dataset 只归创建它的账户，拿别的账户去读一定 403；
       * 而 403 在上层会被判成「这个运行读不出来了」→ 直接收尾失败，结果全丢。
       * 以前这里写的是「退回正常轮换，至少别把任务卡住」，实际上是拿别的账户去撞一堵必输的墙，
       * 只会让日志里多一条看不懂的 403、并把 run 判死（2026-11-25 复盘）。
       * 所以如实报错：让上层把「创建者账户没了」写进失败原因，人去处理，而不是猜。
       */
      log.warn("[actors] 创建这个运行的账户已不可用，拒绝用别的账户读取", { pinAccountId: opts.pinAccountId, path });
      throw new ProviderError(
        "forbidden",
        "创建这个运行的采集账户已不存在或密钥不可用（可能被删除），平台不允许用别的账户读取它的结果。请到「API 凭据」确认该账户。",
        403,
      );
    }
    try {
      const body = await callOnce(path, init, pinned.key);
      return { body, accountId: pinned.accountId };
    } catch (e) {
      const err = e as ProviderError;
      if (err?.httpStatus === 403 || err?.httpStatus === 404)
        throw new ProviderError(
          e instanceof ProviderError && e.httpStatus === 404 ? "not_found" : "forbidden",
          "这个运行不属于当前采集账户（平台拒绝读取），请检查该运行是用哪个账户发起的。",
          err?.httpStatus,
        );
      throw e;
    }
  }
  const list = await credentials(!opts.needUsd);
  if (!list.length) throw new ProviderError("not_configured", "采集服务未配置：管理员需要在服务端设置采集平台密钥后才能使用。");
  let lastError: unknown = null;
  /** 每个账户这次的失败原因：全挂时不再拿循环里残留的那条乱报（以前会把「资源排满」说成「余额不足」） */
  const failures: { account: string; error: ProviderError }[] = [];
  // 同一把 Key 只试一次：候选里可能既有数据库账户、又有指向同一个人的环境变量兜底
  const triedKeys = new Set<string>();
  for (const cand of list) {
    if (triedKeys.has(cand.key)) {
      log.warn("[actors] 跳过重复的采集密钥（同一把 Key 已经试过了）", { account: cand.accountName, source: cand.source });
      continue;
    }
    triedKeys.add(cand.key);
    /**
     * 这个账户上次被平台按「估价超过剩余额度」拒过单：先真的对一次账再发。
     * 不对账就直接发，结果是每 10 秒打一个必然失败的请求，日志里全是同一句
     * `By launching this job you will exceed your limit`，看的人只会以为「额度没了」。
     * 正常账户（没被拒过）一个请求都不多打。
     */
    const until = suspectUntil.get(cand.key) ?? 0;
    if (opts.needUsd && until > Date.now()) {
      const usage = await accountUsage(cand.key);
      const left = headroomOf(usage);
      if (left != null && left < opts.needUsd) {
        const skip = new ProviderError(
          "insufficient_funds",
          `采集平台这个账户本月只剩 $${left.toFixed(2)}（${quotaLine(usage)}），本次至少需要 $${opts.needUsd.toFixed(2)}，已跳过、没有扣费。`,
          0,
        );
        lastError = skip;
        failures.push({ account: cand.accountName, error: skip });
        log.warn("[actors] 剩余额度不够这一单，先跳过这个账户", { account: cand.accountName, left, need: opts.needUsd });
        continue;
      }
      if (left != null) suspectUntil.delete(cand.key);
    }
    const operation = opts.needUsd ? `actor:${decodeURIComponent(path.split("/")[2] || "")}` : `read:${path.split("?")[0]}`;
    let blocked = "";
    const lease = opts.needUsd ? await claimAccount("apify", { operation, units: opts.needUsd, unit: "usd", usd: opts.needUsd, paid: true,
      ttlMs: opts.leaseTtlMs || 30 * 60_000, exclude: list.filter((c) => c.accountId !== cand.accountId).map((c) => c.accountId) }, (reason) => { blocked = reason; }) : null;
    if (opts.needUsd && !lease) {
      const denied = new ProviderError(blocked === "rate_limit" ? "rate_limited" : blocked === "forbidden" ? "forbidden" : "insufficient_funds",
        blocked === "rate_limit" ? "这个账号的并发已占满，未发起收费请求，正在尝试其它账号" : "这个账号不满足本次权限、余额或预算要求，未发起收费请求");
      lastError = denied; failures.push({ account: cand.accountName, error: denied });
      continue;
    }
    let platformAccepted = false;
    try {
      const body = await retryThrottled(() => callOnce(path, init, lease?.candidate.key || cand.key), {
        policy: throttlePolicy("actors"),
        classify: (e) => {
          if (!(e instanceof ProviderError)) return { throttled: false, quota: false };
          return { throttled: e.code === "rate_limited", quota: e.code === "insufficient_funds", retryAfterMs: e.retryAfterMs };
        },
        onWait: (delay, attempt, e) => {
          const err = e as ProviderError;
          console.warn(`[actors] 限流，${delay}ms 后第 ${attempt + 1} 次尝试（${err.httpStatus || "-"}）`);
        },
      });
      platformAccepted = true;
      if (lease) {
        const run = toRun(body);
        if (!run.runId) throw new ProviderError("timeout", "平台已响应但未返回运行编号，启动结果未知，未自动换账号");
        await bindAccountResource(lease.id, run.runId);
        if (TERMINAL.has(run.status)) await settleAccountResource("apify", run.runId, run.usageUsd == null ? {} : { amount: run.usageUsd, usd: run.usageUsd, unit: "usd" });
      }
      await reportCandidate(cand, { ok: true, free: !opts.needUsd });
      return { body, accountId: cand.accountId };
    } catch (e) {
      if (platformAccepted) {
        if (lease) await settleAccountLease(lease.id, {}, "unknown").catch(() => null);
        throw new ProviderError("timeout", "平台已接受启动，但本地未完成登记；结果未知，不自动重建");
      }
      lastError = e;
      const err = e as ProviderError;
      if (lease) {
        if (err.code === "forbidden" || err.code === "rate_limited" || err.code === "resource_limit") await failAccountLease(lease, e);
        else await settleAccountLease(lease.id, { amount: 0, usd: 0 }, err.code === "timeout" || (!(e instanceof ProviderError) && !err.httpStatus) ? "unknown" : "settled");
      }
      if (!(e instanceof ProviderError)) throw e;
      failures.push({ account: cand.accountName, error: err });
      /**
       * 哪些错误值得换下一个账户：
       *  - insufficient_funds：这个账户额度不够（真的不够才算，见下面的对账）；
       *  - auth：密钥失效，这个账户彻底不能用了；
       *  - forbidden：403「没权限访问这个 actor/运行」—— 密钥是好的，但换个账户可能就有权限，
       *    所以也继续试，**但不能给账户记失败**；
       *  - quota_unknown：402 但读不到用量，真假未知，换一个账户接着试，别整单失败；
       *  - rate_limited：并发名额/限流，**每个账户各有各的 5 个并发**，这个满了那个未必满。
       *    2026-11-25 复盘：两个任务的补邮箱几乎全挂在「并发名额已满」，而备用账号（只用过 $0.28）
       *    从头到尾没被试用过一次 —— 就是因为它不在这个列表里。
       * 其它的（超时/5xx/参数错）换账户也是一样的结果，直接抛。
       */
      const switchable =
        err.code === "insufficient_funds" || err.code === "auth" || err.code === "forbidden" || err.code === "quota_unknown" ||
        err.code === "resource_limit" || err.code === "rate_limited";
      if (!switchable) throw e;
      // 资源被占满也换下一个账户：每个账户有各自的 16GB 内存池，这个排不下不代表那个也排不下，
      // 更不能给账户记失败（它的余额和密钥都是好的）
      if (err.code === "forbidden" || err.code === "resource_limit") {
        log.warn(err.code === "forbidden" ? "[actors] 该账户无权访问这个资源（不是密钥问题），尝试下一个独立账户" : "[actors] 该账户的运行资源排满了（不是余额问题），尝试下一个独立账户", {
          account: cand.accountName,
          httpStatus: err.httpStatus,
          reason: err.code,
        });
        continue;
      }
      if (err.code === "rate_limited") {
        log.warn("[actors] 该账户的并发名额已满，换下一个独立账户试试（每个账户各有各的并发）", {
          account: cand.accountName,
          httpStatus: err.httpStatus,
        });
        continue;
      }
      /**
       * 402 不等于「账户没钱」。
       *
       * Apify 会因为「这一次请求的预估花费超过剩余额度」「这个 actor 不给这个账户用」之类的原因回 402，
       * 而账户的月度额度还剩一大截。以前直接记成账户额度不足 —— 一个好账户被永久踢出调度，
       * 接着读它先前建的那些 run 就只能拿别的账户去读，平台返回 403，于是每 10 秒刷一次
       * 「账户不可用」，任务永远收不了尾（2026-11-22 实测：账户只用了 $2.83/$10）。
       * 所以先对一下平台账单：额度还有剩，就只算「这次请求被拒」，不动账户状态。
       *
       * 2026-11-25 补第二刀：这里以前是 **throw** —— 一抛就退出账户循环，
       * 备用账号永远轮不到。用户「两个账号、额度一直都有」却全都不行，根因就是这一行。
       * 现在改成「记下来 + 标记这个账户近期可疑 + 继续换下一个」。
       */
      if (err.code === "insufficient_funds") {
        const usage = await accountUsage(cand.key);
        const verdict = judgeQuota(usage);
        if (verdict === "headroom") {
          const rejected = new ProviderError(
            "call_rejected",
            `采集平台拒绝了这次请求（${quotaLine(usage)}，不是账户没钱）：${err.message}`,
            err.httpStatus,
          );
          lastError = rejected;
          failures[failures.length - 1] = { account: cand.accountName, error: rejected };
          suspectUntil.set(cand.key, Date.now() + SUSPECT_TTL_MS);
          log.warn("[actors] 平台按预估花费拒单（账户还有余量），换下一个账户继续", {
            account: cand.accountName,
            quota: quotaLine(usage),
            need: opts.needUsd ?? null,
          });
          continue;
        }
        if (verdict === "unknown") {
          // 读不到用量 = 不知道真假。宁可换一个账户继续跑，也绝不因为一次探测失败把账户判死
          // （以前这里会直接标 quota_exhausted，然后等到额度周期重置才自动回来）。
          log.warn("[actors] 账户用量读不出来，暂不判额度耗尽，先换下一个账户", {
            account: cand.accountName,
            httpStatus: err.httpStatus,
          });
          const unknown = new ProviderError(
            "quota_unknown",
            `采集平台拒绝了这次请求，且读不到账户用量（接口超时或不可用），已换一个账户继续：${err.message}`,
            err.httpStatus,
          );
          lastError = unknown;
          failures[failures.length - 1] = { account: cand.accountName, error: unknown };
          continue;
        }
      }
      await reportCandidate(cand, { ok: false, kind: err.code === "auth" ? "auth" : "quota", httpStatus: err.httpStatus, message: err.message });
      // 字段名不能叫 code：logger 的脱敏规则会把 code/token/key 一律打成 ***，
      // 结果排障时看不到到底是余额、鉴权还是别的（2026-11-21 踩过）。
      log.warn("[actors] 账户不可用，尝试下一个独立账户", { account: cand.accountName, reason: err.code, httpStatus: err.httpStatus });
    }
  }
  throw finalError(failures, lastError);
}

async function call(path: string, init: RequestInit & { timeoutMs?: number } = {}, opts: { needUsd?: number } = {}): Promise<unknown> {
  return (await callWithAccount(path, init, opts)).body;
}

/* ---------------- 计费 ---------------- */

export type PricingModel = "FREE" | "PRICE_PER_DATASET_ITEM" | "PAY_PER_EVENT" | "FLAT_PRICE_PER_MONTH" | "UNKNOWN";
export type Pricing = {
  model: PricingModel;
  /** 每条结果的单价（美元）；按事件计费时取“每条结果”类事件的单价；未知为 null */
  unitUsd: number | null;
  unitName: string;
  /** 给模型/用户看的一句话说明 */
  note: string;
};

export function parsePricing(raw: unknown): Pricing {
  const p = obj(raw);
  const model = s(p.pricingModel) as PricingModel;
  if (model === "PRICE_PER_DATASET_ITEM") {
    const unit = num(p.pricePerUnitUsd);
    const unitName = s(p.unitName) || "result";
    return { model, unitUsd: unit, unitName, note: unit != null ? `按结果条数计费：约 $${unit} / ${unitName}，另有少量平台计算费` : "按结果条数计费" };
  }
  if (model === "PAY_PER_EVENT") {
    const events = obj(obj(p.pricingPerEvent).actorChargeEvents);
    let unit: number | null = null;
    let unitName = "event";
    const parts: string[] = [];
    for (const [k, v] of Object.entries(events)) {
      const e = obj(v);
      const price = num(e.eventPriceUsd);
      if (price == null) continue;
      parts.push(`${s(e.eventTitle) || k} $${price}`);
      // “每条结果”类事件作为单价；启动费之类的不算
      if (/result|item|place|profile|page|record|row|lead|company/i.test(`${k} ${s(e.eventTitle)}`) && (unit == null || price > unit)) {
        unit = price;
        unitName = s(e.eventTitle) || k;
      }
    }
    return { model, unitUsd: unit, unitName, note: parts.length ? `按事件计费：${parts.slice(0, 4).join("，")}` : "按事件计费" };
  }
  if (model === "FLAT_PRICE_PER_MONTH") {
    const price = num(p.pricePerUnitUsd);
    return { model, unitUsd: null, unitName: "month", note: `按月租用${price != null ? `（$${price}/月）` : ""}：需要在平台单独订阅，否则会启动失败` };
  }
  if (model === "FREE" || !model) return { model: "FREE", unitUsd: 0, unitName: "result", note: "actor 本身免费，只按平台计算资源计费" };
  return { model: "UNKNOWN", unitUsd: null, unitName: "", note: "计费方式未知" };
}

/* ---------------- 搜索 / 详情 ---------------- */

export type ActorSummary = {
  actorId: string;
  title: string;
  description: string;
  rating: number | null;
  users: number | null;
  pricing: Pricing;
};

export async function searchActors(query: string, limit = 8): Promise<ActorSummary[]> {
  const q = new URLSearchParams({ search: query.slice(0, 120), limit: String(Math.min(20, Math.max(1, limit))) });
  const body = obj(await call(`/store?${q}`));
  const items = Array.isArray(obj(body.data).items) ? (obj(body.data).items as unknown[]) : [];
  return items.map((raw) => {
    const x = obj(raw);
    const stats = obj(x.stats);
    const id = x.username && x.name ? `${s(x.username)}/${s(x.name)}` : s(x.id);
    return {
      actorId: id,
      title: s(x.title) || s(x.name),
      description: s(x.description).replace(/\s+/g, " ").slice(0, 220),
      rating: num(x.actorReviewRating) ?? num(stats.actorReviewRating),
      users: num(stats.totalUsers30Days) ?? num(stats.totalUsers),
      pricing: parsePricing(x.currentPricingInfo),
    };
  });
}

export type ActorDetail = {
  actorId: string;
  title: string;
  description: string;
  deprecated: boolean;
  pricing: Pricing;
  /** JSON Schema（平台的 input schema 格式）；actor 没有声明 schema 时为 null */
  inputSchema: Json | null;
};

const cache = new Map<string, { at: number; v: ActorDetail }>();
const CACHE_MS = 10 * 60_000;

export async function getActorDetail(actorId: string): Promise<ActorDetail> {
  const id = normalizeActorId(actorId);
  if (!id) throw new ProviderError("not_found", "actor id 格式不对，应为 `作者/名称`。");
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;

  const data = obj(obj(await call(`/acts/${encodeURIComponent(id)}`)).data);
  const infos = Array.isArray(data.pricingInfos) ? (data.pricingInfos as unknown[]) : [];
  const pricing = parsePricing(infos[infos.length - 1]);

  let inputSchema: Json | null = null;
  const buildId = s(obj(obj(data.taggedBuilds).latest).buildId);
  if (buildId) {
    const build = obj(obj(await call(`/actor-builds/${encodeURIComponent(buildId)}`)).data);
    const rawSchema = build.inputSchema ?? obj(build.actorDefinition).input;
    if (typeof rawSchema === "string") {
      try {
        inputSchema = obj(JSON.parse(rawSchema));
      } catch {
        inputSchema = null;
      }
    } else if (rawSchema && typeof rawSchema === "object") {
      inputSchema = obj(rawSchema);
    }
  }

  const v: ActorDetail = {
    actorId: data.username && data.name ? `${s(data.username)}/${s(data.name)}` : displayActorId(id),
    title: s(data.title) || s(data.name),
    description: s(data.description).replace(/\s+/g, " ").slice(0, 500),
    deprecated: Boolean(data.isDeprecated),
    pricing,
    inputSchema: inputSchema && Object.keys(inputSchema).length ? inputSchema : null,
  };
  cache.set(id, { at: Date.now(), v });
  return v;
}

/** 测试用：清掉详情缓存 */
export const clearActorCache = () => cache.clear();

/* ---------------- 运行 ---------------- */

export type ProviderRun = {
  runId: string;
  status: string;
  datasetId: string;
  /** 平台回报的累计花费；未知为 null */
  usageUsd: number | null;
  /** 这个 run 是用哪个独立账户起的（空 = 环境变量或未知）。账户级并发与费用归因要用 */
  accountId?: string;
};

export const TERMINAL = new Set(["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"]);

function toRun(raw: unknown): ProviderRun {
  const d = obj(obj(raw).data);
  return {
    runId: s(d.id),
    status: s(d.status) || "READY",
    datasetId: s(d.defaultDatasetId),
    usageUsd: num(d.usageTotalUsd),
  };
}

/**
 * 这次 run 该给多少内存（MB）。返回 null = 不指定，用平台默认。
 *
 * 平台默认对 playwright 渲染给 8GB，免费版每账户内存池只有 16GB，两个并发就把池子占满，
 * 第三个 run 直接被 402 拒（`actor-memory-limit-exceeded`）。压到 4GB 后同一账户能跑四个。
 * 只按输入里的 `crawlerType` 判断（website-content-crawler / cheerio-scraper 都用这个字段），
 * 其它 actor 不碰：多给一个参数就多一种可能出错的地方。
 *
 * 内存大小可用 `APIFY_RENDER_MEMORY_MB` 覆盖（3 个并发以上要更大的池子、或渲染太重被 OOM 时改它，
 * 不用重新构建）。压得太小 playwright 会自己 OOM，所以只接受 2048–16384 之间的值。
 */
export function memoryForRun(input: unknown): number | null {
  const type = String((input as { crawlerType?: unknown } | null)?.crawlerType ?? "");
  if (!type) return null;
  if (!/playwright|browser|adaptive/i.test(type)) return null;
  const env = Number(process.env.APIFY_RENDER_MEMORY_MB);
  if (Number.isFinite(env) && env >= 2048 && env <= 16_384) return Math.round(env);
  return 4096;
}

export async function startRun(  actorId: string,
  input: unknown,
  opts: { maxTotalChargeUsd: number; maxItems?: number; timeoutSecs: number; waitSecs: number },
): Promise<ProviderRun> {
  const id = normalizeActorId(actorId);
  if (!id) throw new ProviderError("not_found", "actor id 格式不对，应为 `作者/名称`。");
  // 单次上限按平台口径取整（平台只认到分，给 0 会被当成没设上限）
  const chargeCap = Math.max(0.01, Math.round(opts.maxTotalChargeUsd * 100) / 100);
  const q = new URLSearchParams({
    maxTotalChargeUsd: String(chargeCap),
    timeout: String(opts.timeoutSecs),
    waitForFinish: String(Math.min(60, Math.max(0, opts.waitSecs))),
  });
  if (opts.maxItems && opts.maxItems > 0) q.set("maxItems", String(Math.floor(opts.maxItems)));
  /**
   * 浏览器渲染的抓取默认要 8GB，而免费版**每个账户**的内存池只有 16GB ——
   * 两个并发 run 就把池子占满，第三个直接 402（平台报的是 `actor-memory-limit-exceeded`）。
   * 压到 4GB 后同一个账户能跑四个，够用且留出余量。
   * 静态引擎（cheerio）开箱只要 1–2GB，不动它。
   */
  const memory = memoryForRun(input);
  if (memory) q.set("memory", String(memory));
  const { body, accountId } = await callWithAccount(
    `/acts/${encodeURIComponent(id)}/runs?${q}`,
    {
      method: "POST",
      body: JSON.stringify(input ?? {}),
      timeoutMs: (Math.min(60, opts.waitSecs) + 20) * 1000,
    },
    // 这一单至少要花多少：平台会按这个数和「剩余月度额度」比，估价过了就 402。
    // 交给我们自己的门控用，好在发之前就跳过注定失败的账户。
    { needUsd: chargeCap, leaseTtlMs: (opts.timeoutSecs + 60) * 1000 },
  );
  // 把「谁起的这个 run」带回给调用方，落进 actor_runs.api_account_id：
  // 没有它就做不了账户级并发核对（同账户可能被别的租户占满），也算不出「这个账户今天花了多少」
  return { ...toRun(body), accountId };
}

/**
 * 读一次运行。`accountId` 是这个 run 由谁发起（`actor_runs.api_account_id`）——
 * 平台上的 run 只有创建它的账户读得出来，所以能给就给，别拿别的账户去试。
 *
 * 返回值里的 `accountId` 是**这次真正读通的那一个**：
 *  - 传了 `accountId`：就是它（钉死，不会变）；
 *  - 没传（历史行没记归属）：轮换里谁读通了就返回谁 —— 只有创建者能读通，
 *    所以拿它回填 `api_account_id` 是安全的（见 `refreshActorRun`）。
 */
export async function getRun(runId: string, waitSecs = 0, accountId?: string): Promise<ProviderRun> {
  const q = waitSecs > 0 ? `?waitForFinish=${Math.min(60, waitSecs)}` : "";
  const path = `/actor-runs/${encodeURIComponent(runId)}${q}`;
  const init = { timeoutMs: (waitSecs + 20) * 1000 };
  const { body, accountId: used } = accountId
    ? await callWithAccount(path, init, { pinAccountId: accountId })
    : await callWithAccount(path, init);
  const result = toRun(body);
  if (TERMINAL.has(result.status)) await settleAccountResource("apify", result.runId, result.usageUsd == null ? {} : { amount: result.usageUsd, usd: result.usageUsd, unit: "usd" });
  return { ...result, accountId: used };
}

/** 读数据集。同样按「建这个 run 的账户」读，跨账户读会被平台 403。 */
export async function getItems(datasetId: string, limit: number, accountId?: string): Promise<unknown[]> {
  if (!datasetId) return [];
  const q = new URLSearchParams({ clean: "true", format: "json", limit: String(Math.min(1000, Math.max(1, limit))) });
  const path = `/datasets/${encodeURIComponent(datasetId)}/items?${q}`;
  const init = { timeoutMs: 40_000 };
  const body = accountId ? (await callWithAccount(path, init, { pinAccountId: accountId })).body : await call(path, init);
  return Array.isArray(body) ? body : [];
}
