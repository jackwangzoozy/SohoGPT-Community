/**
 * API管理中心的查询层（七个模块共用的口径都在这里）。
 *
 * 为什么要单独一层：同一数字只能有一个计算函数（AGENTS.md）。页面、接口、告警、文档
 * 都从这里取数，不允许在路由里各写一条 SQL —— 否则「总览说 42%、监控说 39%」这种自相矛盾
 * 迟早出现，而且没人知道哪个对。
 *
 * 口径约定（写进管理员指南）：
 * - **花费**只认 `api_usage_ledger`：reserve 行算「已占用」，refund 冲正为负数，consume 为实际消耗。
 * - **用量单位**按供应商自己的口径（Tavily=credit、Exa=request、Apify=run、DeepSeek=token），
 *   不同单位**不相加**。只有 `usd` 可以跨供应商相加。
 * - **成功率**按 `api_request_attempts` 的 status 统计：`success` / `ok` / `empty` 算成功
 *   （请求通了、只是没结果），其它都算失败。清单只在 `attempts.ts` 的 `SUCCESS_ATTEMPT_STATUSES`
 *   维护一份，这里不许再写字面量 —— 2026-11-30 就是因为这里自己写了个 `new Set(["ok","empty"])`，
 *   把运行期真实写入的 `success` 全算成失败，172 次成功的成功率显示成 42.1%。
 *   这个区分很重要：把「这家公司真的没邮箱」算成故障，会让人一直去查服务。
 * - **获客成本**的归属窗口按 `coalesce(last_seen_at, updated_at)` 取客户进入系统的时间，
 *   同一域名只算一个客户（去重），分母为 0 时页面显示「暂无有效数据」而不是 0 或无穷大。
 */
import { and, desc, eq, gte, lte, notInArray, sql } from "drizzle-orm";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";
import {
  SUCCESS_ATTEMPT_STATUSES,
  isEmptyAttempt,
  isOkAttempt,
  isSuccessfulAttempt,
} from "./attempts";
import { PROVIDER_FIELDS, PROVIDERS, providerLabel } from "./providers";
import { listAccounts, providerAccountHealth } from "./accounts";
import { providerState } from "./scheduler";
import { monthStart, todayStart } from "./quota";
import { listPolicies } from "./policies";
import { ALERT_LEVEL_TEXT, listAlerts, openAlertCount, severeAlertCount } from "./alerts";

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;

/* ---------------- 1. 总览 ---------------- */

export type OverviewCard = {
  providerId: string;
  label: string;
  status: string;
  text: string;
  level?: number;
  accounts: number;
  active: number;
  /** 今日用量（供应商自己的单位） */
  todayUnits: number;
  unit: string;
  /** 今日费用（美元） */
  todayUsd: number;
  successRate: number | null;
  avgMs: number | null;
};

export async function overview() {
  const now = new Date();
  const since = todayStart(now);
  const [usage, cards, alertsOpen, alertsSevere, rates] = await Promise.all([
    usageByProvider(since),
    Promise.all(PROVIDERS.map((p) => providerState(p.id))),
    openAlertCount(),
    severeAlertCount(),
    attemptStats(since),
  ]);
  const byProvider = new Map(usage.map((u) => [u.providerId, u]));
  const stats = new Map(rates.byProvider.map((r) => [r.providerId, r]));

  const providers: OverviewCard[] = cards.map((c) => {
    const u = byProvider.get(c.providerId);
    const s = stats.get(c.providerId);
    return {
      providerId: c.providerId,
      label: c.label,
      status: c.status,
      text: c.text,
      level: c.level,
      accounts: c.accounts,
      active: c.active,
      todayUnits: u?.units ?? 0,
      unit: u?.unit ?? "",
      todayUsd: r2(u?.usd ?? 0),
      successRate: s ? s.successRate : null,
      avgMs: s ? s.avgMs : null,
    };
  });

  return {
    providers,
    totals: {
      todayUsd: r2(usage.reduce((a, b) => a + b.usd, 0)),
      todayCalls: rates.total,
      successRate: rates.successRate,
      avgMs: rates.avgMs,
      alertsOpen,
      alertsSevere,
      configuredProviders: providers.filter((p) => p.active > 0).length,
      totalProviders: providers.filter((p) => p.providerId !== "self_crawl").length,
    },
    generatedAt: now.toISOString(),
  };
}

/** 按供应商汇总某段时间的账本（units 按各自单位分开返回，不相加） */
export async function usageByProvider(since: Date, until?: Date) {
  const where = [gte(schema.apiUsageLedger.createdAt, since)];
  if (until) where.push(sql`${schema.apiUsageLedger.createdAt} < ${until.toISOString()}`);
  const rows = await asSystem((tx) =>
    tx
      .select({
        providerId: schema.apiUsageLedger.providerId,
        unit: schema.apiUsageLedger.unit,
        units: sql<number>`coalesce(sum(${schema.apiUsageLedger.amount}), 0)`,
        usd: sql<number>`coalesce(sum(${schema.apiUsageLedger.usd}), 0)`,
        calls: sql<number>`count(*)::int`,
      })
      .from(schema.apiUsageLedger)
      .where(and(...where))
      .groupBy(schema.apiUsageLedger.providerId, schema.apiUsageLedger.unit),
  );
  // 同一供应商可能有多种单位（例如 Apify 记 run、搜索层记 request），按 provider 合并但单位取主单位
  const out = new Map<string, { providerId: string; unit: string; units: number; usd: number; calls: number }>();
  for (const row of rows) {
    const cur = out.get(row.providerId) ?? { providerId: row.providerId, unit: row.unit, units: 0, usd: 0, calls: 0 };
    cur.units += num(row.units);
    cur.usd += num(row.usd);
    cur.calls += num(row.calls);
    out.set(row.providerId, cur);
  }
  return [...out.values()].map((v) => ({ ...v, units: r2(v.units), usd: v.usd, unit: v.unit || "request" }));
}

/* ---------------- 2. 供应商与账户 ---------------- */

export async function providerAccountsView() {
  const [accounts, cards] = await Promise.all([listAccounts(), Promise.all(PROVIDERS.map((p) => providerState(p.id)))]);
  const [holds, blocks] = await asSystem(async (tx) => Promise.all([
    tx.select({ id: schema.apiAccountLeases.id, accountId: schema.apiAccountLeases.accountId, operation: schema.apiAccountLeases.operation, amount: schema.apiUsageLedger.amount, unit: schema.apiUsageLedger.unit, usd: schema.apiUsageLedger.usd }).from(schema.apiAccountLeases).innerJoin(schema.apiUsageLedger, eq(schema.apiUsageLedger.id, schema.apiAccountLeases.id)).where(eq(schema.apiAccountLeases.state, "unknown")),
    tx.select().from(schema.apiAccountBlocks),
  ]));
  const health = new Map<string, { total: number; active: number; unverified: number; bad: number }>();
  for (const p of PROVIDERS) {
    const h = await providerAccountHealth(p.id);
    health.set(p.id, { total: h.total, active: h.active, unverified: h.unverified, bad: h.total - h.active - h.unverified });
  }
  return PROVIDERS.map((def) => {
    const card = cards.find((c) => c.providerId === def.id);
    return {
      providerId: def.id,
      label: def.label,
      needsKey: def.needsKey,
      unit: def.unit,
      unitPriceUsd: def.unitPriceUsd,
      priceVerified: def.priceVerified,
      capabilities: def.capabilities,
      note: def.note,
      fields: PROVIDER_FIELDS[def.id] ?? [],
      status: card?.status ?? "unconfigured",
      statusText: card?.text ?? "",
      health: health.get(def.id) ?? { total: 0, active: 0, unverified: 0, bad: 0 },
      // 只给脱敏提示（末四位），密文和原文都不出库
      accounts: accounts
        .filter((a) => a.providerId === def.id)
        .map((a) => ({
          id: a.id,
          name: a.name,
          ownerScope: a.ownerScope,
          tenantId: a.tenantId,
          externalAccountId: a.externalAccountId,
          quotaGroup: a.quotaGroup,
          unitCostUsd: a.unitCostUsd,
          allowedOperations: a.allowedOperations,
          unknownRequests: holds.filter((h) => h.accountId === a.id),
          blockedOperations: blocks.filter((b) => b.accountId === a.id && (!b.until || b.until > new Date())).map((b) => b.operation),
          keyHint: a.keyHint,
          hasKey: a.hasKey,
          priority: a.priority,
          status: a.status,
          health: a.health,
          plan: a.plan,
          monthlyBudgetUsd: a.monthlyBudgetUsd,
          dailyBudgetUsd: a.dailyBudgetUsd,
          quotaTotal: a.quotaTotal,
          quotaUsed: a.quotaUsed,
          quotaUnit: a.quotaUnit,
          quotaSource: a.quotaSource,
          maxConcurrency: a.maxConcurrency,
          memoryMb: a.memoryMb,
          lastSuccessAt: a.lastSuccessAt,
          lastFailureAt: a.lastFailureAt,
          lastError: a.lastError,
          cooldownUntil: a.cooldownUntil,
          notes: a.notes,
        })),
    };
  });
}

/* ---------------- 3. 智能调度 ---------------- */

export async function schedulingView() {
  const policies = await listPolicies();
  const cards = await Promise.all(PROVIDERS.map((p) => providerState(p.id)));
  return {
    policies: policies.map((p) => ({
      id: p.id,
      scope: p.scope,
      scopeKey: p.scopeKey,
      primaryProvider: p.primaryProvider,
      fallbackProvider: p.fallbackProvider,
      policy: p.policy,
      note: p.note,
      updatedAt: p.updatedAt,
    })),
    providers: cards,
    // 业务步骤的实际主/备由环境变量决定，这里如实展示（后台暂不覆盖，避免两套配置打架）
    steps: [
      { key: "找公司", env: "SOHOGPT_COMPANY_SEARCH_PROVIDER", text: "Exa 公司库（category:company）" },
      { key: "补邮箱", env: "SOHOGPT_EMAIL_PROVIDER", text: "Tavily" },
      { key: "通用搜索", env: "SOHOGPT_WEB_SEARCH_PROVIDER", text: "Tavily 主 → Exa 兜底" },
      { key: "找人", env: "SOHOGPT_CONTACT_PROVIDER", text: "Apify LinkedIn 员工搜索 + Google 补 /in/" },
    ],
  };
}

/* ---------------- 4. 额度与预算 ---------------- */

export async function quotaView() {
  const now = new Date();
  const dayStart = todayStart(now);
  const monStart = monthStart(now);
  const [today, month, accounts] = await Promise.all([
    usageByProvider(dayStart),
    usageByProvider(monStart),
    listAccounts(),
  ]);
  // 账户级花费（今天/本月）：月预算与日预算的判断口径
  const accountSpend = await asSystem((tx) =>
    tx
      .select({
        accountId: schema.apiUsageLedger.accountId,
        dayUsd: sql<number>`coalesce(sum(case when ${schema.apiUsageLedger.createdAt} >= ${dayStart.toISOString()} then ${schema.apiUsageLedger.usd} else 0 end), 0)`,
        monthUsd: sql<number>`coalesce(sum(${schema.apiUsageLedger.usd}), 0)`,
      })
      .from(schema.apiUsageLedger)
      .where(and(sql`${schema.apiUsageLedger.accountId} <> ''`, gte(schema.apiUsageLedger.createdAt, monStart)))
      .groupBy(schema.apiUsageLedger.accountId),
  );
  const spendOf = new Map(accountSpend.map((r) => [r.accountId, { dayUsd: num(r.dayUsd), monthUsd: num(r.monthUsd) }]));
  return {
    today,
    month,
    accounts: accounts.map((a) => {
      const s = spendOf.get(a.id);
      return {
        id: a.id,
        providerId: a.providerId,
        name: a.name,
        status: a.status,
        quotaTotal: a.quotaTotal,
        quotaUsed: a.quotaUsed,
        quotaUnit: a.quotaUnit,
        quotaSource: a.quotaSource,
        quotaResetAt: a.quotaResetAt,
        dailyBudgetUsd: a.dailyBudgetUsd,
        monthlyBudgetUsd: a.monthlyBudgetUsd,
        dayUsd: r2(s?.dayUsd ?? 0),
        monthUsd: r2(s?.monthUsd ?? 0),
      };
    }),
  };
}

/* ---------------- 5. 运行监控 ---------------- */

export type AttemptStats = {
  total: number;
  ok: number;
  empty: number;
  failed: number;
  successRate: number | null;
  avgMs: number | null;
  p95Ms: number | null;
  byProvider: { providerId: string; total: number; failed: number; successRate: number | null; avgMs: number | null }[];
  byStatus: { status: string; n: number }[];
};

/** 成功率/响应时间：ok/success/empty 都算成功（请求通了，只是没结果），口径见 `attempts.ts` 的 `SUCCESS_ATTEMPT_STATUSES` */
export async function attemptStats(since: Date): Promise<AttemptStats> {
  const rows = await asSystem((tx) =>
    tx
      .select({
        providerId: schema.apiRequestAttempts.providerId,
        status: schema.apiRequestAttempts.status,
        n: sql<number>`count(*)::int`,
        avgMs: sql<number>`coalesce(avg(${schema.apiRequestAttempts.ms}), 0)`,
      })
      .from(schema.apiRequestAttempts)
      .where(gte(schema.apiRequestAttempts.createdAt, since))
      .groupBy(schema.apiRequestAttempts.providerId, schema.apiRequestAttempts.status),
  );
  const total = rows.reduce((a, r) => a + num(r.n), 0);
  const ok = rows.filter((r) => isOkAttempt(r.status)).reduce((a, r) => a + num(r.n), 0);
  const empty = rows.filter((r) => isEmptyAttempt(r.status)).reduce((a, r) => a + num(r.n), 0);
  const failed = total - ok - empty;
  const weighted = rows.reduce((a, r) => a + num(r.avgMs) * num(r.n), 0);
  const byProvider = [...new Set(rows.map((r) => r.providerId))].map((pid) => {
    const mine = rows.filter((r) => r.providerId === pid);
    const t = mine.reduce((a, r) => a + num(r.n), 0);
    const g = mine.filter((r) => isSuccessfulAttempt(r.status)).reduce((a, r) => a + num(r.n), 0);
    const ms = mine.reduce((a, r) => a + num(r.avgMs) * num(r.n), 0);
    return { providerId: pid, total: t, failed: t - g, successRate: t ? Math.round((g / t) * 1000) / 10 : null, avgMs: t ? Math.round(ms / t) : null };
  });
  const p95 = await asSystem((tx) =>
    tx
      .select({ v: sql<number>`coalesce(percentile_disc(0.95) within group (order by ${schema.apiRequestAttempts.ms}), 0)` })
      .from(schema.apiRequestAttempts)
      .where(and(gte(schema.apiRequestAttempts.createdAt, since), sql`${schema.apiRequestAttempts.ms} > 0`)),
  );
  return {
    total,
    ok,
    empty,
    failed,
    successRate: total ? Math.round(((ok + empty) / total) * 1000) / 10 : null,
    avgMs: total ? Math.round(weighted / total) : null,
    p95Ms: num(p95[0]?.v) || null,
    byProvider,
    byStatus: rows
      .reduce<{ status: string; n: number }[]>((acc, r) => {
        const hit = acc.find((x) => x.status === r.status);
        if (hit) hit.n += num(r.n);
        else acc.push({ status: r.status, n: num(r.n) });
        return acc;
      }, [])
      .sort((a, b) => b.n - a.n),
  };
}

/** 每小时趋势（默认最近 24 小时） */
export async function monitorView(hours = 24) {
  const since = new Date(Date.now() - Math.min(168, Math.max(1, hours)) * 3600_000);
  const [stats, buckets, recentFailures, concurrency] = await Promise.all([
    attemptStats(since),
    asSystem((tx) =>
      tx
        .select({
          hour: sql<string>`to_char(date_trunc('hour', ${schema.apiRequestAttempts.createdAt}), 'YYYY-MM-DD HH24:00')`,
          n: sql<number>`count(*)::int`,
          failed: sql<number>`count(*) filter (where ${notInArray(schema.apiRequestAttempts.status, [...SUCCESS_ATTEMPT_STATUSES])})::int`,
          avgMs: sql<number>`coalesce(avg(${schema.apiRequestAttempts.ms}), 0)`,
        })
        .from(schema.apiRequestAttempts)
        .where(gte(schema.apiRequestAttempts.createdAt, since))
        .groupBy(sql`date_trunc('hour', ${schema.apiRequestAttempts.createdAt})`)
        .orderBy(sql`date_trunc('hour', ${schema.apiRequestAttempts.createdAt})`),
    ),
    asSystem((tx) =>
      tx
        .select()
        .from(schema.apiRequestAttempts)
        .where(and(gte(schema.apiRequestAttempts.createdAt, since), notInArray(schema.apiRequestAttempts.status, [...SUCCESS_ATTEMPT_STATUSES])))
        .orderBy(desc(schema.apiRequestAttempts.createdAt))
        .limit(20),
    ),
    /**
     * 最近一分钟的**全部**请求（成功 + 无结果 + 失败），用来粗看当前 QPS。
     * 这里故意不按状态筛：页面写的是「最近一分钟请求」，只数成功会让「服务挂了所以没请求」
     * 看起来和「服务很闲」一样。成功率在 successRate 里单独看。
     */
    asSystem((tx) =>
      tx
        .select({ providerId: schema.apiRequestAttempts.providerId, n: sql<number>`count(*)::int` })
        .from(schema.apiRequestAttempts)
        .where(gte(schema.apiRequestAttempts.createdAt, new Date(Date.now() - 60_000)))
        .groupBy(schema.apiRequestAttempts.providerId),
    ),
  ]);
  return {
    hours,
    since: since.toISOString(),
    success: {
      total: stats.total,
      ok: stats.ok,
      empty: stats.empty,
      failed: stats.failed,
      successRate: stats.successRate,
      avgMs: stats.avgMs,
      p95Ms: stats.p95Ms,
    },
    byProvider: stats.byProvider,
    byStatus: stats.byStatus,
    timeline: buckets.map((b) => ({ hour: b.hour, calls: num(b.n), failed: num(b.failed), avgMs: Math.round(num(b.avgMs)) })),
    /** 最近一分钟的请求数，粗略当作「当前 QPS×60」 */
    perMinute: concurrency.map((c) => ({ providerId: c.providerId, calls: num(c.n) })),
    recentFailures: recentFailures.map((r) => ({
      id: r.id,
      providerId: r.providerId,
      accountId: r.accountId,
      stepId: r.stepId,
      campaignId: r.campaignId,
      status: r.status,
      errorKind: r.errorKind,
      httpStatus: r.httpStatus,
      ms: r.ms,
      createdAt: r.createdAt,
    })),
  };
}

/* ---------------- 6. 获客成本 ---------------- */

export type CostWindow = { days?: number; from?: string; to?: string; campaignId?: string; country?: string };

function windowOf(w: CostWindow) {
  const to = w.to ? new Date(w.to) : new Date();
  const from = w.from ? new Date(w.from) : new Date(to.getTime() - Math.min(365, Math.max(1, w.days ?? 30)) * 86_400_000);
  return { from, to };
}

/** 客户「进入系统」的时间口径：优先 last_seen_at（采集命中），没有再用 updated_at */
const CUSTOMER_AT = sql<string>`coalesce(${schema.customers.lastSeenAt}, ${schema.customers.updatedAt})`;

/**
 * 获客成本：CPQC / CPCE / CPDM。
 *
 * 分母口径（都按域名去重，避免同一家公司从两个渠道进来算两次）：
 *   CPQC 合格不重复 B2B 客户   qualified = true 且公司域名唯一
 *   CPCE 可联系邮箱            邮箱非空、没有投递问题（email_issue 为空），按邮箱去重
 *   CPDM 有效决策人            有姓名 + 有可联系邮箱，按「域名+姓名」去重
 * 分子：窗口内账本里的美元花费（含 Apify 的 run 费用）。没有花费或没有分母时返回 null，
 * 页面显示「暂无有效数据」——不显示 0，也不显示 ∞。
 */
export async function costView(w: CostWindow = {}) {
  const { from, to } = windowOf(w);
  const rows = await asSystem((tx) =>
    tx
      .select({
        id: schema.customers.id,
        website: schema.customers.website,
        email: schema.customers.email,
        emailIssue: schema.customers.emailIssue,
        contactName: schema.customers.contactName,
        qualified: schema.customers.qualified,
        country: schema.customers.country,
      })
      .from(schema.customers)
      .where(
        and(
          // 同样是闭区间：刚入库的客户要能立刻算进分母（否则 CPQC 会「少一家」）
          gte(CUSTOMER_AT, from),
          lte(CUSTOMER_AT, to),
          w.country ? eq(schema.customers.country, w.country) : undefined,
        ),
      ),
  );

  const domainOf = (url: string, email: string) => {
    const host = (() => {
      const raw = String(url || "").trim();
      if (!raw) return "";
      try {
        return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./i, "").toLowerCase();
      } catch {
        return "";
      }
    })();
    if (host) return host;
    const mail = String(email || "").toLowerCase().split("@")[1] ?? "";
    return mail;
  };

  const domains = new Set<string>();
  const mails = new Set<string>();
  const people = new Set<string>();
  for (const c of rows) {
    const domain = domainOf(c.website, c.email);
    if (c.qualified === true) domains.add(domain || c.id);
    const mail = String(c.email || "").trim().toLowerCase();
    const deliverable = mail && !String(c.emailIssue || "").trim();
    if (deliverable) mails.add(mail);
    if (deliverable && String(c.contactName || "").trim()) people.add(`${domain || c.id}|${String(c.contactName).trim().toLowerCase()}`);
  }

  const windowDays = Math.max(1, Math.round((to.getTime() - from.getTime()) / 86_400_000));
  /**
   * 上界用 `<=`（闭区间）而不是 `<`：`to` 就是「此刻」，而账本行也可能是此刻刚写进去的。
   * 用 `<` 时，同一毫秒内写入的花费会被排除 —— 表现是「刚花完钱，成本报表还是 0」，
   * 测试里也随机失败过（2026-11-22 排查）。
   */
  const spendWhere = [gte(schema.apiUsageLedger.createdAt, from), lte(schema.apiUsageLedger.createdAt, to)];
  if (w.campaignId) spendWhere.push(eq(schema.apiUsageLedger.campaignId, w.campaignId));
  const [spend] = await asSystem((tx) =>
    tx
      .select({ usd: sql<number>`coalesce(sum(${schema.apiUsageLedger.usd}), 0)` })
      .from(schema.apiUsageLedger)
      .where(and(...spendWhere)),
  );
  const usd = num(spend?.usd);

  const per = (n: number) => (usd > 0 && n > 0 ? r4(usd / n) : null);
  return {
    window: { from: from.toISOString(), to: to.toISOString(), days: windowDays, campaignId: w.campaignId ?? "", country: w.country ?? "" },
    spendUsd: r2(usd),
    metrics: {
      cpqc: { label: "合格不重复 B2B 客户", count: domains.size, costPer: per(domains.size) },
      cpce: { label: "可联系邮箱", count: mails.size, costPer: per(mails.size) },
      cpdm: { label: "有效决策人", count: people.size, costPer: per(people.size) },
    },
    /** 分母为 0 / 分子为 0 时的中文说明，页面直接显示，不显示 NaN */
    note: !usd ? "这个时间窗口没有外部 API 花费，暂时算不出获客成本" : domains.size + mails.size + people.size === 0 ? "这个时间窗口没有产出合格的客户/邮箱/决策人，暂无有效数据" : "",
    totalCustomers: rows.length,
  };
}

/* ---------------- 7. 告警与调用日志 ---------------- */

export async function alertsView(status: "open" | "resolved" | "all" = "open", limit = 100) {
  const [rows, open, severe] = await Promise.all([listAlerts({ status, limit }), openAlertCount(), severeAlertCount()]);
  return {
    alerts: rows.map((a) => ({
      id: a.id,
      dedupeKey: a.dedupeKey,
      level: a.level,
      levelText: ALERT_LEVEL_TEXT[a.level] ?? String(a.level),
      code: a.code,
      title: a.title,
      detail: a.detail,
      providerId: a.providerId,
      providerLabel: a.providerId ? providerLabel(a.providerId) : "",
      accountId: a.accountId,
      campaignId: a.campaignId,
      status: a.status,
      occurrences: a.occurrences,
      firstSeenAt: a.firstSeenAt,
      lastSeenAt: a.lastSeenAt,
      resolvedAt: a.resolvedAt,
    })),
    open,
    severe,
  };
}

export async function logsView(opts: { providerId?: string; status?: string; limit?: number; campaignId?: string } = {}) {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 80));
  const where = [
    opts.providerId ? eq(schema.apiRequestAttempts.providerId, opts.providerId) : undefined,
    opts.status === "failed" ? notInArray(schema.apiRequestAttempts.status, [...SUCCESS_ATTEMPT_STATUSES]) : opts.status ? eq(schema.apiRequestAttempts.status, opts.status) : undefined,
    opts.campaignId ? eq(schema.apiRequestAttempts.campaignId, opts.campaignId) : undefined,
  ].filter(Boolean);
  const rows = await asSystem((tx) =>
    tx
      .select()
      .from(schema.apiRequestAttempts)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(schema.apiRequestAttempts.createdAt))
      .limit(limit),
  );
  return {
    logs: rows.map((r) => ({
      id: r.id,
      providerId: r.providerId,
      providerLabel: providerLabel(r.providerId),
      accountId: r.accountId,
      tenantId: r.tenantId,
      campaignId: r.campaignId,
      stepId: r.stepId,
      status: r.status,
      errorKind: r.errorKind,
      httpStatus: r.httpStatus,
      units: r.units,
      costUsd: r.costUsd,
      resultCount: r.resultCount,
      ms: r.ms,
      createdAt: r.createdAt,
    })),
    limit,
  };
}

/** 顶部角标：严重及以上未处理告警数（导航栏用） */
export const navBadge = async () => ({ severe: await severeAlertCount(), open: await openAlertCount() });

/**
 * 「配了但从来没成功过」的账户（总览红点用）。
 * 一个 active 账户如果连一次成功都没有，多半是密钥权限或订阅档不对——不该被当成正常在用。
 */
export async function neverSucceededAccounts() {
  const rows = await asSystem((tx) =>
    tx
      .select({
        id: schema.apiProviderAccounts.id,
        providerId: schema.apiProviderAccounts.providerId,
        name: schema.apiProviderAccounts.name,
        lastError: schema.apiProviderAccounts.lastError,
        createdAt: schema.apiProviderAccounts.createdAt,
      })
      .from(schema.apiProviderAccounts)
      .where(and(eq(schema.apiProviderAccounts.status, "active"), sql`${schema.apiProviderAccounts.lastSuccessAt} is null`)),
  );
  return rows;
}
