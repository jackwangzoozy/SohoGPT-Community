import { sameCountry } from "@/lib/markets";

/** 托管预算、暂停条件、市场单元预检。纯函数，方便单测。 */

/** 托管每写出一封开发信扣的积分（对齐 sohobot 约 10 积分/封，CREDIT_PER_LEAD 可调）。 */
export const CREDIT_PER_LEAD = (() => {
  const n = Number(process.env.CREDIT_PER_LEAD);
  return Number.isInteger(n) && n >= 1 ? n : 10;
})();

/**
 * 托管按“写出的信”扣积分，一封 CREDIT_PER_LEAD。
 * “今日已用积分”（每日积分上限、详情页“今日”）都用这个函数从信数换算，不要再直接拿信数当积分。
 */
export function creditsForDrafts(drafts: number) {
  return Math.max(0, drafts) * CREDIT_PER_LEAD;
}
export const QUALIFIED_FIT = 80;
export const FAILURE_LIMIT = 3;

export type BudgetMode = "reserve" | "fixed" | "goal";
export type Autonomy = "research" | "draft" | "send";
export type Pace = "balanced" | "sprint";

export type PauseReason =
  | "insufficient_balance"
  | "daily_credit_cap"
  | "daily_mailbox_cap"
  | "failure"
  | "missing_company";

export function normalizeBudgetMode(v: string | null | undefined): BudgetMode | null {
  if (v === "reserve" || v === "keep_balance") return "reserve";
  if (v === "fixed" || v === "fixed_credits" || v === "" || v == null) return "fixed";
  if (v === "goal" || v === "qualified_leads") return "goal";
  return null;
}

export function normalizeAutonomy(v: string | null | undefined): Autonomy | null {
  if (!v) return null;
  if (v === "research") return "research";
  if (v === "draft" || v === "draft_only") return "draft";
  if (v === "send" || v === "full") return "send";
  return null;
}

export function normalizePace(v: string | null | undefined): Pace {
  return v === "sprint" ? "sprint" : "balanced";
}

/** 旧 automation 列 ↔ 新 autonomy */
export function legacyAutomation(a: Autonomy): string {
  if (a === "research") return "research";
  if (a === "draft") return "draft_only";
  return "full";
}

export type ResolvedBudget = {
  mode: BudgetMode;
  reserveCredits: number;
  capCredits: number;
  goalQualifiedLeads: number;
  dailyCapCredits: number;
  dailyCapPerMailbox: number;
};

/** 新列优先；旧数据只有 budget_value / daily_cap 时按模式回填 */
export function resolveBudget(row: {
  budgetMode: string;
  budgetValue: number;
  dailyCap: number;
  reserveCredits?: number | null;
  capCredits?: number | null;
  goalQualifiedLeads?: number | null;
  dailyCapCredits?: number | null;
}): ResolvedBudget {
  const mode = normalizeBudgetMode(row.budgetMode) ?? "fixed";
  const legacy = Math.max(0, row.budgetValue || 0);
  return {
    mode,
    reserveCredits: row.reserveCredits ?? (mode === "reserve" ? legacy : 0),
    capCredits: row.capCredits ?? (mode === "fixed" ? legacy : 0),
    goalQualifiedLeads: row.goalQualifiedLeads ?? (mode === "goal" ? legacy : 0),
    dailyCapCredits: row.dailyCapCredits ?? 0,
    dailyCapPerMailbox: row.dailyCap > 0 ? row.dailyCap : 0,
  };
}

export function resolveAutonomy(row: { autonomy?: string | null; automation?: string | null }): Autonomy {
  return normalizeAutonomy(row.autonomy) ?? normalizeAutonomy(row.automation) ?? "draft";
}

/** 这一轮还能花多少积分（不含每日上限，每日上限单独暂停） */
export function spendableCredits(input: {
  mode: BudgetMode;
  balance: number;
  reserveCredits: number;
  capCredits: number;
  creditsSpent: number;
}): number {
  const balance = Math.max(0, input.balance);
  if (input.mode === "reserve") return Math.max(0, balance - Math.max(0, input.reserveCredits));
  if (input.mode === "fixed") return Math.max(0, Math.min(balance, Math.max(0, input.capCredits) - Math.max(0, input.creditsSpent)));
  return balance;
}

/** 首次写成一封信时的预算闸门；自动写信和单封重写共用。 */
export function writeBudgetIssue(c: Parameters<typeof resolveBudget>[0] & { creditsSpent: number }, balance: number, creditsToday: number): "budget" | "insufficient_balance" | "daily_credit_cap" | null {
  const budget = resolveBudget(c);
  if (spendableCredits({ ...budget, balance, creditsSpent: c.creditsSpent }) < CREDIT_PER_LEAD)
    return balance < CREDIT_PER_LEAD || budget.mode === "reserve" ? "insufficient_balance" : "budget";
  if (budget.dailyCapCredits > 0 && creditsToday + CREDIT_PER_LEAD > budget.dailyCapCredits) return "daily_credit_cap";
  return null;
}

export type CampaignSnapshot = {
  mode: BudgetMode;
  autonomy: Autonomy;
  pace: Pace;
  balance: number;
  reserveCredits: number;
  capCredits: number;
  goalQualifiedLeads: number;
  creditsSpent: number;
  qualifiedCount: number;
  /** 达到目标后只处理已有合格客户，清完才结束。 */
  pendingQualified?: number;
  dailyCapCredits: number;
  creditsSpentToday: number;
  dailyCapPerMailbox: number;
  mailboxSentToday: number;
  mailboxDailyLimit: number;
  failureStreak: number;
  hasCompany: boolean;
};

export type Decision =
  | { type: "complete"; reason: "budget" | "goal" }
  | { type: "pause"; reason: PauseReason }
  | { type: "run"; spendable: number; batch: number };

/**
 * 失败连击怎么变。
 *
 * 只在「本轮零进展 **且** 确实有失败」时加一，有进展立刻归零。
 * 两个条件缺一不可：
 *  - 只看“没进展”会误伤正常任务：线索都写完了、在等采集，本来就没进展；
 *  - 只看“有失败”会让单个域名的失败把整个任务拖停。
 * 归零不能只在“扣费成功”那一刻做：任务可能一整轮都在补邮箱、没写信，那也是进展。
 */
export function nextFailureStreak(input: { current: number; progressed: boolean; failures: number }): number {
  if (input.progressed) return 0;
  return input.failures > 0 ? input.current + 1 : input.current;
}

export function decideCampaign(s: CampaignSnapshot): Decision {
  if (!s.hasCompany) return { type: "pause", reason: "missing_company" };
  if (s.failureStreak >= FAILURE_LIMIT) return { type: "pause", reason: "failure" };
  if (s.mode === "fixed" && s.capCredits > 0 && s.creditsSpent >= s.capCredits) return { type: "complete", reason: "budget" };
  if (s.mode === "goal" && s.goalQualifiedLeads > 0 && s.qualifiedCount >= s.goalQualifiedLeads && !s.pendingQualified) return { type: "complete", reason: "goal" };

  const spendable = spendableCredits(s);
  if (spendable < CREDIT_PER_LEAD) return { type: "pause", reason: "insufficient_balance" };
  if (s.dailyCapCredits > 0 && s.creditsSpentToday + CREDIT_PER_LEAD > s.dailyCapCredits) return { type: "pause", reason: "daily_credit_cap" };

  if (s.autonomy === "send") {
    const limits = [s.dailyCapPerMailbox, s.mailboxDailyLimit].filter((n) => n > 0);
    const cap = limits.length ? Math.min(...limits) : Number.POSITIVE_INFINITY;
    if (s.mailboxSentToday >= cap) return { type: "pause", reason: "daily_mailbox_cap" };
  }

  return { type: "run", spendable, batch: s.pace === "sprint" ? 3 : 1 };
}

/** 任务结束原因。0034 之前结束的任务没记 pause_reason，要靠事件或预算推断。 */
export type EndCode = "budget" | "goal" | "stopped" | "unknown";

/**
 * 判断已结束任务的真实原因，顺序：
 * 1. pause_reason（0034 起写入：done:budget / done:goal / stopped）
 * 2. 最近一条 completed / stopped 事件（#2 起每次结束都会记）
 * 3. 固定预算且已用 ≥ 预算 → 预算用完
 * 都对不上就是 unknown，不瞎猜成“手动停止”。
 */
export function resolveEndCode(input: {
  status: string;
  pauseReason: string;
  /** 按时间倒序（新的在前）；只需要 type 和 payload */
  events?: { type: string; payload: string }[];
  mode?: BudgetMode;
  capCredits?: number;
  creditsSpent?: number;
}): EndCode | null {
  if (input.status !== "done") return null;
  const r = input.pauseReason || "";
  if (r === "stopped") return "stopped";
  if (r === "done:budget") return "budget";
  if (r === "done:goal") return "goal";
  const ev = (input.events ?? []).find((e) => e.type === "completed" || e.type === "stopped");
  if (ev?.type === "stopped") return "stopped";
  if (ev?.type === "completed") {
    let reason = "";
    try {
      reason = String((JSON.parse(ev.payload || "{}") as { reason?: unknown }).reason ?? "");
    } catch {
      /* 坏数据按推断走 */
    }
    if (reason === "budget" || reason === "goal") return reason;
  }
  if (input.mode === "fixed" && (input.capCredits ?? 0) > 0 && (input.creditsSpent ?? 0) >= (input.capCredits ?? 0)) return "budget";
  return "unknown";
}

/** 已完成/已停止的原因，用大白话告诉用户。 */
export function endText(code: EndCode | null, budgetValue?: number) {
  if (!code) return "";
  if (code === "stopped") return "你手动停止了这个任务。想接着跑，点「继续」";
  if (code === "budget") return `预算已用完${budgetValue ? `（${budgetValue} 积分）` : ""}。想继续开发，点「追加预算」`;
  if (code === "goal") return "已达到你设定的合格线索目标";
  return "任务已结束（没有记录结束原因）";
}

export const PAUSE_TEXT: Record<PauseReason, string> = {
  insufficient_balance: "余额不足或已触达保留余额",
  daily_credit_cap: "已达每日积分上限",
  daily_mailbox_cap: "已达每邮箱每日发送上限",
  failure: "连续失败，已暂停且不会自动重试",
  missing_company: "未配置公司资料",
};

export type UnitCheck = {
  country: string;
  buyerType: string;
  canRun: boolean;
  missing: string[];
  notes: string[];
};

export function marketUnitChecks(input: {
  countries: string[];
  buyerTypes: string[];
  hasCompany: boolean;
  autonomy: Autonomy;
  mailboxReady: boolean;
  spendable: number;
  apifyConfigured: boolean;
}): { checks: UnitCheck[]; warnings: string[] } {
  const countries = input.countries.slice(0, 12);
  const buyerTypes = input.buyerTypes.slice(0, 8);
  const warnings: string[] = [];
  if (!countries.length) warnings.push("至少选择 1 个目标国家");
  if (!buyerTypes.length) warnings.push("至少选择 1 个买家类型");
  if (countries.length * buyerTypes.length > 48) warnings.push("国家 × 客户类型的组合不能超过 48 个，请少选几个");

  const missing: string[] = [];
  if (!input.hasCompany) missing.push("未配置公司资料");
  if (input.autonomy === "send" && !input.mailboxReady) missing.push("未配置发信邮箱");
  if (input.spendable < CREDIT_PER_LEAD) missing.push("余额不足");
  const notes: string[] = [];
  if (!input.apifyConfigured) notes.push("未配置 APIFY_TOKEN / APIFY_API_TOKEN，无法自动拓客，只能处理已有线索");

  const checks: UnitCheck[] = [];
  for (const country of countries) {
    for (const buyerType of buyerTypes) {
      if (checks.length >= 48) break;
      checks.push({ country, buyerType, canRun: missing.length === 0, missing: [...missing], notes: [...notes] });
    }
  }
  for (const m of missing) if (!warnings.includes(m)) warnings.push(m);
  for (const n of notes) if (!warnings.includes(n)) warnings.push(n);
  return { checks, warnings };
}

export function estimatePlan(input: {
  units: number;
  mode: BudgetMode;
  balance: number;
  reserveCredits: number;
  capCredits: number;
  goalQualifiedLeads: number;
  creditsSpent: number;
  pace: Pace;
  autonomy: Autonomy;
  dailyCapCredits: number;
  dailyCapPerMailbox: number;
}) {
  const spendable = spendableCredits(input);
  let projectedCredits = spendable;
  if (input.mode === "fixed") projectedCredits = Math.min(spendable, Math.max(0, input.capCredits - input.creditsSpent));
  if (input.mode === "goal") projectedCredits = Math.min(spendable, input.goalQualifiedLeads * CREDIT_PER_LEAD);
  return {
    units: input.units,
    mode: input.mode,
    autonomy: input.autonomy,
    pace: input.pace,
    balance: input.balance,
    spendable,
    projectedCredits,
    creditsPerLead: CREDIT_PER_LEAD,
    reserveCredits: input.reserveCredits,
    capCredits: input.capCredits,
    goalQualifiedLeads: input.goalQualifiedLeads,
    dailyCapCredits: input.dailyCapCredits,
    dailyCapPerMailbox: input.dailyCapPerMailbox,
    perTick: input.pace === "sprint" ? 3 : 1,
  };
}

export function jsonStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const t = raw.trim();
  if (!t) return [];
  if (t.startsWith("[")) {
    try {
      const v = JSON.parse(t) as unknown;
      if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
    } catch {
      /* 按分隔符再试 */
    }
  }
  return t.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
}

const ALIASES: Record<string, string[]> = {
  沙特: ["沙特", "saudi", "saudi arabia", "ksa", "sa"],
  阿联酋: ["阿联酋", "uae", "united arab emirates", "ae", "dubai"],
  英国: ["英国", "uk", "gb", "united kingdom", "britain", "england"],
  德国: ["德国", "germany", "de", "deutschland"],
  美国: ["美国", "usa", "us", "united states", "america"],
  法国: ["法国", "france", "fr"],
  西班牙: ["西班牙", "spain", "es"],
  意大利: ["意大利", "italy", "it"],
  土耳其: ["土耳其", "turkey", "türkiye", "tr"],
  埃及: ["埃及", "egypt", "eg"],
  巴西: ["巴西", "brazil", "br"],
  印度: ["印度", "india", "in"],
};

function aliasSet(country: string) {
  const c = country.trim().toLowerCase();
  for (const [key, list] of Object.entries(ALIASES)) {
    if (key.toLowerCase() === c || list.includes(c)) return new Set([key.toLowerCase(), ...list]);
  }
  return new Set([c]);
}

export function countryMatches(leadCountry: string, unitCountry: string) {
  if (!leadCountry.trim() || !unitCountry.trim()) return false;
  if (sameCountry(leadCountry, unitCountry)) return true;
  const a = aliasSet(leadCountry);
  const b = aliasSet(unitCountry);
  for (const x of a) if (b.has(x)) return true;
  return leadCountry.trim().toLowerCase() === unitCountry.trim().toLowerCase();
}

export function leadMatchesUnit(
  lead: { country: string; notes?: string; tags?: string; companyName?: string },
  unit: { country: string; buyerType: string },
  allBuyerTypes: string[],
) {
  if (!countryMatches(lead.country, unit.country)) return false;
  const hay = `${lead.notes ?? ""} ${lead.tags ?? ""} ${lead.companyName ?? ""}`.toLowerCase();
  const mentioned = allBuyerTypes.filter((b) => b && hay.includes(b.toLowerCase()));
  if (!mentioned.length) return true;
  return mentioned.some((b) => b.toLowerCase() === unit.buyerType.toLowerCase());
}

/**
 * 名单导入：批量进来的一批公司，文案是导入方写的，跟本任务的买家类型没有必然关系。
 * 手动录入（manual）不算在内 —— 那是用户自己点名加进来的，不该被类目过滤挡住。
 */
const FOREIGN_SOURCE = new Set(["import"]);

/**
 * 未达标阶段那条「全租户最近 80 条新线索」的兜底池，要不要收这条**外来**线索。
 *
 * 旧行为只看国家：notes/tags 里没提到任何买家类型就一律放行（见 leadMatchesUnit 的 `!mentioned.length → true`）。
 * 而采集来的线索 notes 是空串、tags 只有渠道标签，所以它们对任何同国单元都放行——这是对的；
 * 但名单导入的化妆品、日杂进口商同样放行，于是能挤进宠物用品任务的评分池，
 * 占掉名额、抓完官网再被判「产品不是核心采购品类」。2026-11-27 慢食碗任务里，这类外来线索
 * 占掉了不合格线索的将近一半（Exa 20/7、地图 8/7、名单导入 5/5 都有它们）。
 *
 * 现在的规则：导入线索必须自己写明与本任务同类（国家对得上 + 提到本任务某个买家类型）；
 * 采集线索（source 是 run id）和手动录入（manual）不受影响，保持原来的宽松口径。
 */
export function outsiderAdmits(
  lead: { source?: string; country: string; notes?: string; tags?: string; companyName?: string },
  buyerTypes: string[],
  countries: string[],
) {
  if (!FOREIGN_SOURCE.has(String(lead.source ?? ""))) return true;
  if (countries.length && !countries.some((x) => countryMatches(lead.country, x))) return false;
  const hay = `${lead.notes ?? ""} ${lead.tags ?? ""} ${lead.companyName ?? ""}`.toLowerCase();
  return buyerTypes.some((b) => b && hay.includes(b.toLowerCase()));
}

export function domainExcluded(website: string, email: string, excluded: string[]) {
  const host = hostOf(website);
  const mailHost = (email.split("@")[1] ?? "").toLowerCase().replace(/^www\./, "");
  return excluded.some((d) => {
    const x = d.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0] ?? "";
    if (!x) return false;
    return host === x || host.endsWith(`.${x}`) || mailHost === x || mailHost.endsWith(`.${x}`);
  });
}

export function hostOf(url: string) {
  if (!url) return "";
  try {
    const withProto = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    return new URL(withProto).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** 估产出用的经验值：第 8 轮实测 55 家背调出 31 封信；冲刺约 70 封/小时。 */
export const DEFAULT_YIELD = 0.55;
export const DEFAULT_LETTERS_PER_HOUR = { sprint: 70, balanced: 25 } as const;

export type OutputHistory = { researched: number; drafted: number; hours: number };

/**
 * 启动前告诉用户这笔预算大概能换来什么：几封信、要背调多少家、跑多久。
 * 积分只按写出的信扣（每封 CREDIT_PER_LEAD），所以信数是准的；背调家数和用时是估的。
 * 用户自己跑过 20 家以上就按他的历史算，否则用经验值。
 */
export function estimateOutput(input: { projectedCredits: number; pace: Pace; dailyCapCredits: number; history?: OutputHistory | null }) {
  const letters = Math.max(0, Math.floor(input.projectedCredits / CREDIT_PER_LEAD));
  const h = input.history;
  const fromHistory = Boolean(h && h.researched >= 20 && h.drafted >= 5);
  const yieldRate = fromHistory ? Math.min(1, Math.max(0.05, h!.drafted / h!.researched)) : DEFAULT_YIELD;
  const historyRate = fromHistory && h!.hours > 0.05 ? h!.drafted / h!.hours : 0;
  const perHour = Math.max(5, Math.round(historyRate || DEFAULT_LETTERS_PER_HOUR[input.pace]));
  const companies = Math.ceil(letters / yieldRate);
  const minutes = letters ? Math.max(5, Math.round((letters / perHour) * 60)) : 0;
  const days = input.dailyCapCredits > 0 && input.projectedCredits > input.dailyCapCredits ? Math.ceil(input.projectedCredits / input.dailyCapCredits) : 1;
  return {
    letters,
    companies: [Math.round(companies * 0.8), Math.round(companies * 1.2)] as [number, number],
    yieldPct: Math.round(yieldRate * 100),
    minutes,
    days,
    basis: fromHistory ? ("history" as const) : ("default" as const),
  };
}
