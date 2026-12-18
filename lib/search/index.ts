/**
 * 搜索层统一入口。业务代码只调这几个（外加补邮箱），不直接碰供应商。
 *
 *   找公司        Exa  category:company   （只此一条，1129 起不再有 Discover 兜底）
 *   找人名/决策者  由托管第 7–9 步负责（Apify LinkedIn 员工搜索 + Google 补 /in/），不在本层
 *   补邮箱        Tavily 定向搜索（1129 弃用 Hunter 后只剩这一家）
 *   通用搜索      Tavily Search           → 兜底 Exa Search
 *
 * 三条规则：
 *   1. **同供应商先换账户**：Exa-A 额度用完 → Exa-B → Exa-C，全都不行才走原来的跨平台兜底。
 *      账户来自 API管理中心（数据库），没有配置账户时回落到环境变量，升级当天不会停摆。
 *   2. 主服务「确实没有结果」（空数组）或「出故障」（超时/429/5xx/鉴权失败）都要兜底，
 *      但故障要记进 attempts.error，不能当成「这家公司不存在」。
 *      **参数错误（invalid_input）不兜底**：同样的参数换一家只会多花一份钱（审计结论 #4）。
 *   3. 每条结果都带 provider / sourceUrl / confidence，页面能显示来源，发信闸门也能据此决定是否自动发。
 */
import { webSearchProvider } from "@/lib/env";
import { sameCountry } from "@/lib/markets";
import { log } from "@/lib/logger";
import { PROVIDER_LABEL, describeError, ProviderError } from "./http";
import { exaCompanies, exaWeb } from "./exa";
import { tavilyCompanies, tavilyCompanyCandidate, tavilyFindEmails, tavilySearch, type CompanyProfile } from "./tavily";
import { type AccountCandidate } from "@/lib/api-center/scheduler";
import { providerOf } from "@/lib/api-center/providers";
import { runAccountRequest, poolErrorKind } from "@/lib/api-center/request-pool";
import { withProviderSlot } from "@/lib/api-center/gate";
import { recordAttempt, statusForKind } from "@/lib/api-center/attempts";
import { providerReadySync } from "@/lib/api-center/runtime";
import type { Attempt, CompanyResult, EmailResult, ProviderStatus, SearchOutcome, SearchProvider, WebResult } from "./types";

/**
 * 「这个供应商现在能用吗」。
 * 有 API管理中心刷新的快照就用快照（含数据库账户），没有快照看环境变量。
 */
export const providerConfigured = (p: SearchProvider) => providerReadySync(p);

export const companySearchAvailable = () => providerConfigured("exa");

/**
 * 业务上下文：把「哪一步、哪个任务、哪个租户」带给账本和调用记录。
 * 不传也能跑（聊天里直接搜就没任务），只是统计维度会少一层。
 */
export type SearchContext = {
  tenantId?: string;
  campaignId?: string;
  stepId?: string;
  idempotencyKey?: string;
  /** @deprecated 兼容旧调用参数；0110 起由账号池统一预占/结算，不再用此字段跳过账本。 */
  skipLedgerFor?: SearchProvider[];
};

function pick(raw: string, allowed: SearchProvider[], fallback: SearchProvider): SearchProvider {
  const v = raw.trim().toLowerCase() as SearchProvider;
  return allowed.includes(v) ? v : fallback;
}

/** 兜底用的第二家：配置里指定了就用它，否则用默认的另一家 */
function second(raw: string, allowed: SearchProvider[], primary: SearchProvider): SearchProvider {
  const v = raw.trim().toLowerCase() as SearchProvider;
  if (allowed.includes(v) && v !== primary) return v;
  return allowed.find((p) => p !== primary) ?? primary;
}

/** 一次调用花多少：单位与单价来自供应商注册表，不要在调用点写死 */
function priceOf(p: SearchProvider) {
  const def = providerOf(p);
  return { units: 1, usd: def?.unitPriceUsd ?? 0, unit: def?.unit ?? "request" };
}

function noteAttempt(ctx: SearchContext, provider: SearchProvider, status: ReturnType<typeof statusForKind>, input: {
  kind?: string;
  httpStatus?: number;
  units?: number;
  usd?: number;
  count?: number;
  ms?: number;
  accountId?: string;
}) {
  void recordAttempt({
    providerId: provider,
    accountId: input.accountId ?? "",
    tenantId: ctx.tenantId,
    campaignId: ctx.campaignId,
    stepId: ctx.stepId,
    status,
    errorKind: input.kind,
    httpStatus: input.httpStatus,
    units: input.units ?? 0,
    costUsd: input.usd ?? 0,
    resultCount: input.count ?? 0,
    ms: input.ms ?? 0,
    idempotencyKey: ctx.idempotencyKey ? `${ctx.idempotencyKey}|${provider}` : "",
  }).catch((e: unknown) => {
    /**
     * 调用记录是监控旁路：写失败不能改变业务结果（所以是 catch 而不是抛）。
     * 但**不能静默吞**——吞掉之后后台看着像“记录成功”，实际这一条根本没落库。
     * 这里留一条 warn，把供应商和第一行错误写进日志，便于事后对账时发现缺口。
     */
    log.warn("[search] 调用记录写入失败（本次结果不受影响，但这条记录没落库）", {
      provider,
      err: String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160),
    });
  });
}

/**
 * 主服务 + 兜底的统一执行器（含同供应商多账户切换）。
 * 返回的 outcome.error 只在「两家都异常」时非空；两家都正常但都没结果时 error 为空（那是真的没有）。
 */
async function withFallback<T>(
  label: string,
  primary: SearchProvider,
  fallback: SearchProvider,
  call: (p: SearchProvider, cand: AccountCandidate) => Promise<T[]>,
  ctx: SearchContext = {},
  skip: SearchProvider[] = [],
): Promise<SearchOutcome<T>> {
  const attempts: Attempt[] = [];
  /** 参数错误：整个调用立即停，不换账户、不兜底 */
  let invalid = "";

  const runProvider = async (p: SearchProvider): Promise<T[]> => {
    if (skip.includes(p)) return [];
    const price = priceOf(p);
    const units = p === "tavily" && label === "补邮箱" ? 4 : 1;
    let attempted = false;
    try {
      return await runAccountRequest(p, { operation: ctx.stepId || label, units, unit: price.unit,
        usd: price.usd * units, paid: units > 0, tenantId: ctx.tenantId, campaignId: ctx.campaignId },
        (cand) => withProviderSlot(p, () => call(p, cand)), {
          usage: (items, usage, cand) => ({
            amount: usage.reported ?? (usage.successfulCalls || 1),
            unit: usage.unit || price.unit,
            usd: (cand.unitCostUsd ?? price.usd) * (usage.reported ?? (usage.successfulCalls || 1)),
          }),
          onAttempt: async (cand, items, error, ms) => {
            attempted = true;
            const kind = error ? poolErrorKind(error) : "";
            const err = error as ProviderError | null;
            attempts.push({ provider: p, status: error ? "error" : items?.length ? "ok" : "empty", count: items?.length || 0, ms,
              ...(error ? { error: describeError(error), kind } : {}), account: cand.source === "account" ? cand.accountName : "" });
            noteAttempt(ctx, p, statusForKind(kind, items?.length || 0), { kind, httpStatus: err?.status, ms, count: items?.length || 0, accountId: cand.accountId });
            if (kind === "invalid_input") invalid = `请求参数被 ${PROVIDER_LABEL[p]} 拒绝，请检查输入`;
          },
        });
    } catch (error) {
      if (!attempted) {
        const kind = poolErrorKind(error);
        attempts.push(kind === "not_configured" ? { provider: p, status: "not_configured", count: 0 } : { provider: p, status: "error", count: 0, kind, error: describeError(error) });
      }
      return [];
    }
  };

  const first = await runProvider(primary);
  if (first.length) return { items: first, provider: primary, fallback: false, attempts };
  if (invalid) return { items: [], provider: "", fallback: false, attempts, error: invalid };

  let secondItems: T[] = [];
  if (fallback !== primary) {
    secondItems = await runProvider(fallback);
    if (secondItems.length) return { items: secondItems, provider: fallback, fallback: true, attempts };
  }

  const failed = attempts.filter((a) => a.status === "error").map((a) => a.provider);
  // 额度不足要单独说：它和「服务临时故障」是两种处置（充值/等下个周期 vs 稍后重试），
  // 混成一句「请稍后重试」会让人一直重试到天亮。
  const outOfQuota = attempts.filter((a) => a.kind === "quota").map((a) => a.provider);
  const noneConfigured = attempts.every((a) => a.status === "not_configured");
  // attempts 的 provider 类型含 ""（空串表示「没走到这一家」），这里只取真的失败过的名字
  const name = (list: (SearchProvider | "")[]) => list.filter(Boolean).map((p) => PROVIDER_LABEL[p as SearchProvider] ?? p).join(" / ");
  return {
    items: [],
    provider: "",
    fallback: attempts.length > 1,
    attempts,
    error: outOfQuota.length
      ? `${name(outOfQuota)} 额度不足：同供应商的其他账户也不可用，这个周期内不会再有了，重试无效，请充值、等下个周期，或在 API管理中心添加新的独立账户`
      : failed.length
        ? `搜索服务异常（${failed.join(" / ")}），请稍后重试`
        : noneConfigured
          ? "搜索服务未配置密钥"
          : "",
  };
}

/**
 * 一次搜索里「主路 / 兜底」各自发生了什么。
 *
 * 为什么需要它：SearchOutcome 里其实已经有全部信息（attempts / fallback / error），但托管那边只拿
 * `items` 就往下走了，于是「主路挂了、兜底救回来的」和「主路一次就成了」在界面上长得一模一样。
 * 用户看到的是「补邮箱没进展」，排查的人看到的是「只有一条 hunter 失败日志」，谁都不知道兜底有没有上场。
 * 这里把 attempts 归一成一句话能说清的结构，让上层能落三种不同的事件。
 */
export type FallbackSummary = {
  /** 真正给出结果的 provider；空 = 两家都没给结果 */
  deliveredBy: SearchProvider | "";
  /** 主路（第一个被尝试的 provider）是谁、什么状态 */
  primaryProvider: SearchProvider | "";
  primaryStatus: ProviderStatus;
  /** 主路抛错了（额度/限流/超时/5xx/鉴权），区别于「主路正常但没有结果」 */
  primaryFailed: boolean;
  /** 主路失败的性质，例如 quota / rate_limit / upstream */
  primaryKind: string;
  /** 兜底这一棒是否真的上场了（配了两家，且第二家被调用过） */
  fallbackUsed: boolean;
  fallbackProvider: SearchProvider | "";
  fallbackStatus: ProviderStatus;
  /** 兜底拿到了结果 */
  fallbackOk: boolean;
  fallbackKind: string;
  /** 额度耗尽的 provider（主路或兜底都算） */
  quotaProviders: SearchProvider[];
  /** 两家都异常时给用户看的中文；单纯「确实没有」时为空 */
  error: string;
};

/** 把 SearchOutcome.attempts 压成「谁失败、谁兜住、兜底有没有上场」 */
export function summarizeFallback(outcome: SearchOutcome<unknown>): FallbackSummary {
  const first = outcome.attempts[0];
  const rest = outcome.attempts.slice(1);
  const second = rest[0];
  const num = (p: SearchProvider | ""): SearchProvider | "" => p;
  return {
    deliveredBy: num(outcome.provider),
    primaryProvider: num(first?.provider ?? ""),
    primaryStatus: first?.status ?? "not_configured",
    primaryFailed: first?.status === "error",
    primaryKind: first?.kind ?? "",
    fallbackUsed: rest.length > 0,
    fallbackProvider: num(second?.provider ?? ""),
    fallbackStatus: second?.status ?? "not_configured",
    fallbackOk: rest.some((a) => a.status === "ok"),
    fallbackKind: second?.kind ?? "",
    quotaProviders: outcome.attempts.filter((a) => a.kind === "quota" && a.provider).map((a) => a.provider as SearchProvider),
    error: outcome.error ?? "",
  };
}

export type CompanyQuery = {
  query: string;
  count: number;
  /** ISO alpha-2，Hunter 兜底要用 */
  countryIso?: string;
  /** 任意形态的国家名（中文/英文/ISO）。Exa 没有结构化地区过滤，只能拿回总部所在国后本地筛。 */
  country?: string;
  city?: string;
  /** 这一轮搜索服务的下游目标，Exa 用来排序 */
  objective?: string;
  /**
   * Hunter 用的结构化英文关键词（由 lib/business-terms 把中文买家类型/产品译好）。
   * 不给就回落到「从 query 切词」——那条路会剔掉地名和中文，但精度不如直接给。
   */
  keywords?: string[];
  /** 已接触过的公司名，交给 Hunter 原生剔除（实测只认公司名，不认域名） */
  excludeNames?: string[];
  /**
   * 上游一次最多取多少条原始结果。
   * Exa Auto Search 的计价是「$7/1k 请求含 10 条，超出 +$1/1k 条」，所以条数是有价格的，
   * 不能无脑拉满：100 条约 $0.097，是基准价的 14 倍。多拿几条抵消后置过滤的损耗即可。
   */
  rawCount?: number;
  context?: SearchContext;
};

export function searchCompanies(input: CompanyQuery): Promise<SearchOutcome<CompanyResult>> {
  /**
   * 1129：找公司的主路仍是 Exa 公司库（category:company）；
   * **兜底是 Tavily 网页搜索**（表格第 1 步的口径），按“首页形态 + 企业自述原文”取证，
   * 不把新闻/目录/社交/文章当公司 —— 具体规则见 `lib/search/tavily.ts` 的 `tavilyCompanies()`。
   */
  const limit = Math.max(1, Math.min(100, input.rawCount ?? input.count));
  /**
   * Exa 只有语义检索，没有 country/city 过滤器，所以地区得在拿到结果后按总部所在国筛。
   * 总部信息缺失的条目保留——宁可多一条候选，也不要因为数据不全把真买家丢掉。
   */
  const keepCountry = (items: CompanyResult[]) =>
    input.country ? items.filter((c) => !c.country || sameCountry(c.country, input.country!)) : items;
  return withFallback(
    "找公司",
    "exa",
    "tavily",
    async (p, cand) =>
      p === "tavily"
        ? keepCountry(await tavilyCompanies({ query: input.query, count: limit, apiKey: cand.key, country: input.country }))
        : keepCountry(await exaCompanies({ query: input.query, count: limit, objective: input.objective, apiKey: cand.key })),
    input.context,
  );
}

export type ContactQuery = {
  query: string;
  count: number;
  countryIso?: string;
  city?: string;
  objective?: string;
  context?: SearchContext;
};

/**
 * 1129：`searchContacts` 已删除。
 *
 * 它原来只走 Hunter Discover People（Exa 明确不启用找人）。Hunter 弃用后这里没有实现，
 * 也不再留一个「永远返回空」的壳子 —— 找人统一交给托管第 7–9 步
 * （memo23 员工搜索 / profileUrls 按主页换邮箱 / Google 补 /in/），那三步能直接带邮箱。
 */

export type WebQuery = {
  query: string;
  count: number;
  includeDomains?: string[];
  context?: SearchContext;
};

export function searchWeb(input: WebQuery): Promise<SearchOutcome<WebResult>> {
  const primary = pick(webSearchProvider(), ["tavily", "exa"], "tavily");
  const fallback = second(webSearchProvider(), ["tavily", "exa"], primary);
  return withFallback(
    "通用搜索",
    primary,
    fallback,
    (p, cand) =>
      p === "tavily"
        ? tavilySearch({ query: input.query, count: input.count, includeDomains: input.includeDomains, apiKey: cand.key })
        : exaWeb({ query: input.query, count: input.count, apiKey: cand.key }),
    input.context,
  );
}

export type EmailQuery = {
  domain?: string;
  company: string;
  /** 有名字就走 Email Finder（更准），没有就走 Domain Search */
  personName?: string;
  count?: number;
  context?: SearchContext;
  /** 降级时跳过的供应商（例如 Hunter 额度已耗尽） */
  skip?: SearchProvider[];
};

/**
 * 补邮箱：只剩 Tavily 一家（1129 Hunter 全套弃用）。
 *
 * 原来是「Hunter domain-search 主、Tavily 兜」，Hunter 按域名 1 credit 一次拿回最多 10 个地址；
 * 弃用 Hunter 后没有第二家可兜——`withFallback` 在 primary === fallback 时只跑一次，
 * 所以这里不会再出现「同一家被问两遍」的浪费。返回的 confidence 仍决定能否自动发信。
 */
export function findEmails(input: EmailQuery): Promise<SearchOutcome<EmailResult>> {
  const count = input.count ?? 5;
  const ctx: SearchContext = input.context || {};

  return withFallback(
    "补邮箱",
    "tavily",
    "tavily",
    async (_p, cand) => tavilyFindEmails({ domain: input.domain, company: input.company, personName: input.personName, count, apiKey: cand.key }),
    ctx,
    input.skip ?? [],
  );
}

/* ---------------- 公司名 → 官网（海关线索补域名，12 步第 4 步） ---------------- */

export type CompanyWebsiteQuery = {
  companyName: string;
  /** 地区线索（默认 US），只影响搜索词，不影响计费口径 */
  country?: string | null;
};

/** 与账号池同一套失败口径：调用方按 kind 决定「重试 / 等一会儿 / 充钱 / 别再花钱」 */
export type CompanyWebsiteErrorKind = "not_configured" | "quota" | "rate_limit" | "auth" | "forbidden" | "timeout" | "upstream" | "invalid_input" | "unverified";

/**
 * 补域名专用错误。**抛异常 = 平台故障 / 限流 / 并发忙 / 额度不足 / 证据不足，
 * 绝不能落「永久查不到」**；返回 null = 请求成功且零结果（可以落 miss）。
 */
export class CompanyWebsiteError extends Error {
  constructor(public kind: CompanyWebsiteErrorKind, message: string, public status = 0) {
    super(message);
    this.name = "CompanyWebsiteError";
  }
}

const WEBSITE_ERROR_KINDS: string[] = ["not_configured", "quota", "rate_limit", "auth", "forbidden", "timeout", "upstream", "invalid_input", "unverified"];

/**
 * 公司官网反查现在能不能用 —— **数据库账户或环境变量任一有货就算**。
 *
 * 不要再用 `tavilyConfigured()` 做这个判断：它只读环境变量，
 * 而 0110 之后 Key 通常只在 API 管理中心里，那个判断会把「有账户」误判成「没配置」，
 * 整条补域名车道会被一行 `if (!tavilyConfigured()) return 0` 静默跳过。
 */
export const companyWebsiteAvailable = () => providerConfigured("tavily");

/**
 * 按公司名查官网域名 —— **公司官网反查的唯一池化入口**。
 *
 * 只走 Tavily（没有第二家提供同等覆盖），用普通网页结果 + 原文证据核实，整条链路走账号池：
 * 并发闸门、共享额度、日/月预算、失败换号、账本预占与结算，一个都不少。
 * 按「请求」计次（1 credit/次），USD 记 0 —— Tavily 单价未核实
 * （providers 注册表 unitPriceUsd=0、priceVerified=false），不猜金额；
 * 但**请求次数一定落账**，所以「今天补了多少家域名」和预算/并发都算得出来。
 *
 * 语义（与 `lib/autopilot/customs-website.ts` 的约定一一对应）：
 *   - 返回 `null`：请求成功、零结果 → 调用方可以落 miss；
 *   - 抛 `unverified`：有结果但没有可核实的官网证据 → **不许落 miss**，但要限制重试次数（每次 1 credit）；
 *   - 抛其余错误：忙/额度/超时/上游 → 不许落 miss，按性质等下一轮/换号/充值。
 * 不用 `withFallback` 包一层，就是因为它会把错误压成一句中文，调用方再也分不出
 * 「忙」和「真没有」——那正是这个模块最贵的一类 bug。
 */
export async function searchCompanyWebsite(
  input: CompanyWebsiteQuery,
  context: SearchContext = {},
): Promise<CompanyProfile | null> {
  const name = String(input.companyName || "").trim().replace(/\s+/g, " ");
  // 名字太短不值得发请求，也算不上失败
  if (name.length < 2) return null;
  const price = priceOf("tavily");
  const units = 1;
  try {
    const outcome = await runAccountRequest(
      "tavily",
      {
        operation: context.stepId || "补公司官网",
        units,
        unit: price.unit,
        usd: price.usd * units,
        paid: true,
        ttlMs: 90_000,
        tenantId: context.tenantId,
        campaignId: context.campaignId,
      },
      (cand) => withProviderSlot("tavily", () => tavilyCompanyCandidate({ companyName: name, country: String(input.country || ""), apiKey: cand.key })),
      {
        // 请求成功就算一次请求（Tavily 按次计费），即使没有找到可核实的官网
        usage: (_outcome, usage) => ({ amount: usage.reported ?? (usage.successfulCalls || units), unit: usage.unit || price.unit, usd: 0 }),
        onAttempt: async (cand, result, error, ms) => {
          // 请求本身成功、只是没有可核实的官网 → 记成 empty（调用记录口径），业务侧仍抛 unverified
          const kind = error ? poolErrorKind(error) : "";
          const found = !error && result?.kind === "ok";
          noteAttempt(context, "tavily", statusForKind(kind, found ? 1 : 0), {
            kind,
            httpStatus: Number((error as { status?: number } | null)?.status || 0),
            ms,
            count: found ? 1 : 0,
            units: found ? units : 0,
            accountId: cand.accountId,
          });
        },
      },
    );
    // 零结果 = 明确没有（可以落 miss）；有结果但证据不足 = 未核实（不能落 miss）
    if (outcome.kind === "none") return null;
    if (outcome.kind === "unverified") throw new CompanyWebsiteError("unverified", `没有可核实的官网证据：${outcome.reason}`);
    return outcome.profile;
  } catch (e) {
    const raw = poolErrorKind(e);
    const kind = (WEBSITE_ERROR_KINDS.includes(raw) ? raw : "upstream") as CompanyWebsiteErrorKind;
    throw new CompanyWebsiteError(kind, (e as Error)?.message || "公司官网查询失败", Number((e as { status?: number })?.status || 0));
  }
}

/** 给预检查/设置页用：现在哪几家能用（账户或环境变量），以及当前的主/兜底配置 */
export function searchHealth() {
  return {
    exa: providerConfigured("exa"),
    tavily: providerConfigured("tavily"),
    /** 1129：找公司固定 Exa，补邮箱固定 Tavily，不再是可配置的主/兜底 */
    companyProvider: "exa" as const,
    emailProvider: "tavily" as const,
    webProvider: pick(webSearchProvider(), ["tavily", "exa"], "tavily"),
  };
}
