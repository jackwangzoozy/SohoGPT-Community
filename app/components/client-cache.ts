/**
 * 页面级数据缓存（只在浏览器内存里，整页刷新即失效）。
 *
 * 用途：切回一个页面时，先用上次拿到的数据立即渲染，再后台刷新。
 * 不加这层的话，每次切页都是「骨架屏 → 数据到达 → 内容」——也就是用户看到的那一下闪。
 *
 * 和 `AppShell.tsx` 里 cachedMe 的做法完全一致，只是抽成通用工具，各页面各自传 key。
 *
 * 约定：
 * - key 带参数（例如 `mail:drafts`、`stats:30`、`campaign:<id>`），不要把不同参数的数据混在一个 key 下；
 * - 写入时机是「服务端确认成功之后」，不要拿乐观更新的中间态写缓存（否则刷新会闪回旧值）。
 */

type Entry = { data: unknown; at: number };

const store = new Map<string, Entry>();

/** 读上次的数据；没有就返回 undefined（调用方据此决定要不要显示骨架） */
export function readCache<T>(key: string): T | undefined {
  return store.get(key)?.data as T | undefined;
}

/** 写入最新一次成功拿到的数据 */
export function writeCache<T>(key: string, data: T): void {
  store.set(key, { data, at: Date.now() });
}

/** 丢掉某个 key（例如退出登录、切换账号、删除后需要强制重新拉） */
export function dropCache(key: string): void {
  store.delete(key);
}

/** 丢掉全部（退出登录时调用，避免把上一个账号的数据带到下一个账号） */
export function clearCache(): void {
  store.clear();
}
