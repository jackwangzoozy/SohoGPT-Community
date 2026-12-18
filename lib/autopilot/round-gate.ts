/**
 * 「这个市场单元该翻到第几轮」的唯一判定口。
 *
 * 原来的规则是「上一轮导进来的线索都处理完（backlog=0）且没有采集在跑，才翻下一轮」。
 * 问题在 backlog 只看「官网正文抓过没」，**没有时限**：只要有一家公司的官网永远抓不完
 * （站点打不开、目录站被当成官网、抓取 run 启动失败），这一轮就永远不结束。
 * 而这一轮的启动键早就用遍了，于是每个 tick 都判「已经启动过」直接跳过 ——
 * 不发新采集、不写事件、界面上只剩「等待可写信的新线索，等待采集结果」。
 * 2026-11-22 线上就是这样停了 4 小时，卡住整个任务的公司只有一家（官网填成了 `mapquest.com`）。
 *
 * `customers` 表没有 created_at，`updated_at` 又会被每次补联系方式刷新，
 * 所以「这条线索等了多久」不可靠。改为按**这个单元上次真正发起发现的时间**算：
 * 半小时没翻篇就认作卡住，换下一批城市/关键词。
 * 有采集正在跑（active > 0）时不翻 —— 不跟手上的抓取抢同一批公司。
 */

/** 一个单元多久没发起过新的发现，就认作卡住。 */
export const ROUND_STALL_MS = 30 * 60_000;

export function nextRound(input: {
  /** 这个单元已经跑到第几轮；-1 = 还没跑过 */
  lastRound: number;
  /** 上一轮导进来、本任务还没判过、正文也没抓完的公司数 */
  backlog: number;
  /** 当前有结果的采集运行数（STARTING / READY / RUNNING） */
  active: number;
  /** 这个单元上次发起发现的时间戳（毫秒）；0 = 从没发起过 */
  lastStartAt: number;
  now?: number;
  stallMs?: number;
}) {
  if (input.lastRound < 0) return 0;
  if (input.active > 0) return input.lastRound;
  const now = input.now ?? Date.now();
  const stalled = input.lastStartAt > 0 && now - input.lastStartAt > (input.stallMs ?? ROUND_STALL_MS);
  return input.backlog === 0 || stalled ? input.lastRound + 1 : input.lastRound;
}

/** 还差多久强制翻篇（给界面提示用）；0 = 已经到点或没有计时起点。 */
export function stallLeftMs(lastStartAt: number, now = Date.now(), stallMs = ROUND_STALL_MS) {
  if (!lastStartAt) return 0;
  return Math.max(0, stallMs - (now - lastStartAt));
}
