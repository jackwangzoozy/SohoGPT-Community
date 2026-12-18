/**
 * 采集平台「一个账户同时能跑几个 run」的真实上限。
 *
 * 这个数**不能凭感觉写**，它由两个硬约束里更小的那个决定：
 *
 * 1. 平台并发上限：免费版每账户 5 个并发 run（`maxConcurrentActorRuns`）。
 * 2. 内存池上限：免费版每账户 16GB（`maxActorMemoryGbytes`），而我们给渲染型 run 申请 4GB
 *    （见 `lib/actors/provider.ts` 的 `memoryForRun`）。16 ÷ 4 = **4 个就满**。
 *
 * 2026-12-04 的现场就是这个偏差造成的：`request-pool` 里 Apify 的兜底并发写死 5，
 * 于是第 5 个 run 被放行，平台回 402 `resource_limit`（日志里叫“运行资源排满了”），
 * 任务每 10 分钟空转一轮。钱没花出去，但线索也采不到，看日志的人会误判成“额度用光”。
 *
 * 所以这里取 min(并发上限, 内存池 ÷ 单 run 内存)，默认 **4**。
 * 换成付费版（并发 32、内存更大）时不用改代码，改 `APIFY_*` 这几个环境变量即可。
 */

const positive = (raw: string | undefined, fallback: number) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** 平台每账户的并发 run 上限（免费版 5）。 */
export const apifyAccountConcurrencyLimit = (env: NodeJS.ProcessEnv = process.env) =>
  positive(env.APIFY_MAX_CONCURRENT_PER_ACCOUNT, 5);

/** 平台每账户的内存池（MB，免费版 16384 = 16GB）。 */
export const apifyAccountMemoryMb = (env: NodeJS.ProcessEnv = process.env) =>
  positive(env.APIFY_ACCOUNT_MEMORY_MB, 16_384);

/**
 * 估算单个 run 占多少内存（MB）。
 *
 * 默认跟 `memoryForRun()` 保持一致用 4GB：托管链路里占地最多的是浏览器渲染型抓取，
 * 按它算才不会低估。可直接用 `APIFY_RUN_MEMORY_MB` 覆盖。
 */
export const apifyRunMemoryMb = (env: NodeJS.ProcessEnv = process.env) =>
  positive(env.APIFY_RUN_MEMORY_MB, positive(env.APIFY_RENDER_MEMORY_MB, 4_096));

/**
 * 一个账户同时能跑几个 run = min(并发上限, 内存池 ÷ 单 run 内存)，至少 1。
 * 例：免费版 → min(5, 16384/4096) = 4。
 */
export function apifyPerAccountConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const byConcurrency = apifyAccountConcurrencyLimit(env);
  const byMemory = Math.floor(apifyAccountMemoryMb(env) / apifyRunMemoryMb(env));
  return Math.max(1, Math.min(byConcurrency, byMemory > 0 ? byMemory : 1));
}

/**
 * 租户级并发闸门的**硬上限**（不是实际值）。
 *
 * 语义变了：以前 `SOHOGPT_APIFY_MAX_CONCURRENCY` 是“实际并发”，现在它是“上限封顶”，
 * 实际值由池子里能用几个账户算出来（见 `lib/actors/capacity.ts` 的 `apifyCapacity`）。
 * 留空或 0 = 不封顶，完全跟着账户走。
 */
export function apifyConcurrencyCeiling(env: NodeJS.ProcessEnv = process.env): number | null {
  const n = Number(env.SOHOGPT_APIFY_MAX_CONCURRENCY ?? env.ACTOR_MAX_CONCURRENT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}
