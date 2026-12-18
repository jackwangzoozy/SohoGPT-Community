/**
 * 成本与频控。
 *
 * 三道闸：单次上限（SOHOGPT_APIFY_MAX_CHARGE_USD）、每用户 24 小时滚动上限（SOHOGPT_APIFY_MAX_CHARGE_USD_DAY）、
 * 每用户并发数（SOHOGPT_APIFY_MAX_CONCURRENCY）。可选第四道：把美元折算成平台积分预扣（ACTOR_CREDITS_PER_USD > 0）。
 *
 * “已占用”的口径是保守的：运行中的任务按它的预算上限算（它最多可能花这么多），
 * 结束后换成平台回报的实际花费；实际花费未知时仍按上限算。宁可少跑一次，也不超支。
 */
import { gte } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { Pricing } from "./provider";
import type { TenantRepos } from "@/lib/tenancy";

const envNum = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v >= 0 && process.env[k] !== "" && process.env[k] !== undefined ? v : d;
};

/** 采集闸门：SOHOGPT_APIFY_* 优先，ACTOR_* 兜底（老部署不用改环境变量） */
const gateNum = (names: string[], d: number) => {
  for (const n of names) {
    const raw = process.env[n];
    if (raw === undefined || raw === "") continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return d;
};

export function actorLimits() {
  return {
    perCallUsd: gateNum(["SOHOGPT_APIFY_MAX_CHARGE_USD", "ACTOR_MAX_USD_PER_CALL"], 2),
    perDayUsd: gateNum(["SOHOGPT_APIFY_MAX_CHARGE_USD_DAY", "ACTOR_MAX_USD_PER_DAY"], 10),
    /**
     * 并发**上限**（封顶值），不是实际并发。
     *
     * 0129 起，实际并发由 `capacity.ts` 的 `apifyCapacity()` 现算：
     * 可用账户数 × 每账户并发（= min(平台并发上限, 内存池 ÷ 单 run 内存)），
     * 再用这里的值封顶；留空或 0 表示不封顶，完全跟着账户池走。
     *
     * 为什么不再直接用它当并发：以前这个数是人配的固定值，和「池子里有几个账户、
     * 每个账户能跑几个」完全脱钩 —— 配 10 时把 10 个并发压到同一个账户上，
     * 平台按 16GB 内存池回 402；配 3 时即使有 6 个可用账户也只跑 3 个，浪费 3 倍容量。
     * 超出的不会报错：`executePlan` 会排队等前面的 run 结束（见 ACTOR_QUEUE_WAIT_SECS）。
     */
    maxConcurrent: Math.max(0, Math.floor(gateNum(["SOHOGPT_APIFY_MAX_CONCURRENCY", "ACTOR_MAX_CONCURRENT"], 0))),
    /** 每 1 美元折算多少积分预扣；设为 0 = 不收积分 */
    creditsPerUsd: envNum("ACTOR_CREDITS_PER_USD", 100),
    /** 启动后在工具调用里最多等几秒（平台上限 60） */
    waitSecs: Math.min(60, envNum("ACTOR_WAIT_SECS", 30)),
    timeoutSecs: Math.max(30, envNum("ACTOR_RUN_TIMEOUT_SECS", 300)),
    maxItems: Math.max(1, Math.floor(gateNum(["SOHOGPT_APIFY_MAX_ITEMS", "ACTOR_MAX_ITEMS"], 200))),
    /** 相同 actor + 相同参数，多少小时内不重复花钱 */
    reuseHours: envNum("ACTOR_REUSE_HOURS", 24),
    /** 线索多少天没被再次命中算“可能过期” */
    staleDays: envNum("ACTOR_STALE_DAYS", 90),
    /** 采集平台拒绝 maxTotalChargeUsd < 0.50 的运行。低于此值会抬到 0.50。 */
    minUsd: 0.5,
  };
}

/** 单次预算低于平台下限时抬到下限。高于单次上限的金额留给 planCall 拒绝，不在这里悄悄改小。 */
export function clampCallBudget(amount: number, limits = actorLimits()) {
  const raw = Number.isFinite(amount) && amount > 0 ? amount : limits.minUsd;
  const raised = raw + 1e-9 < limits.minUsd;
  const budgetUsd = Math.round((raised ? limits.minUsd : raw) * 100) / 100;
  const note = raised
    ? `采集平台单次至少 $${limits.minUsd.toFixed(2)}，已从 $${raw} 提高到 $${budgetUsd.toFixed(2)}。`
    : "";
  return { budgetUsd, note };
}

export type Limits = ReturnType<typeof actorLimits>;
type RunRow = typeof schema.actorRuns.$inferSelect;

export const ACTIVE = new Set(["STARTING", "READY", "RUNNING"]);

/** 一次运行占用的额度（见文件头的口径说明） */
export function committedUsd(r: Pick<RunRow, "status" | "budgetUsd" | "actualUsd">): number {
  if (r.status === "START_FAILED") return r.actualUsd ?? 0;
  if (ACTIVE.has(r.status)) return r.budgetUsd;
  return r.actualUsd ?? r.budgetUsd;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

export async function usageOf(s: TenantRepos, now = new Date()) {
  const since = new Date(now.getTime() - 24 * 3600_000);
  const recent = await s.actorRuns.list({ where: gte(schema.actorRuns.createdAt, since) });
  const used = recent.reduce((a, r) => a + committedUsd(r), 0);
  const running = recent.filter((r) => ACTIVE.has(r.status)).length;
  return { used24h: round(used), running, recent };
}

/** 估算条数：优先读常见的“数量上限”字段；读不到时返回 fallback 并标记 explicit=false */
export function guessItems(input: Record<string, unknown>, fallback: number): { n: number; explicit: boolean } {
  const num = (k: string) => (typeof input[k] === "number" ? (input[k] as number) : null);
  const arrLen = (k: string) => (Array.isArray(input[k]) ? (input[k] as unknown[]).length : typeof input[k] === "string" ? String(input[k]).split("\n").filter(Boolean).length : 0);
  const perSearch = num("maxCrawledPlacesPerSearch");
  if (perSearch != null) return { n: perSearch * Math.max(1, arrLen("searchStringsArray")), explicit: true };
  for (const k of ["maxItems", "maxResults", "resultsLimit", "maxCrawlPages", "maxRequestsPerCrawl", "maxRequests", "limit", "count"]) {
    const v = num(k);
    if (v != null && v > 0) return { n: v, explicit: true };
  }
  if (input.queries) return { n: arrLen("queries") * Math.max(1, num("maxPagesPerQuery") ?? 1), explicit: true };
  for (const k of ["usernames", "startUrls", "directUrls", "urls"]) if (arrLen(k)) return { n: arrLen(k), explicit: true };
  return { n: fallback, explicit: false };
}

/** 平台计算资源的粗略缓冲（每次运行） */
export const COMPUTE_BUFFER_USD = 0.02;

export function estimateCost(pricing: Pricing | null, catalogUnitUsd: number | null, items: number, budgetUsd: number) {
  const unit = pricing?.unitUsd ?? catalogUnitUsd;
  if (pricing?.model === "FREE" && catalogUnitUsd == null) {
    return { estimatedUsd: round(COMPUTE_BUFFER_USD * 2), basis: "actor 免费，只计平台计算资源（粗估）", known: true };
  }
  if (unit == null) return { estimatedUsd: round(budgetUsd), basis: "计费方式未知，按预算上限计", known: false };
  const est = items * unit + COMPUTE_BUFFER_USD;
  const src = pricing?.unitUsd != null ? "平台公布单价" : "目录预估单价";
  return { estimatedUsd: round(est), basis: `${items} 条 × $${unit}（${src}）+ 约 $${COMPUTE_BUFFER_USD} 计算资源`, known: true };
}

export const creditsFor = (usd: number, l: Limits) => (l.creditsPerUsd > 0 ? Math.ceil(usd * l.creditsPerUsd) : 0);
