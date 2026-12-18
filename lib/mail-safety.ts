import { resolveUserTimezone } from "./autopilot/send-time";
import { zonedParts } from "./schedule";

function configured(value: string | undefined, defaultValue: number, maximum: number, integer = false) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number <= maximum && (!integer || Number.isInteger(number)) ? number : defaultValue;
}

export const mailSafetyConfig = {
  bounceRate: configured(process.env.MAIL_BOUNCE_RATE_PERCENT, 3, 100) / 100,
  minimumWeeklySends: 20,
  dailyBounces: configured(process.env.MAIL_BOUNCE_24H_LIMIT, 3, Number.MAX_SAFE_INTEGER, true),
  /** 预热天数：前 14 天走阶梯，第 15 天起进入稳定期。 */
  warmupDays: 14,
  /** 预热阶梯，按绑定后的第几天（用户当地日历）。超出最后一段即稳定期。 */
  warmup: [
    { throughDay: 3, limit: 7 },
    { throughDay: 7, limit: 15 },
    { throughDay: 14, limit: 20 },
  ],
  /**
   * 稳定期上限。预热曲线是天花板而不是起点：成熟邮箱也停在这里，
   * 邮箱自己的「每日上限」只能再往下收紧，不能靠调高它突破 30。
   */
  steadyLimit: 30,
} as const;

function localDay(date: Date, timezone: string) {
  const { y, m, d } = zonedParts(date, timezone);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}

/** 这个邮箱今天实际能发几封：取值先看预热阶梯，14 天后落在稳定期上限，再和邮箱自己的「每日上限」取小。 */
export function mailboxLimit(box: { boundAt: Date | null; dailyLimit: number; skipWarmup?: boolean; overrideDailyLimit?: number }, now: Date, timezone: string) {
  const zone = resolveUserTimezone(timezone);
  const day = box.boundAt ? Math.max(1, localDay(now, zone) - localDay(box.boundAt, zone) + 1) : 0;
  const warmupDay = day >= 1 && day <= mailSafetyConfig.warmupDays ? day : null;
  const step = warmupDay === null ? undefined : mailSafetyConfig.warmup.find((s) => warmupDay <= s.throughDay);
  const curve = step ? step.limit : mailSafetyConfig.steadyLimit;
  const limit = box.skipWarmup ? (box.overrideDailyLimit ?? 10) : Math.min(box.dailyLimit, curve);
  return { warmupDay, effectiveLimit: limit };
}
