/**
 * 定时任务的时区与重复规则。
 * scheduledTime 是 timezone 里的当地钟面时间，不是 UTC。
 * Asia/Shanghai 没有夏令时；America/New_York 这类时区按 IANA 规则换算。
 */
import { lookupTimezone } from "@/lib/autopilot/send-time";

export const DEFAULT_SCHEDULE_LABEL = "每天";
export const DEFAULT_SCHEDULED_TIME = "09:00";
export const DEFAULT_TIMEZONE = "Asia/Shanghai";

/** 自动客户开发的默认节奏：不绑用户时区的固定钟点，按每个目标国家的当地时段扫描（周末也扫）。 */
export const COUNTRY_HOURS_LABEL = "按对方工作时间";

export function isCountryHoursSchedule(spec: { scheduleLabel: string }) {
  return spec.scheduleLabel === COUNTRY_HOURS_LABEL;
}

/** (任务, 国家, 当地日期) 对应的执行槽。国家用目标名单里的写法，日期是该国当地日历日。 */
export function countrySlotOf(country: string, localDate: string) {
  return `outreach:${country.trim()}@${localDate}`;
}

export const SCHEDULE_LABELS = [
  "每天",
  "工作日",
  "每周",
  "每周日",
  "每周一",
  "每周二",
  "每周三",
  "每周四",
  "每周五",
  "每周六",
  "一次",
] as const;

export type ScheduleLabel = (typeof SCHEDULE_LABELS)[number];

export type ScheduleSpec = {
  scheduleLabel: string;
  scheduledTime: string;
  timezone: string;
};

const WEEKDAY_CHAR = ["日", "一", "二", "三", "四", "五", "六"];
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function isScheduleLabel(s: string): s is ScheduleLabel {
  return (SCHEDULE_LABELS as readonly string[]).includes(s);
}

export function assertTimezone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  } catch {
    throw Object.assign(new Error(`无效时区：${timeZone}`), { status: 400 });
  }
}

export function parseScheduledTime(value: string): { hh: number; mm: number } {
  const m = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(value.trim());
  if (!m) throw Object.assign(new Error("执行时间须为 HH:mm，例如 09:00"), { status: 400 });
  return { hh: Number(m[1]), mm: Number(m[2]) };
}

export type ZonedParts = { y: number; m: number; d: number; hh: number; mm: number; ss: number; weekday: number };

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  let hh = Number(map.hour);
  if (hh === 24) hh = 0;
  return {
    y: Number(map.year),
    m: Number(map.month),
    d: Number(map.day),
    hh,
    mm: Number(map.minute),
    ss: Number(map.second),
    weekday: WD[map.weekday] ?? 0,
  };
}

/** 该瞬间在 timeZone 下的墙钟，相对 UTC 的偏移（毫秒）。正值表示当地比 UTC 快。 */
export function tzOffsetMs(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - date.getTime();
}

/** 把当地墙钟换成 UTC 瞬间。夏令时缺口用第二次偏移校正。 */
export function zonedTimeToUtc(y: number, m: number, d: number, hh: number, mm: number, timeZone: string): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  const offset1 = tzOffsetMs(new Date(guess), timeZone);
  let utc = guess - offset1;
  const offset2 = tzOffsetMs(new Date(utc), timeZone);
  if (offset2 !== offset1) utc = guess - offset2;
  return new Date(utc);
}

function addDays(y: number, m: number, d: number, days: number) {
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function weekdayOf(y: number, m: number, d: number, timeZone: string) {
  return zonedParts(zonedTimeToUtc(y, m, d, 12, 0, timeZone), timeZone).weekday;
}

function labelMatches(label: string, weekday: number): boolean {
  if (label === "每天" || label === "一次") return true;
  if (label === "工作日") return weekday >= 1 && weekday <= 5;
  if (label === "每周") return weekday === 1;
  const m = /^每周([日一二三四五六])$/.exec(label);
  if (m) return WEEKDAY_CHAR[weekday] === m[1];
  return false;
}

/** 严格晚于 after 的下一次触发。 */
export function nextOccurrence(spec: ScheduleSpec, after: Date): Date {
  assertTimezone(spec.timezone);
  const { hh, mm } = parseScheduledTime(spec.scheduledTime);
  if (!isScheduleLabel(spec.scheduleLabel)) {
    throw Object.assign(new Error(`不支持的重复规则：${spec.scheduleLabel}`), { status: 400 });
  }
  const start = zonedParts(after, spec.timezone);
  for (let i = 0; i < 21; i++) {
    const day = addDays(start.y, start.m, start.d, i);
    if (!labelMatches(spec.scheduleLabel, weekdayOf(day.y, day.m, day.d, spec.timezone))) continue;
    const instant = zonedTimeToUtc(day.y, day.m, day.d, hh, mm, spec.timezone);
    if (instant.getTime() > after.getTime()) return instant;
  }
  throw Object.assign(new Error("无法计算下一次执行时间"), { status: 400 });
}

/** 一次执行对应的时间槽。同一任务同一槽只允许一条 run。 */
export function slotOf(spec: ScheduleSpec, runAt: Date): string {
  const p = zonedParts(runAt, spec.timezone);
  const date = `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
  return `${spec.scheduleLabel}@${date}T${spec.scheduledTime}`;
}

export function timezoneForCountry(country: string): string | undefined {
  return lookupTimezone(country);
}

/**
 * 推荐发送时刻：客户当地工作日 9:00–17:00 内则 2 分钟后，否则下一个工作日 09:00。
 * 认不出国家时用 fallbackTz（任务时区）。
 */
export function recommendSendAt(country: string, fallbackTz: string, now = new Date()): Date {
  const tz = timezoneForCountry(country) || fallbackTz || DEFAULT_TIMEZONE;
  assertTimezone(tz);
  const p = zonedParts(now, tz);
  if (p.weekday >= 1 && p.weekday <= 5 && p.hh >= 9 && p.hh < 17) {
    return new Date(now.getTime() + 2 * 60_000);
  }
  return nextOccurrence({ scheduleLabel: "工作日", scheduledTime: "09:00", timezone: tz }, now);
}

export type TaskPreset = {
  id: string;
  title: string;
  description: string;
  prompt: string;
  scheduleLabel: string;
  scheduledTime: string;
  timezone: string;
};

export const PRESETS: TaskPreset[] = [
  {
    id: "auto-outreach",
    title: "自动客户开发",
    description: "按每个目标国家的当地时段跑找线索、背调、写信（约 08:00–16:30，周末照发）。信在对方当地上午发出。同一国家同一天只跑一次。需要的话可以手动指定一个固定时间。",
    prompt: "确定性管线：按目标国家当地时段分别处理，每个国家最多 5 个新线索。背调、写信，按最近一次托管任务的等级只存草稿或排队。不走自由文本。同一国家同一当地日期只跑一次。",
    scheduleLabel: COUNTRY_HOURS_LABEL,
    scheduledTime: "",
    timezone: "Asia/Shanghai",
  },
  {
    id: "daily-inbox",
    title: "每日收信",
    description: "同步收件箱，分类回复意图，列出需要回复的客户，并保存建议回复草稿。草稿不会自动发送。",
    prompt: "确定性管线：同步 IMAP，分类意图，为需要回复的客户保存建议回复草稿。禁止自动发送。",
    scheduleLabel: "每天",
    scheduledTime: "09:30",
    timezone: "Asia/Shanghai",
  },
  {
    id: "daily-briefing",
    title: "每日简报",
    description: "汇总昨天的新线索、已发信、客户回复和积分消耗。",
    prompt: "确定性管线：汇总昨日新线索、发信、回复和积分，写入执行记录。",
    scheduleLabel: "每天",
    scheduledTime: "08:30",
    timezone: "Asia/Shanghai",
  },
  {
    id: "daily-new-leads",
    title: "每日新线索开发信",
    description: "每天早上查看新线索，读取公司资料后为有邮箱的客户写开发信草稿。",
    prompt:
      "你在自动任务模式。请先调用 get_company 读取我方公司资料，再调用 list_leads（stage=新线索，limit=10）。对有邮箱的客户，根据其公司、国家和备注各写一封开发信，用 save_draft 保存。不要编造认证、案例、价格；缺的信息用[方括号占位]。不要调用 queue_email。最后用几句话总结处理了哪些客户。",
    scheduleLabel: "每天",
    scheduledTime: "09:00",
    timezone: "Asia/Shanghai",
  },
  {
    id: "weekday-digest",
    title: "工作日线索摘要",
    description: "每个工作日早上只读汇总客户阶段，并指出优先跟进的客户。",
    prompt:
      "你在自动任务模式。调用 list_leads 查看客户（limit=50）。按阶段汇总数量，并指出最多 5 个值得优先跟进的客户及理由（只根据已有字段，不要编造）。这是背调式整理：不要写入客户库，不要发信。",
    scheduleLabel: "工作日",
    scheduledTime: "09:00",
    timezone: "Asia/Shanghai",
  },
  {
    id: "daily-queue-send",
    title: "每日自动排队发信",
    description: "为新线索写开发信，并在自动任务模式下按客户时区排队发送。",
    prompt:
      "你在自动任务模式，可以排队发送。先 get_company，再 list_leads（stage=新线索，limit=5）。对有邮箱的客户：用 save_draft 写一封开发信，然后用 queue_email 排队（系统会按客户时区选发送时间，并遵守禁止联系名单和每日上限）。某一封失败就跳过，并在总结里说明原因。不要编造事实。",
    scheduleLabel: "每天",
    scheduledTime: "09:00",
    timezone: "Asia/Shanghai",
  },
];

export function presetById(id: string) {
  return PRESETS.find((p) => p.id === id);
}
