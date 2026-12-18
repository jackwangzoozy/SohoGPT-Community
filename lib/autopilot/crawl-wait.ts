/**
 * 「还在等官网正文抓完」的唯一判定口。
 *
 * 这条规则原来在两处各写了一遍（tick.ts 的 backlog 计数、写信前的 waitCrawl 门禁），
 * 而且 backlog 那处**没写时限** —— 于是只要有一家公司的官网永远抓不完
 * （站点打不开、目录站被当成官网、抓取 run 启动失败），
 * 这家公司就会把整个市场单元的发现轮次永远钉在 round N：
 * round 不往下翻 → 这一轮的启动键早就用过了 → 每次 tick 都「已经启动过」直接跳过
 * → 不发新 run、不写事件、界面上只剩「暂无可写信的新线索，等待采集结果」。
 * 2026-11-22 线上就是这样停了 4 小时（一家 `mapquest.com` 当官网）。
 *
 * 所以：抓取完成 → 不等；没完成但已经拖过时限 → 按放弃处理，也不等。
 * 两处都走这个函数，以后改时限只改一处。
 */

/** 等官网正文抓完的时限：超过就按「这个站抓不到」处理，不再拦轮次和写信。 */
export const CRAWL_WAIT_MS = 15 * 60_000;

export function stillWaitingCrawl(input: {
  /** 这个域名已经抓到过正文 */
  crawled: boolean;
  /** 线索最后更新时间：从这时候起算等了多久 */
  updatedAt: Date | string | null | undefined;
  now?: number;
}) {
  if (input.crawled) return false;
  const at = input.updatedAt ? new Date(input.updatedAt).getTime() : 0;
  if (!Number.isFinite(at) || at <= 0) return false;
  return (input.now ?? Date.now()) - at < CRAWL_WAIT_MS;
}
