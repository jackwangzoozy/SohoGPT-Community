import { nextSendAt, queuedOnSameLocalDay, resolveLeadTimezone, type SendWindowOpts } from "./autopilot/send-time";
import type { Pace } from "./autopilot/budget";

export const DELIVERY_GAP_MIN_MS = 2 * 60_000;
export const DELIVERY_GAP_MAX_MS = 15 * 60_000;

/** Draw once, then persist the resulting scheduledAt / nextDeliveryAt. */
export function deliveryGapMs(random = Math.random) {
  return DELIVERY_GAP_MIN_MS + Math.floor(random() * (DELIVERY_GAP_MAX_MS - DELIVERY_GAP_MIN_MS + 1));
}

/**
 * 0127：按「每天 N 封」重新铺排期。
 *
 * 原来的 `spacedSendAt` 是「接在队列最晚的一封后面 +2~15 分钟，再对齐收件人当地窗口」。
 * 每遇到窗口关闭就向上取整到次日早上，而下一封又从新的队尾游标续接 —— 误差会累积，
 * 189 封铺下来变成 34 个发送日（排到 2027-01）。用户看到的就是「明明日上限 80，却排到明年」。
 *
 * 这里换成「当地自然日装桶」：当天装满 `perDay` 或者过了当天截止时间才进下一天，
 * 不再从队尾游标续接，所以排期跨度 = ceil(总数 / perDay)，和日上限一致。
 */
export type DailySlotOpts = {
  perDay: number;
  now?: Date;
  /** 每天开始发信的小时（当地），默认 8 */
  hourStart?: number;
  /** 每天最晚发到几点（当地），默认 20 */
  hourEnd?: number;
  /** 今天允许用到几点（当地）。默认同 hourEnd；传 24 表示可以排到当天最后一刻 */
  todayEndHour?: number;
  /** 发件方时区偏移（分钟），默认 +480（Asia/Shanghai） */
  tzOffsetMinutes?: number;
  random?: () => number;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function planDailySlots(count: number, opts: DailySlotOpts): Date[] {
  const perDay = Math.max(1, Math.floor(opts.perDay));
  const now = opts.now ?? new Date();
  const hourStart = opts.hourStart ?? 8;
  const hourEnd = opts.hourEnd ?? 20;
  const off = (opts.tzOffsetMinutes ?? 480) * 60_000;
  const random = opts.random ?? Math.random;
  /** 当地日序号 */
  const dayOf = (ms: number) => Math.floor((ms + off) / DAY_MS);
  /** 当地第 d 天 h 点对应的 UTC 毫秒 */
  const at = (d: number, h: number) => d * DAY_MS - off + h * HOUR_MS;

  const out: Date[] = [];
  let day = dayOf(now.getTime());
  let used = 0;
  let cap = perDay;
  let endHour = Math.min(24, opts.todayEndHour ?? hourEnd);
  let cursor = Math.max(now.getTime(), at(day, hourStart));
  for (let i = 0; i < count; i++) {
    let next = cursor + deliveryGapMs(random);
    if (used >= cap || next >= at(day, endHour)) {
      day += 1;
      used = 0;
      cap = perDay;
      endHour = hourEnd;
      next = at(day, hourStart) + deliveryGapMs(random);
    }
    out.push(new Date(next));
    cursor = next;
    used += 1;
  }
  return out;
}

export function spacedSendAt(country: string, now: Date, pace: Pace, opts: SendWindowOpts = {}, random = Math.random) {
  const gap = deliveryGapMs(random);
  const lower = Math.max(now.getTime(), opts.notBefore?.getTime() || 0, opts.after?.getTime() || 0);
  const earliest = new Date(lower + gap);
  /**
   * 0113：`after` 在这一步被并进 earliest，下面的 nextSendAt 拿不到它，
   * 所以「今天这个邮箱是否已经在排信」必须在这里算好传下去 ——
   * 否则上午优先会把当天下午排的信全部误推到第二天。
   */
  const tz = resolveLeadTimezone(country, opts.timezone);
  const window = nextSendAt(country, earliest, pace, {
    ...opts,
    after: undefined,
    notBefore: undefined,
    todayHasQueue: queuedOnSameLocalDay(opts.after, now, tz),
  });
  // A closed window must not collapse every recipient onto the same opening minute.
  return window.getTime() === earliest.getTime() ? window : new Date(window.getTime() + gap);
}
