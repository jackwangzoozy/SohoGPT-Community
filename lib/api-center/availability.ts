/**
 * 「这个供应商现在能不能用」的进程内快照。
 *
 * 为什么单独一个文件：`lib/actors/provider.ts` 和 `lib/search/index.ts` 只需要一个布尔值，
 * 不应该为了它去连数据库（会把这些模块拖进租户事务、也容易绕成循环依赖）。
 * 真正查库的刷新逻辑在 `lib/api-center/runtime.ts`，由 engine 每个 tick 调一次，
 * 账户增删改时立即调一次 —— 所以后台加完 Key，最迟一个 tick（10 秒）就生效，不需要重启。
 */
const cache = new Map<string, boolean>();

export function setProviderReady(providerId: string, ready: boolean) {
  cache.set(providerId, ready);
}

export function replaceAvailability(next: Record<string, boolean>) {
  cache.clear();
  for (const [k, v] of Object.entries(next)) cache.set(k, v);
}

/** 没有快照时返回 undefined，调用方回落到环境变量判断 */
export function cachedReady(providerId: string): boolean | undefined {
  return cache.get(providerId);
}

export function clearAvailability() {
  cache.clear();
}
