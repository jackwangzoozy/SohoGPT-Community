/** 按客户所在时区，把发送时间放在当地上午到下午（09:00–16:30），避开深夜；周末照发。 */

import type { Pace } from "./budget";

type Weekend = "sat-sun" | "fri-sat";

const ZONES: { tz: string; weekend?: Weekend; names: string[] }[] = [
  { tz: "Asia/Shanghai", names: ["cn", "chn", "china", "中国", "中华人民共和国"] },
  { tz: "America/New_York", names: ["us", "usa", "united states", "united states of america", "america", "美国", "美利坚"] },
  { tz: "Europe/London", names: ["gb", "gbr", "uk", "united kingdom", "britain", "england", "英国"] },
  { tz: "Europe/Berlin", names: ["de", "deu", "germany", "deutschland", "德国"] },
  { tz: "Europe/Paris", names: ["fr", "fra", "france", "法国"] },
  { tz: "Europe/Madrid", names: ["es", "esp", "spain", "西班牙"] },
  { tz: "Europe/Rome", names: ["it", "ita", "italy", "意大利"] },
  { tz: "Europe/Amsterdam", names: ["nl", "nld", "netherlands", "holland", "荷兰"] },
  { tz: "Europe/Brussels", names: ["be", "bel", "belgium", "比利时"] },
  { tz: "Europe/Warsaw", names: ["pl", "pol", "poland", "波兰"] },
  { tz: "Europe/Stockholm", names: ["se", "swe", "sweden", "瑞典"] },
  { tz: "Europe/Zurich", names: ["ch", "che", "switzerland", "瑞士"] },
  { tz: "Europe/Vienna", names: ["at", "aut", "austria", "奥地利"] },
  { tz: "Europe/Lisbon", names: ["pt", "prt", "portugal", "葡萄牙"] },
  { tz: "Europe/Athens", names: ["gr", "grc", "greece", "希腊"] },
  { tz: "Europe/Prague", names: ["cz", "cze", "czech", "czech republic", "czechia", "捷克"] },
  { tz: "Europe/Budapest", names: ["hu", "hun", "hungary", "匈牙利"] },
  { tz: "Europe/Bucharest", names: ["ro", "rou", "romania", "罗马尼亚"] },
  { tz: "Europe/Copenhagen", names: ["dk", "dnk", "denmark", "丹麦"] },
  { tz: "Europe/Helsinki", names: ["fi", "fin", "finland", "芬兰"] },
  { tz: "Europe/Oslo", names: ["no", "nor", "norway", "挪威"] },
  { tz: "Europe/Dublin", names: ["ie", "irl", "ireland", "爱尔兰"] },
  { tz: "Asia/Riyadh", weekend: "fri-sat", names: ["sa", "sau", "ksa", "saudi", "saudi arabia", "沙特", "沙特阿拉伯"] },
  { tz: "Asia/Dubai", names: ["ae", "are", "uae", "dubai", "united arab emirates", "阿联酋", "迪拜"] },
  { tz: "Asia/Qatar", weekend: "fri-sat", names: ["qa", "qat", "qatar", "卡塔尔"] },
  { tz: "Asia/Kuwait", weekend: "fri-sat", names: ["kw", "kwt", "kuwait", "科威特"] },
  { tz: "Asia/Bahrain", weekend: "fri-sat", names: ["bh", "bhr", "bahrain", "巴林"] },
  { tz: "Asia/Muscat", weekend: "fri-sat", names: ["om", "omn", "oman", "阿曼"] },
  { tz: "Africa/Cairo", weekend: "fri-sat", names: ["eg", "egy", "egypt", "埃及"] },
  { tz: "Asia/Amman", weekend: "fri-sat", names: ["jo", "jor", "jordan", "约旦"] },
  { tz: "Asia/Baghdad", weekend: "fri-sat", names: ["iq", "irq", "iraq", "伊拉克"] },
  { tz: "Asia/Jerusalem", weekend: "fri-sat", names: ["il", "isr", "israel", "以色列"] },
  { tz: "Asia/Aden", weekend: "fri-sat", names: ["ye", "yem", "yemen", "也门"] },
  { tz: "Africa/Tripoli", weekend: "fri-sat", names: ["ly", "lby", "libya", "利比亚"] },
  { tz: "Africa/Khartoum", weekend: "fri-sat", names: ["sd", "sdn", "sudan", "苏丹"] },
  { tz: "Europe/Istanbul", names: ["tr", "tur", "turkey", "türkiye", "土耳其"] },
  { tz: "Africa/Casablanca", names: ["ma", "mar", "morocco", "摩洛哥"] },
  { tz: "Africa/Tunis", names: ["tn", "tun", "tunisia", "突尼斯"] },
  { tz: "Africa/Algiers", names: ["dz", "dza", "algeria", "阿尔及利亚"] },
  { tz: "Africa/Johannesburg", names: ["za", "zaf", "south africa", "南非"] },
  { tz: "Africa/Lagos", names: ["ng", "nga", "nigeria", "尼日利亚"] },
  { tz: "Africa/Nairobi", names: ["ke", "ken", "kenya", "肯尼亚"] },
  { tz: "Africa/Accra", names: ["gh", "gha", "ghana", "加纳"] },
  { tz: "Asia/Kolkata", names: ["in", "ind", "india", "印度"] },
  { tz: "Asia/Karachi", names: ["pk", "pak", "pakistan", "巴基斯坦"] },
  { tz: "Asia/Dhaka", names: ["bd", "bgd", "bangladesh", "孟加拉"] },
  { tz: "Asia/Ho_Chi_Minh", names: ["vn", "vnm", "vietnam", "越南"] },
  { tz: "Asia/Bangkok", names: ["th", "tha", "thailand", "泰国"] },
  { tz: "Asia/Jakarta", names: ["id", "idn", "indonesia", "印尼", "印度尼西亚"] },
  { tz: "Asia/Kuala_Lumpur", names: ["my", "mys", "malaysia", "马来西亚"] },
  { tz: "Asia/Singapore", names: ["sg", "sgp", "singapore", "新加坡"] },
  { tz: "Asia/Manila", names: ["ph", "phl", "philippines", "菲律宾"] },
  { tz: "Asia/Tokyo", names: ["jp", "jpn", "japan", "日本"] },
  { tz: "Asia/Seoul", names: ["kr", "kor", "korea", "south korea", "韩国", "南韩"] },
  { tz: "Asia/Taipei", names: ["tw", "twn", "taiwan", "台湾", "台灣"] },
  { tz: "Asia/Hong_Kong", names: ["hk", "hkg", "hong kong", "香港"] },
  { tz: "Australia/Sydney", names: ["au", "aus", "australia", "澳大利亚", "澳洲"] },
  { tz: "Pacific/Auckland", names: ["nz", "nzl", "new zealand", "新西兰"] },
  { tz: "America/Sao_Paulo", names: ["br", "bra", "brazil", "巴西"] },
  { tz: "America/Mexico_City", names: ["mx", "mex", "mexico", "墨西哥"] },
  { tz: "America/Argentina/Buenos_Aires", names: ["ar", "arg", "argentina", "阿根廷"] },
  { tz: "America/Santiago", names: ["cl", "chl", "chile", "智利"] },
  { tz: "America/Bogota", names: ["co", "col", "colombia", "哥伦比亚"] },
  { tz: "America/Lima", names: ["pe", "per", "peru", "秘鲁"] },
  { tz: "America/Toronto", names: ["ca", "can", "canada", "加拿大"] },
  { tz: "Asia/Tbilisi", names: ["ge", "geo", "georgia", "格鲁吉亚", "乔治亚"] },
  { tz: "Europe/Moscow", names: ["ru", "rus", "russia", "俄罗斯"] },
  { tz: "Europe/Kyiv", names: ["ua", "ukr", "ukraine", "乌克兰"] },
  { tz: "Asia/Almaty", names: ["kz", "kaz", "kazakhstan", "哈萨克斯坦"] },
];

const TZ = new Map<string, { tz: string; weekend: Weekend }>();
for (const zone of ZONES) {
  for (const name of zone.names) TZ.set(name.toLowerCase(), { tz: zone.tz, weekend: zone.weekend ?? "sat-sun" });
}

const US_KEYS = new Set(["us", "usa", "united states", "united states of america", "america", "美国", "美利坚"]);
const CA_KEYS = new Set(["ca", "can", "canada", "加拿大"]);

const CA_REGION: { tz: string; names: string[] }[] = [
  { tz: "America/Vancouver", names: ["vancouver", "british columbia"] },
  { tz: "America/Edmonton", names: ["calgary", "edmonton", "alberta"] },
  { tz: "America/Winnipeg", names: ["winnipeg", "manitoba"] },
  { tz: "America/Toronto", names: ["toronto", "ottawa", "ontario", "montreal", "quebec"] },
  { tz: "America/Halifax", names: ["halifax", "nova scotia"] },
];

const US_REGION: { tz: string; names: string[] }[] = [
  { tz: "America/New_York", names: ["washington dc", "district of columbia", "new york", "nyc", "florida", "miami", "boston", "massachusetts", "georgia", "atlanta", "pennsylvania", "ohio"] },
  { tz: "America/Chicago", names: ["texas", "chicago", "illinois", "dallas", "houston", "austin", "minnesota", "wisconsin", "missouri", "louisiana"] },
  { tz: "America/Denver", names: ["colorado", "denver", "utah", "new mexico", "montana", "wyoming", "idaho"] },
  { tz: "America/Phoenix", names: ["arizona", "phoenix"] },
  { tz: "America/Los_Angeles", names: ["california", "los angeles", "san francisco", "seattle", "portland", "washington", "oregon", "nevada", "las vegas", "ca"] },
];

function tidyPlace(raw: string) {
  let s = raw.trim().toLowerCase();
  s = s.replace(/\bu\.s\.a\.?\b/g, "usa").replace(/\bu\.s\.?\b/g, "us");
  s = s.replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
  s = s.replace(/^(the|kingdom of|republic of)\s+/, "");
  return s.trim();
}

function normalizePlace(raw: string) {
  const regions = [...raw.matchAll(/\(([^)]+)\)/g)].map((m) => tidyPlace(m[1] || ""));
  return { key: tidyPlace(raw.replace(/\([^)]*\)/g, " ")), regions };
}

function hasRegionName(key: string, name: string) {
  if (name.length <= 2) return key === name;
  if (key === name) return true;
  return key.includes(name);
}

function regionZone(region: string, table: { tz: string; names: string[] }[]) {
  const key = tidyPlace(region);
  if (!key) return undefined;
  const ranked = table.flatMap((zone) => zone.names.map((name) => ({ tz: zone.tz, name }))).sort((a, b) => b.name.length - a.name.length);
  return ranked.find((item) => hasRegionName(key, item.name))?.tz;
}

function usZone(region: string) {
  return regionZone(region, US_REGION);
}

function zoneOf(country: string) {
  const { key, regions } = normalizePlace(country);
  const base = TZ.get(key);
  const usFromRegion = regions.map((region) => usZone(region)).find(Boolean);
  if (base && US_KEYS.has(key) && usFromRegion) return { tz: usFromRegion, weekend: base.weekend };
  if (base && CA_KEYS.has(key)) {
    const city = regions.map((region) => regionZone(region, CA_REGION)).find(Boolean);
    if (city) return { tz: city, weekend: base.weekend };
    return base;
  }
  if (base) return base;
  const regionTz = usFromRegion || usZone(key);
  if (regionTz) return { tz: regionTz, weekend: "sat-sun" as Weekend };
  return undefined;
}

/** 认得出国家时返回 IANA 时区，否则 undefined。美国能看出州或城市时用该州时区。 */
export function lookupTimezone(country: string): string | undefined {
  return zoneOf(country)?.tz;
}

/** 该国的周末定义。目前不用于拦发送（见 SEND_ON_WEEKEND），保留给按国家开关周末时使用。 */
export function weekendKind(country: string): Weekend {
  return zoneOf(country)?.weekend ?? "sat-sun";
}

export const DEFAULT_USER_TIMEZONE = "Asia/Shanghai";

/** 用户资料里的时区。空值或无法识别时回到上海，日额度按这个时区的零点计算。 */
export function resolveUserTimezone(value?: string | null) {
  const raw = (value || "").trim() || DEFAULT_USER_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw }).format(0);
    return raw;
  } catch {
    return DEFAULT_USER_TIMEZONE;
  }
}

/** 给定时刻在该时区的当天 00:00，返回对应的 UTC 时间。 */
export function startOfZonedDay(now: Date, timeZone = DEFAULT_USER_TIMEZONE) {
  const zone = resolveUserTimezone(timeZone);
  const p = zonedParts(now, zone);
  return zonedTimeToUtc(p.year, p.month, p.day, 0, 0, zone);
}

export function timezoneForCountry(country: string) {
  return lookupTimezone(country) || "UTC";
}

/** 客户没有自带时区，国家也认不出。发送窗口会落到 UTC。 */
export function timezoneGuessedAsUtc(country: string, timezone?: string | null) {
  return !(timezone || "").trim() && !lookupTimezone(country || "");
}

/** 客户自带时区优先；无效时退回国家表，再退回 UTC。 */
export function resolveLeadTimezone(country: string, timezone?: string | null) {
  const custom = (timezone || "").trim();
  if (custom) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: custom }).format(0);
      return custom;
    } catch {
      /* 继续用国家 */
    }
  }
  return timezoneForCountry(country);
}

export type Zoned = { year: number; month: number; day: number; hour: number; minute: number; weekday: string };

export function zonedParts(date: Date, timeZone: string): Zoned {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hourCycle: "h23",
  });
  const bag: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) bag[p.type] = p.value;
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour: Number(bag.hour),
    minute: Number(bag.minute),
    weekday: bag.weekday ?? "",
  };
}

/** 把时区墙上时间转成 UTC。第一次用猜测点的偏移，夏令时缺口再校正一次。 */
export function zonedTimeToUtc(y: number, m: number, d: number, hh: number, mm: number, timeZone: string) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const offsetAt = (instant: number) => {
    const p = zonedParts(new Date(instant), timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - instant;
  };
  const offset1 = offsetAt(guess);
  let utc = guess - offset1;
  const offset2 = offsetAt(utc);
  if (offset2 !== offset1) utc = guess - offset2;
  return new Date(utc);
}

function calendarWeekday(y: number, m: number, d: number) {
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

function addCalendarDays(y: number, m: number, d: number, n: number) {
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() };
}

const WINDOW_START = 9 * 60;
const WINDOW_END = 16 * 60 + 30;
/** 开发管线比发送窗口早一小时开始，赶在对方上班前写完。 */
const PREP_START = 8 * 60;
/**
 * 上午这一档到几点为止（0113）。
 *
 * 只在一种情况下用到：**当天还没排过任何信**，而现在已经过了 11 点。
 * 那时把首封塞进下午，等于让一封开发信落在收件人午休后的第二屏；
 * 推到第二天 09:00 更值。当天已经在排（游标落在今天）就照常往下排，
 * 不能因为「下午不好」就把当天剩余额度作废——那会直接压下总发送量。
 */
const MORNING_END = 11 * 60;

/**
 * 周末也照常发送（业务口径，2026-11）。
 *
 * 以前把「对方当地的周末」当成不发信的日子：欧美跳周六周日，中东跳周五周六，全部顺延到下一个工作日。
 * 实际结果是周末两天的额度被硬压到周一，排期扎堆、单位时间发信量反而更集中；
 * 而开发信的收件人周末照样看手机、照样回邮件，等他上班那封已经被埋在收件箱底部了。
 * 现在只按当地钟点（09:00–16:30）排，周末照发，节假日表（holidays）仍然生效。
 *
 * 留一个显式开关、而不是把周末判定整段删掉：将来若要按国家重新关掉周末，改这一个常量。
 */
const SEND_ON_WEEKEND: boolean = true;

function isWeekendDay(weekday: string, kind: Weekend) {
  if (kind === "fri-sat") return weekday === "Fri" || weekday === "Sat";
  return weekday === "Sat" || weekday === "Sun";
}

export type CountryWorkday = {
  /** 当地发送窗口内（08:00–16:30）为 true。周末不再拦，见 SEND_ON_WEEKEND。 */
  due: boolean;
  /** 该国当地日历日，用作 (任务, 国家, 当地日期) 幂等槽。 */
  localDate: string;
  timezone: string;
  minutes: number;
};

/**
 * 这个国家此刻要不要跑找线索→背调→写信。
 * 窗口从当地 08:00 到 16:30：比 09:00 的发送窗口早一点，引擎中途恢复时只要还在窗口内也会补跑。
 * 16:30 之后不跑，等第二天。周末同样跑 —— 周末不发信就等于周一把两天的量挤在一起。
 */
export function countryWorkdaySlot(country: string, now: Date, timezone?: string | null): CountryWorkday {
  const tz = resolveLeadTimezone(country, timezone);
  const weekend = weekendKind(country);
  const local = zonedParts(now, tz);
  const minutes = local.hour * 60 + local.minute;
  const localDate = `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
  const workday = SEND_ON_WEEKEND || !isWeekendDay(local.weekday, weekend);
  const due = workday && minutes >= PREP_START && minutes <= WINDOW_END;
  return { due, localDate, timezone: tz, minutes };
}

export type SendWindowOpts = {
  timezone?: string | null;
  /** 不早于这个时刻。落在窗口内就按这个时刻发，不再额外等一个间隔。 */
  notBefore?: Date;
  /** 同一时区上一封的计划时间。本封再隔一个节奏，避免扎在同一分钟。 */
  after?: Date;
  /**
   * 覆盖国家默认周末。沙特默认周五周六；欧美默认周六周日。
   * 注意：当前周末不拦发送（见 SEND_ON_WEEKEND），这个选项只有在开关翻回 false 时才起作用，
   * 保留它是为了将来按国家开关周末时不用改调用方。
   */
  weekend?: Weekend;
  /** 当地日期 YYYY-MM-DD。这些日子不发送，顺延到下一个窗口。 */
  holidays?: string[];
  /**
   * 上午优先（0113）：如果现在是对方的下午，而且这个邮箱今天一封信都还没排，
   * 就把这封推到第二天上午，而不是当天下午。已经排过信（游标在今天）就照常顺排，
   * 下午仍然作为溢出档使用。跟进信不传这个标记。
   */
  preferMorning?: boolean;
  /**
   * 今天这个邮箱是不是已经在排信了。`spacedSendAt` 会先吃掉 `after`（用它算最早时刻），
   * 所以要单独把结论传进来；不传就按 `after` 自己判断。
   */
  todayHasQueue?: boolean;
};

/**
 * 窗口内的第一封按当前时间发送。
 * 同一时区已有上一封时，均衡再隔 60 分钟，冲刺再隔 15 分钟；加完超出 16:30 就顺延。
 * 窗口外顺延到第二天上午：均衡 09:30，冲刺 09:05。周末照发（SEND_ON_WEEKEND），只有节假日顺延。
 * 客户时区优先于国家。
 */
function localDateKey(p: { year: number; month: number; day: number }) {
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function dayBlocked(weekday: string, date: string, weekend: Weekend, holidays: string[]) {
  const weekendOff = !SEND_ON_WEEKEND && isWeekendDay(weekday, weekend);
  return weekendOff || holidays.includes(date);
}

/** 游标是不是落在 now 的同一个当地日期 —— 用来判断「今天这个邮箱已经在排信了」。 */
export function queuedOnSameLocalDay(at: Date | undefined, now: Date, tz: string) {
  if (!at) return false;
  const a = zonedParts(at, tz);
  const b = zonedParts(now, tz);
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

export function nextSendAt(country: string, now: Date, pace: Pace, opts: SendWindowOpts = {}) {
  const tz = resolveLeadTimezone(country, opts.timezone);
  const weekend = opts.weekend ?? weekendKind(country);
  const holidays = opts.holidays ?? [];
  const gap = pace === "sprint" ? 15 : 60;
  let earliest = now;
  if (opts.notBefore && opts.notBefore.getTime() > earliest.getTime()) earliest = opts.notBefore;
  if (opts.after) {
    const spaced = new Date(opts.after.getTime() + gap * 60_000);
    if (spaced.getTime() > earliest.getTime()) earliest = spaced;
  }
  const local = zonedParts(earliest, tz);
  const minutes = local.hour * 60 + local.minute;
  const off = dayBlocked(local.weekday, localDateKey(local), weekend, holidays);
  /**
   * 0113 上午优先：只在「就是今天、已经过了上午、今天还没排过信」这一种情况下
   * 把这封推到下一个工作日 09:00/09:05。其它情况一律保持原来的顺排行为。
   */
  const nowLocal = zonedParts(now, tz);
  const todayHasQueue = opts.todayHasQueue ?? queuedOnSameLocalDay(opts.after, now, tz);
  const coldAfternoon = Boolean(opts.preferMorning) && !off
    && local.year === nowLocal.year && local.month === nowLocal.month && local.day === nowLocal.day
    && minutes >= MORNING_END && !todayHasQueue;
  if (!off && !coldAfternoon && minutes >= WINDOW_START && minutes <= WINDOW_END) return earliest;

  let days = !off && !coldAfternoon && minutes < WINDOW_START ? 0 : 1;
  for (let i = 0; i < 14; i++) {
    const date = addCalendarDays(local.year, local.month, local.day, days);
    const wd = calendarWeekday(date.year, date.month, date.day)!;
    const key = localDateKey(date);
    if (!dayBlocked(wd, key, weekend, holidays)) {
      const startMin = pace === "sprint" ? 9 * 60 + 5 : 9 * 60 + 30;
      return zonedTimeToUtc(date.year, date.month, date.day, Math.floor(startMin / 60), startMin % 60, tz);
    }
    days++;
  }
  return new Date(earliest.getTime() + 24 * 60 * 60_000);
}

/** 同一时区按节奏错开。不同时区各自排，不会把另一个国家推出它的发送窗口。 */
export function staggerSendTimes(
  items: { country: string; timezone?: string | null }[],
  now: Date,
  pace: Pace,
): Date[] {
  const previous = new Map<string, Date>();
  const out: Date[] = [];
  for (const item of items) {
    const tz = resolveLeadTimezone(item.country, item.timezone);
    const at = nextSendAt(item.country, now, pace, { timezone: item.timezone, after: previous.get(tz) });
    previous.set(tz, at);
    out.push(at);
  }
  return out;
}
