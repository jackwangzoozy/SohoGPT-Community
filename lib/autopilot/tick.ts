import { enqueueEmail } from "@/lib/mail-queue";
import { campaignCreditsToday } from "./draft-accounting";
import { campaignStats } from "./campaign-stats";
import { degradeText } from "./degrade";
import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { tenant, type TenantRepos } from "@/lib/tenancy";
import { batchMemberExclusion } from "@/lib/tavily-batch";
import { spendCredits } from "@/lib/billing";
import { resolveCampaignBrand } from "@/lib/company-bind";
import { persistedOfficialBuyerEvidence, type ResearchEvidence } from "@/lib/research";
import { isDemoFeedBrand, demofeedBuyerResearch, demofeedResearchAllowsPaidContact } from "@/lib/demofeed-v7";
import { providerConfigured } from "@/lib/actors/provider";
import { log } from "@/lib/logger";
import {
  CREDIT_PER_LEAD,
  FAILURE_LIMIT,
  PAUSE_TEXT,
  decideCampaign,
  domainExcluded,
  jsonStringList,
  leadMatchesUnit,
  normalizePace,
  nextFailureStreak,
  outsiderAdmits,
  resolveAutonomy,
  resolveBudget,
  spendableCredits,
  writeBudgetIssue,
  type PauseReason,
} from "./budget";
import { recoverWebsiteContacts } from "./website-contact";
import { fillCustomsWebsites } from "./customs-website";
import { addEvent } from "./events";
import { ensureUnits } from "./actions";
import { addressTaken, draftPersonalized } from "./pipeline";
import { applyBetterEmail } from "./upgrade-email";
import { malformedEmail, normalizeEmail, rankEmails, betterEmail } from "@/lib/email-kind";
import { contactLookupKey, contactAttemptAllowed, needsRecipientEnrichment, paidContactUpgrade, CONTACT_MAX_ATTEMPTS, isLocalServiceBuyer } from "./contact-enrichment";
import { claimContactSearch, finishContactSearch, holdContactLookup, readContactAttempts, readContactHolds } from "./contact-search-state";
import { emailBelongsToSite } from "@/lib/lead-identity";
import { backlogPlan, failedWriteError, shouldResumeWriting, summarizeUnwritten } from "./unwritten";
import { stillWaitingCrawl } from "./crawl-wait";
import { nextRound, stallLeftMs } from "./round-gate";
import { collectUnit, customsDoneOf, discoveryRoundOf, keysToRemember, lookupSkipStages, nextLookupStage, ROUND_CREDIT_CAP, ROUND_LEAD_CAP, ROUND_MS, plainRoundSummary, roundSummaryText, type RoundOutcome, type Launcher, runContactFallback, tallyRound, triedLookups } from "./collect";
import { crawlMemory, discoveryParams, type NeedContact } from "./prospect";
import { personRound } from "./people";
import { isTavilyOnly, tavilyOnlyIds } from "@/lib/tavily-mode-guard";
import { searchLayerFirst } from "./sourcing";
import { countryIso, countryLocation, MARKET_CITIES, resolveChannelMix, sameCountry } from "@/lib/markets";
import { aiFindEmailsTracked, aiSearchQueries, aiWebDiscover, type EmailLookupTrace, type FoundEmail } from "@/lib/actors/ai-discovery";
import { attributeCost } from "@/lib/api-center/attribution";
import { aiCityPlan, citiesFor, mergeCityPlan, parseCityPlan } from "./city-plan";
import { channelById } from "@/lib/actors/catalog";

/** 第 10 步的 Apify 邮箱任务：等多久算失败。实测 30–90 秒出结果，给足 10 分钟 */
const APIFY_EMAIL_WAIT_MS = 10 * 60_000;
import { candidateFromPick, importCandidates, productKeywords } from "@/lib/actors/leads";
import { applyLeadReport } from "@/lib/apply-research";
import { ACTIVE } from "@/lib/actors/budget";
import { hostOf, registrableDomain } from "@/lib/actors/leads";
import { propertyUrl } from "@/lib/lead-fit";
import { mailboxUsedToday, outreachQueueBlock, plannedSendAt } from "@/lib/send-gate";
import { resolveUserTimezone } from "./send-time";
import { pickSlot, poolIds, poolSlots } from "./mailbox-pool";
import { companySearchAvailable, searchHealth } from "@/lib/search";
import { effectiveProduct } from "@/lib/product-lines";

export { mailboxUsedToday };
import type { completeChat } from "@/lib/ai";

/**
 * 流水线：每家公司自己往下走，谁先好谁先走。
 * - inflight：后台正在背调/写信的线索（跨多次扫描）。写完一封放行一封，空出的位置下次扫描马上补。
 * - lanes：后台正在跑的找公司/补邮箱，每个任务同一时间各一条，不会重复开。
 * 一次扫描最多等 AUTOPILOT_WAIT_MS（默认 15 秒），没做完的留在后台继续，不挡下一次扫描。
 */
const inflight = new Map<string, Set<string>>();
const lanes = new Map<string, Promise<string[]>>();
const chains = new Map<string, Promise<unknown>>();
const pending = new Set<Promise<unknown>>();

function track<T>(p: Promise<T>): Promise<T> {
  pending.add(p);
  void p.finally(() => pending.delete(p)).catch(() => null);
  return p;
}

/** 同一任务的记账（扣积分、排队）按完成顺序一条条来，避免并发改同一行。 */
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => null).then(fn);
  chains.set(key, next.catch(() => null));
  return next;
}

function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function lane(key: string, start: () => Promise<string[]>): Promise<string[]> {
  let p = lanes.get(key);
  if (!p) {
    p = track(
      start()
        .catch((e: unknown) => {
          log.error("autopilot lane failed", e);
          return [] as string[];
        })
        .finally(() => lanes.delete(key)),
    );
    lanes.set(key, p);
  }
  return p;
}

const waitMs = () => Math.max(0, Number(process.env.AUTOPILOT_WAIT_MS ?? 15000));

/** 等后台的背调/写信/找公司/补邮箱全部做完（测试、试跑收尾用）。 */
export async function drainAutopilot() {
  while (pending.size) await Promise.allSettled([...pending]);
}

async function emitIfChanged(userId: string, campaignId: string, type: string, payload: Record<string, unknown>) {
  const [last] = await tenant(userId).campaignEvents.list({
    where: and(eq(schema.campaignEvents.campaignId, campaignId), eq(schema.campaignEvents.type, type)),
    orderBy: desc(schema.campaignEvents.seq),
    limit: 1,
  });
  if (last && last.payload === JSON.stringify(payload)) return;
  await addEvent(userId, campaignId, type, payload);
}

type CampaignRow = typeof schema.campaigns.$inferSelect;

async function judge(c: CampaignRow, now: Date) {
  const t = tenant(c.userId);
  const user = await t.me();
  const { company, reason: brandError } = await resolveCampaignBrand(t, c);
  const budget = resolveBudget(c);
  const autonomy = resolveAutonomy(c);
  const zone = resolveUserTimezone(user?.timezone);
  // 邮箱池：只要池里还有一个邮箱有余量就能继续；全部用满才按“每邮箱日额度”暂停。
  const slots = await poolSlots(c.userId, c, now, zone);
  const open = pickSlot(slots);
  const full = slots[0];
  const jobs = await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, c.id) });
  const mailIds = jobs.map(j => j.emailId).filter(Boolean);
  const peopleIds = jobs.map(j => j.customerId);
  const mails = mailIds.length ? await t.emails.list({ where: inArray(schema.emails.id, mailIds) }) : [];
  const people = peopleIds.length ? await t.customers.list({ where: inArray(schema.customers.id, peopleIds) }) : [];
  // 挂起的线索算 closed（否则任务永远收不了尾），但单独一档「待核查」；这里必须传进去，
  // 不然同一个任务在 tick 判定与页面上会得到两个不同的「待写信」数
  const held = new Set((await readContactHolds(t, c.id)).keys());
  const pendingQualified = campaignStats(jobs, mails, people, held).unwritten.pending + (inflight.get(c.id)?.size || 0);
  const decision = decideCampaign({
    mode: budget.mode,
    autonomy,
    pace: normalizePace(c.pace),
    balance: user?.credits ?? 0,
    reserveCredits: budget.reserveCredits,
    capCredits: budget.capCredits,
    goalQualifiedLeads: budget.goalQualifiedLeads,
    creditsSpent: c.creditsSpent,
    qualifiedCount: c.finishOnly ? Math.max(c.qualifiedCount, budget.goalQualifiedLeads) : c.qualifiedCount,
    pendingQualified,
    dailyCapCredits: budget.dailyCapCredits,
    creditsSpentToday: await campaignCreditsToday(t, c.id, now, zone),
    dailyCapPerMailbox: budget.dailyCapPerMailbox,
    mailboxSentToday: open ? open.used : full ? full.used : 0,
    mailboxDailyLimit: open ? (Number.isFinite(open.cap) ? open.cap : 0) : full ? (Number.isFinite(full.cap) ? full.cap : 0) : 0,
    failureStreak: c.failureStreak,
    hasCompany: Boolean(company),
  });
  return { t, user, company, brandError, budget, autonomy, decision };
}

async function pause(c: CampaignRow, reason: PauseReason, detail = PAUSE_TEXT[reason]) {
  const changed = await tenant(c.userId).campaigns.updateWhere(
    and(eq(schema.campaigns.id, c.id), eq(schema.campaigns.status, "running"))!,
    { status: "paused", pauseReason: reason },
  );
  if (!changed) return;
  const type = reason === "daily_credit_cap" || reason === "daily_mailbox_cap" ? "daily_cap" : "paused";
  await addEvent(c.userId, c.id, type, { reason: detail, code: reason });
  if (type === "daily_cap") await addEvent(c.userId, c.id, "paused", { reason: detail, code: reason });
}

/* ---------------- 补邮箱的兜底可见性（0050） ---------------- */

const PROVIDER_TEXT: Record<string, string> = { tavily: "Tavily", exa: "Exa" };
const providerText = (p: string) => PROVIDER_TEXT[p] ?? (p || "搜索服务");

/** 失败性质 → 中文。额度和其它失败要说清区别：额度是「等周期或充值」，其余多半自己会好。 */
const KIND_TEXT: Record<string, string> = {
  quota: "额度用尽",
  rate_limit: "被限流",
  timeout: "响应超时",
  upstream: "服务异常",
  auth: "密钥无效",
  invalid_input: "请求被拒",
};
const kindText = (k: string) => KIND_TEXT[k] ?? "失败";

/**
 * 算「失败」的事件：外部依赖真的没跑成。
 * 刻意不含 unqualified / duplicate_skipped —— 那些是正常的业务结果，不是故障。
 */
const FAILURE_EVENTS = ["prospect_failed", "contact_lookup_failed", "generation_failed", "email_fallback_failed"];

/** 降级原因码 → 界面文案在 ./degrade 里，dashboard 拼详情要用同一套说法 */

/**
 * 把一批补邮箱的过程落成事件，并把「降级」挂到任务上。
 *
 * 三种情况必须分开记（以前只记一条失败，谁都看不出兜底有没有上场）：
 *   ① 主路失败 → 已启用兜底；
 *   ② 兜底成功 → 补到了几个、要人工确认；
 *   ③ 兜底也失败 → 这批没补到，原因是服务问题不是“这家没邮箱”。
 * ①②③ 里 ①③ 属于「状态」而不是「进度」，用 emitIfChanged 去重，避免每轮刷屏；② 是真进度，每次都记。
 */
async function reportEmailLookup(c: CampaignRow, traces: EmailLookupTrace[]) {
  if (!traces.length) return;
  const primaryFailed = traces.filter((t) => t.primaryFailed);
  const fallbackOk = traces.filter((t) => t.fallbackOk && t.kept > 0);
  // ③ 兜底也失败：没有任何一家抛错、只是都没结果 → 那是“这家确实没邮箱”，不算失败
  const bothFailed = traces.filter((t) => t.kept === 0 && (t.primaryFailed || Boolean(t.fallbackKind)));
  // 1129：补邮箱只剩 Tavily 一家，额度耗尽已经走不到「兜底成功」这条分支
  const quotaHit = traces.some((t) => t.quotaProviders.includes("tavily"));
  const samples = (list: EmailLookupTrace[]) => list.slice(0, 3).map((t) => t.companyName).filter(Boolean);

  const primary = providerText(primaryFailed[0]?.primaryProvider || traces[0]?.primaryProvider || "");
  const fb = providerText(primaryFailed[0]?.fallbackProvider || traces[0]?.fallbackProvider || "tavily");

  // ① 主路失败（含额度耗尽）：只在「失败性质」变化时记一条，重复的限流/额度不再刷屏
  if (primaryFailed.length) {
    const kinds = [...new Set(primaryFailed.map((t) => t.primaryKind).filter(Boolean))];
    await emitIfChanged(c.userId, c.id, "email_primary_failed", {
      provider: primaryFailed[0]?.primaryProvider ?? "",
      kind: kinds.join("+"),
      plain: `补邮箱主路 ${primary} ${kinds.map(kindText).join("、") || "失败"}，已启用 ${fb} 兜底`,
    });
  }

  // ② 兜底成功：真进度，写清「谁给的、要人工确认」
  if (fallbackOk.length) {
    await emitIfChanged(c.userId, c.id, "email_fallback_ok", {
      provider: fallbackOk[0]?.fallbackProvider ?? "tavily",
      count: fallbackOk.length,
      companies: samples(fallbackOk),
      plain: `${fb} 网页兜底补到 ${fallbackOk.length} 家邮箱，需到「待确认」核对后才会发送`,
    });
  }

  // ③ 兜底也失败：服务问题，不是“这家没有邮箱”。不带条数，避免每轮都刷一条
  if (bothFailed.length) {
    const kinds = [...new Set(bothFailed.map((t) => t.fallbackKind || t.primaryKind).filter(Boolean))];
    await emitIfChanged(c.userId, c.id, "email_fallback_failed", {
      provider: bothFailed[0]?.fallbackProvider ?? "",
      kind: kinds.join("+"),
      plain: `主路与兜底都没补到（${kinds.map(kindText).join("、") || "服务异常"}），稍后自动重试`,
    });
  }

  // 降级状态：额度耗尽 → 挂到任务上；主路恢复正常 → 自动摘掉。
  // 用 updateWhere 做条件写入（而不是先读后写）：同一 tick 里多批补邮箱时，只有第一批会真的写成功并记事件。
  if (quotaHit) {
    const changed = await tenant(c.userId).campaigns.updateWhere(
      and(eq(schema.campaigns.id, c.id), ne(schema.campaigns.emailDegradeReason, "email_quota"))!,
      { emailDegradeReason: "email_quota", emailDegradedAt: new Date() },
    );
    if (changed) await addEvent(c.userId, c.id, "email_degraded", { code: "email_quota", plain: degradeText("email_quota") });
  } else if (c.emailDegradeReason && traces.every((t) => !t.primaryFailed)) {
    // 整批主路都没出错，才认为恢复；只要还有一家失败就继续挂着降级，别来回闪
    const changed = await tenant(c.userId).campaigns.updateWhere(
      and(eq(schema.campaigns.id, c.id), ne(schema.campaigns.emailDegradeReason, ""))!,
      { emailDegradeReason: "", emailDegradedAt: null },
    );
    if (changed) await addEvent(c.userId, c.id, "email_recovered", { plain: "补邮箱已回到主路，降级状态已解除" });
  }
}

function payloadOf(raw: string) {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 读一个单元的搜索词计划与失败水位。
 *
 * **必须独立查、不能搭轮次日志的车**（2026-11-29 复核）：轮次日志只保留最近 400 条，
 * 事件一多，老的 `search_plan` 会被挤出窗口 → 同一个单元又被当成「还没写过词」重新调 AI。
 * 这里按 type + unitId 单独取，并**必须包含 `search_plan_failed`** —— 漏掉它，
 * 失败冷却在真实链路里永远不成立（写了失败事件却读不到）。
 */
export async function loadSearchPlanEvents(
  t: TenantRepos,
  campaignId: string,
  unitId: string,
): Promise<{ type: string; payload: Record<string, unknown> }[]> {
  const rows = await t.campaignEvents.list({
    where: and(
      eq(schema.campaignEvents.campaignId, campaignId),
      inArray(schema.campaignEvents.type, ["search_plan", "search_plan_failed"]),
      sql`(${schema.campaignEvents.payload}::jsonb ->> 'unitId') = ${unitId}`,
    ),
    orderBy: desc(schema.campaignEvents.seq),
    limit: 50,
  });
  return rows.map((row) => ({ type: row.type, payload: payloadOf(row.payload) }));
}

export async function prospectRound(
  c: CampaignRow,
  unit: { id: string; country: string; buyerType: string },
  company: typeof schema.companies.$inferSelect,
  keywords: string[],
  launched: Set<string>,
  startedAt: number,
  onBlocked?: (reason: string) => void,
  /** 只用于测试注入模型（业务默认不传 = 走 completeChat） */
  complete?: typeof completeChat,
) {
  const apifyReady = providerConfigured();
  const searchReady = searchLayerFirst() && companySearchAvailable();
  /**
   * 这一轮按哪条产品线干活：任务选了品类就只用它，没选（老任务、或用户选的「全部产品线」）
   * 就退回公司档案的全部产品线。口径只写在 `lib/product-lines.ts`，这里不再写一遍回退。
   * 城市计划、搜索词、关键词下推、背调评分、写信都用这一个值 —— 选了品类就全链路只推它。
   */
  const product = effectiveProduct(c.product, company?.product);
  if (!apifyReady && !searchReady) {
    await emitIfChanged(c.userId, c.id, "prospect_skipped", { reason: "未配置可用的公司搜索服务，继续处理已有线索" });
  }
  const t = tenant(c.userId);
  const pool = await t.customers.list({ orderBy: desc(schema.customers.updatedAt), limit: 200 });
  const sites = pool
    .filter((lead) => lead.website && sameCountry(lead.country, unit.country))
    .map((lead) => ({ website: lead.website, email: lead.email }));
  const phones = pool
    .filter((lead) => lead.phone && sameCountry(lead.country, unit.country))
    .map((lead) => lead.phone)
    .slice(0, 20);
  const events = await t.campaignEvents.list({
    where: and(
      eq(schema.campaignEvents.campaignId, c.id),
      inArray(schema.campaignEvents.type, ["prospect_started", "prospect_failed", "search_plan", "search_plan_failed"]),
      sql`(${schema.campaignEvents.payload}::jsonb ->> 'unitId') = ${unit.id}`,
    ),
    orderBy: desc(schema.campaignEvents.seq),
    limit: 400,
  });
  /**
   * 搜索词计划单独再查一次（2026-11-29 复核）：它必须**不被轮次日志淘汰**。
   * 上面那 400 条是「最近这一轮的采集事件」，事件一多，老的 `search_plan` 就被挤出窗口，
   * 于是同一个单元又被当成「还没写过词」重新调一次 AI。计划和失败水位都按 unit 单独取。
   */
  const planEvents = await loadSearchPlanEvents(t, c.id, unit.id);
  const parsed = events.map((event) => ({ type: event.type, payload: payloadOf(event.payload) }));
  const planParsed = planEvents;
  for (const key of keysToRemember(parsed)) {
    launched.add(key);
  }
  // 海关（ImportYeti）按产品词轮换：这个单元查过哪几个词，从活动流里读，每个词只查一次
  const customsDone = customsDoneOf(parsed);
  // 城市计划：这个市场国按「客户产品」生成过就照它翻（界面可改），没生成过就生成一次；
  // 生成失败/模型不可用退回静态表，别让整个单元的发现停摆。
  const iso = countryIso(unit.country);
  const plan = parseCityPlan(c.cityPlan);
  let cities = citiesFor(unit.country, plan);
  if (iso && !plan[iso]) {
    const tried = await t.campaignEvents.list({
      where: and(eq(schema.campaignEvents.campaignId, c.id), eq(schema.campaignEvents.type, "city_plan")),
      orderBy: desc(schema.campaignEvents.seq),
      limit: 50,
    });
    // 六小时内试过就别再试（模型挂掉时每个 tick 都打一次太浪费）
    const last = tried.find((e) => String(payloadOf(e.payload).iso || "") === iso);
    const recent = last ? Date.now() - new Date(last.createdAt).getTime() < 6 * 60 * 60_000 : false;
    if (!recent) {
      const made = await aiCityPlan({
        product: product || keywords.join(", "),
        country: unit.country,
        countryEn: countryLocation(unit.country),
        buyerType: unit.buyerType,
        keywords,
        reference: MARKET_CITIES[iso] ?? [],
      }).catch(() => null);
      if (made?.length) {
        const next = mergeCityPlan(plan, { [iso]: made });
        await t.campaigns.update(c.id, { cityPlan: JSON.stringify(next) });
        cities = citiesFor(unit.country, next);
      }
      await addEvent(c.userId, c.id, "city_plan", {
        unitId: unit.id,
        iso,
        country: unit.country,
        cities,
        generated: Boolean(made?.length),
        note: made?.length ? `按产品生成 ${cities.length} 个城市` : "生成失败，这次用静态城市表",
      });
    }
  }
  // 发现按轮往下翻：上一轮导进来的公司都抓完正文、评完分，且没有采集在跑，才开下一轮（换城市/换关键词）。
  const lastRound = discoveryRoundOf(parsed, unit.id);
  const finished = await finishedCrawlDomains(c.userId, "content");
  const jobs = await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, c.id), limit: 500 });
  const judged = new Set(jobs.map((job) => job.customerId));
  // 上一轮导进来、本任务还没判过、官网正文也还没抓完的，算「上一轮没处理完」，先等它们。
  const blocked = pool.filter(
    (lead) => sameCountry(lead.country, unit.country) && !judged.has(lead.id) && lead.website && !finished.has(siteDomain(lead.website)),
  );
  const backlog = blocked.length;
  const active = (await t.actorRuns.list({ orderBy: desc(schema.actorRuns.createdAt), limit: 30 })).filter((run) => ACTIVE.has(run.status)).length;
  const mixNow = resolveChannelMix(c.channels);
  const forceFirstMaps = c.firstRoundMaps && apifyReady && mixNow.includes("maps");
  // 搜索层已记过首轮，但地图还没来得及尝试（例如本轮到时限）。下次仍从首轮接着跑。
  const firstMapsPending = forceFirstMaps && lastRound === 0 && !parsed.some(({ type, payload }) =>
    (type === "prospect_started" || type === "prospect_failed") && payload.channel === "maps" && Number(payload.round ?? 0) === 0,
  );
  // 这个单元上次真正发起发现是什么时候：用来判断轮次是不是被钉死了。
  const lastStartAt = events
    .filter((event) => event.type === "prospect_started")
    .reduce((max, event) => Math.max(max, new Date(event.createdAt).getTime()), 0);
  /**
   * 轮次等太久就往下翻。
   *
   * backlog 只看「抓过没」，没有时限 —— 只要有一家公司的官网永远抓不完
   * （站点打不开、目录站被当成官网、抓取 run 启动失败），这一轮就永远不结束：
   * 启动键早就用遍了，每个 tick 都判「已经启动过」直接跳过，既不花钱也不产线索，
   * 界面上只显示「等待采集结果」。2026-11-22 就这样停了 4 小时（一家 `mapquest.com` 当官网）。
   * `customers` 没有 created_at，updatedAt 又会被每次补联系方式刷新，靠单条线索判断「等了多久」不可靠，
   * 所以按**这个单元上次发起发现的时间**算：半小时没翻篇就认作卡住，换下一批城市/关键词。
   * 有采集正在跑（active > 0）时不翻，避免和手上的抓取抢同一批公司。
   */
  const round = firstMapsPending ? 0 : nextRound({ lastRound, backlog, active, lastStartAt });
  // 轮次没往前翻、又确实还有没抓完的，就如实告诉用户卡在谁身上（以前只说「等待采集结果」，看不出是在等抓取）
  if (round === lastRound && backlog > 0) {
    const who = blocked.slice(0, 2).map((lead) => lead.companyName).filter(Boolean).join("、");
    const left = Math.ceil(stallLeftMs(lastStartAt) / 60_000);
    // 倒计时按 10 分钟取整再写事件：多个单元并行时各自算出的分钟数会来回跳，
    // 每跳一次就被 emitIfChanged 当成「新状态」写一条，活动流里能刷出几百条「等待中」（2026-11-24 见过 413 条）
    const leftMark = left > 0 ? Math.ceil(left / 10) * 10 : 0;
    onBlocked?.(`还有 ${backlog} 家公司的官网正文没抓完${who ? `（${who}）` : ""}${leftMark > 0 ? `，再等 ${leftMark} 分钟就换下一批` : "，马上换下一批"}`);
  }
  const keepFirstRoundMaps = forceFirstMaps && round === 0;
  // 搜索层每轮一次。新增 ≥5 家时跳过按需补量，保留已启用的首轮固定地图。
  let channelsForRound: unknown = c.channels;
  // AI 和地图共享同一套城市/关键词轮次。挖完后只处理已有线索的官网。
  const hasDiscoveryRound = discoveryParams(unit, keywords, ROUND_LEAD_CAP, round, cities) !== null;
  let skipDiscovery = !hasDiscoveryRound;
  /**
   * 第 2 步：每个单元只生成一次（见 searchPlanFor），跨轮/跨重启复用。
   *
   * 城市替换必须用**这一轮实际分配到的城市**：`cities` 是整份国家清单，跨轮不变，
   * 拿它去替换永远不会变（旧写法就是这样，round 1/2 的网页 actor 还在搜 round 0 的城市）。
   * 轮次城市的口径只有一处 —— `discoveryParams()`：round 0 用整份清单，round>0 取它算出的那一座。
   */
  const queryPlan = searchPlanFor(planParsed, unit.id, searchPlanCities(unit, keywords, round, cities));
  const aiDone = parsed.find((e) => e.type === "prospect_started" && e.payload.channel === "ai_web" && e.payload.unitId === unit.id && Number(e.payload.round) === round);
  // 搜索层模式（SOHOGPT_SOURCING≠apify）下，联网发现不再要求活动勾了「网页搜索」——
  // 它走的是 Exa/Tavily，不花 Apify 的钱，所以可以直接当主路。
  if (hasDiscoveryRound && searchReady && Date.now() - startedAt < ROUND_MS) {
    // 老事件只有候选数，无法证明其中有新客，允许地图/搜索补量。
    let added = Number(aiDone?.payload.added ?? 0);
    if (!aiDone) {
      const known = pool.filter((lead) => sameCountry(lead.country, unit.country)).flatMap((lead) => [lead.companyName, registrableDomain(hostOf(lead.website))]).filter(Boolean);
      const picked = await aiWebDiscover({
        country: unit.country,
        countryEn: countryLocation(unit.country),
        cities,
        buyerType: unit.buyerType,
        product: product || keywords.join(", "),
        // 档案里的行业做兜底锚点：product 只写「碗盘」时，检索句会退回餐饮用品商（2026-11-27 事故）
        industry: company?.industry ?? "",
        count: ROUND_LEAD_CAP,
        exclude: known,
        round,
        suggestedQueries: queryPlan.queries,
        // 让 Exa 的账本能按任务归集（以前这里不带，campaign_id 全是空串）
        campaignId: c.id,
        tenantId: c.userId,
      });
      if (picked?.length) {
        const channel = channelById("search")!;
        const runId = `ai-web-${crypto.randomUUID()}`;
        const iso = countryIso(unit.country) || unit.country;
        const imported = await t.atomic((s) =>
          importCandidates(s, { id: runId, actorId: "ai/web-search", channel }, picked.map((p) => candidateFromPick(p, channel, iso)), productKeywords(product)),
        );
        added = imported.added;
        for (const id of imported.customerIds) {
          await applyLeadReport(c.userId, id, { companyId: c.companyId, campaignId: c.id, product, ai: false }).catch(() => null);
        }
        for (const dup of imported.duplicates) {
          await addEvent(c.userId, c.id, "duplicate_skipped", { company: dup.companyName, customerId: dup.id, channel: "ai_web" });
        }
        await addEvent(c.userId, c.id, "ai_discovered", {
          unitId: unit.id,
          round,
          companies: picked.map((p) => ({ name: p.companyName, website: p.website, summary: p.summary })),
        });
      }
      await addEvent(c.userId, c.id, picked === null ? "prospect_failed" : "prospect_started", {
        key: `${unit.country}|${unit.buyerType}|ai_web||${round ? `|r${round}` : ""}`,
        channel: "ai_web",
        unitId: unit.id,
        country: unit.country,
        buyerType: unit.buyerType,
        round,
        count: picked?.length ?? 0,
        added,
        ...(picked === null ? { reason: "公司搜索服务本轮未返回结果，将重试" } : {}),
      });
    }
    if (added >= 5) {
      skipDiscovery = true;
      channelsForRound = mixNow.filter((id) => id !== "search" && (id !== "maps" || keepFirstRoundMaps));
    }
  }
  // 1129：原来这里在「hunter 模式」下把 apify 网页搜索整条砍掉（由搜索层接管）。
  // Hunter 已删除，第 5 步 apify/google-search-scraper 恢复为按渠道勾选正常跑。

  // 网页搜索的词由 AI 按 国家 × 买家 × 产品 写（每轮一次，记在活动流里复用）
  let searchQueries: string[] | undefined;
  if (apifyReady && !skipDiscovery && resolveChannelMix(channelsForRound).includes("search")) {
    if (queryPlan.queries?.length) searchQueries = queryPlan.queries;
    else if (queryPlan.exhausted) {
      // 失败到上限：以后都用「关键词 + 国家」这条确定性兜底，不再花 token（证据留在 search_plan_failed）
      log.info("[search-plan] 生成失败已达上限，改用关键词+国家兜底", { unitId: unit.id });
    }
    else if (queryPlan.cooldownUntil) {
      // 上次生成失败还在冷却：不调模型，collectUnit 会用「关键词 + 国家」兜底
      log.info("[search-plan] 生成失败冷却中，本轮用关键词+国家兜底", { unitId: unit.id, cooldownUntil: queryPlan.cooldownUntil });
    }
    else {
      const made = await aiSearchQueries({
        complete,
        country: unit.country,
        countryEn: countryLocation(unit.country),
        cities,
        buyerType: unit.buyerType,
        keywords,
        product,
        round,
        used: parsed
          .filter((e) => e.type === "search_plan" && e.payload.unitId === unit.id && Array.isArray(e.payload.queries))
          .flatMap((e) => (e.payload.queries as unknown[]).map(String)),
      });
      if (made?.length) {
        searchQueries = made;
        // cities 一并存下来：下一轮城市变了就替换词里的城市，而不是重新生成
        // cities 记「写词时参考的城市」：round 0 是整份清单，后面轮次靠 discoveryParams 的城市替换
        await addEvent(c.userId, c.id, "search_plan", { unitId: unit.id, round, cities, queries: made });
      } else {
        // 生成失败：累加次数 + 记冷却，别每个 tick 都重试烧 token
        const attempts = Number(queryPlan.attempts ?? 0) + 1;
        await addEvent(c.userId, c.id, "search_plan_failed", { unitId: unit.id, round, cities, attempts, at: Date.now() });
      }
    }
  }
  const crawled = await t.leadSources.list({
    where: inArray(schema.leadSources.channel, ["contacts", "content"]),
    orderBy: desc(schema.leadSources.createdAt),
    limit: 300,
  });
  const result = await collectUnit({
    userId: c.userId,
    campaignId: c.id,
    unit,
    keywords,
    channels: channelsForRound,
    limit: normalizePace(c.pace) === "sprint" ? 8 : 5,
    launched,
    sites,
    recentCrawls: [...crawlMemory(crawled), ...[...finished].map((domain) => ({ domain, at: Date.now() }))],
    phones,
    startedAt,
    round,
    searchQueries,
    customsDone,
    cities,
    industry: company?.industry ?? "",
    skipDiscovery,
    keepFirstRoundMaps,
    apifyReady,
  });
  // 一个采集都没发起、也没有任何说明 —— 这是最难查的状态：界面上只显示「等待采集结果」，
  // 日志里一个字都没有，看上去像引擎停了。2026-11-22 就是这样停了 4 小时没人看得出来。
  // 每个单元最多每 10 分钟留一行，把当时的判断依据全带上。
  if (!result.started.length) {
    const at = Date.now();
    if (at - (quietRounds.get(unit.id) ?? 0) > 10 * 60_000) {
      quietRounds.set(unit.id, at);
      log.warn("[prospect] 本轮没有发起任何采集", {
        unit: unit.id,
        country: unit.country,
        round,
        lastRound,
        backlog,
        active,
        planned: result.planned,
        skipped: result.skipped,
        skipDiscovery,
        searchReady,
        apifyReady,
        channels: resolveChannelMix(channelsForRound).join(","),
        notes: result.notes,
      });
    }
  }
  return result.started;
}

/** 上一行日志的节流表（进程内） */
const quietRounds = new Map<string, number>();

function siteDomain(website: string) {
  return registrableDomain(hostOf(propertyUrl(website) || website));
}

/** 已经跑完（不论有没有抓到页面）的正文/联系页采集覆盖了哪些主域。since > 0 时只看这之后跑过的 */
async function finishedCrawlDomains(userId: string, channel: "content" | "contacts", since = 0) {
  const t = tenant(userId);
  const runs = await t.actorRuns.list({
    where: eq(schema.actorRuns.channel, channel),
    orderBy: desc(schema.actorRuns.createdAt),
    limit: 100,
  });
  const out = new Set<string>();
  for (const run of runs) {
    if (ACTIVE.has(run.status)) continue;
    if (since > 0 && new Date(run.createdAt ?? 0).getTime() < since) continue;
    let urls: unknown = [];
    try {
      urls = (JSON.parse(run.params || "{}") as { urls?: unknown }).urls ?? [];
    } catch {
      urls = [];
    }
    if (!Array.isArray(urls)) continue;
    for (const url of urls) {
      const domain = siteDomain(String(url));
      if (domain) out.add(domain);
    }
  }
  return out;
}

/**
 * 逐级补联系方式：本任务里“合格但缺邮箱”的公司，按 联系页 → 领英/Facebook → WhatsApp 一级级走，
 * 每级把一批公司合成一个运行。全部走完仍没邮箱的，记一条「保留，走电话/领英」，不再花钱。
 */
/** 补邮箱最后一步发起后，最多等多久结果（Apify 联系方式、领英、Facebook 一般几分钟） */
export const LOOKUP_SETTLE_MS = 10 * 60_000;
export const lookupSettled = (lastAt: number | undefined, now: number) => now - (lastAt ?? 0) >= LOOKUP_SETTLE_MS;

export async function contactRound(
  c: CampaignRow,
  units: { country: string; buyerType: string }[],
  keywords: string[],
  launched: Set<string>,
  startedAt: number,
  upgradeOnly = false,
  opts: { launch?: Launcher } = {},
) {
  const t = tenant(c.userId);
  /**
   * 海关补域名（第 4 步）不在这里了：它搬到了采集结果入库那一刻（`finalizeRun`），
   * 加上 `runCampaigns` 每 tick 一次的兜底。原来挂在这个函数里，`upgradeOnly`
   * （预算只够写已合格的，先写完再找新公司）为 true 时整段不跑，新进来的海关线索
   * 就永远停在「没有官网」，后面的联系页、找人、个性化正文全都轮不到它。
   */
  if (!upgradeOnly) {
    await recoverWebsiteContacts(t, c, units);
  }
  const apifyReady = providerConfigured() || Boolean(opts.launch);
  /**
   * 服务故障挂起的线索**仍然是 need_contact**（不能冒充「没有邮箱」），所以它们还占着
   * 下面这个 100 条的取件窗口。先把挂起集合读出来，把窗口按挂起条数放宽，
   * 否则积压几十条挂起的任务会把新来的线索挡在窗口外。
   */
  const holds = await readContactHolds(t, c.id);
  const rawJobs = upgradeOnly ? [] : await t.campaignJobs.list({
    where: and(eq(schema.campaignJobs.campaignId, c.id), eq(schema.campaignJobs.status, "need_contact"))!,
    limit: 100 + Math.min(holds.size, 300),
  });
  // Task5：本品牌专用批次成员不参与普通补邮箱（付费/轻量搜索都不做）
  const memberJobs = await tavilyOnlyIds(t as never, rawJobs.map((j) => j.customerId), c.companyId);
  const stagedJobs = rawJobs.filter((j) => !memberJobs.has(j.customerId));
  /**
   * 0106：已经有公共信箱（info@/sales@）但还没找到个人的线索，也要继续补。
   *
   * 以前这里只取 `need_contact`（完全没有邮箱），循环里又写着「有邮箱就跳过」——
   * 于是公共信箱永远补不成个人邮箱。`needsEnrichment()` 里早就写过这条规则，只是没人执行。
   * 只取信还没真正发出去的（草稿/还没写），已发出的信换收件人没有意义；
   * 0109：按用途补全业务/通用/客服地址；高匹配公司在每公司预算内可走付费 actor，
   * 普通合格公司走轻量搜索。查询记录持久化，不受活动流最近 600 条限制。
   */
  const rawUpgrades = await t.atomic((_, tx) =>
    tx
      .select({ lead: schema.customers, score: schema.campaignJobs.score, qualified: schema.campaignJobs.qualified, emailId: schema.campaignJobs.emailId })
      .from(schema.campaignJobs)
      .innerJoin(schema.customers, and(eq(schema.customers.id, schema.campaignJobs.customerId), eq(schema.customers.userId, schema.campaignJobs.userId)))
      .where(
        and(
          eq(schema.campaignJobs.userId, c.userId),
          eq(schema.campaignJobs.campaignId, c.id),
          eq(schema.campaignJobs.qualified, true),
          ne(schema.customers.email, ""),
          inArray(schema.campaignJobs.status, ["drafted", "writing", "need_person", "generation_failed", "write_failed"]),
        )!,
      )
      .limit(400),
  );
  const memberUpgrades = await tavilyOnlyIds(t as never, rawUpgrades.map(({ lead }) => lead.id), c.companyId);
  const stagedUpgrades = rawUpgrades.filter(({ lead }) => !memberUpgrades.has(lead.id));
  let jobs = stagedJobs;
  let upgrades = stagedUpgrades;
  const brand = c.companyId ? await t.companies.get(c.companyId) : undefined;
  if (brand && isDemoFeedBrand(brand) && (jobs.length || upgrades.length)) {
    const ids = [...new Set([...jobs.map(j => j.customerId), ...upgrades.map(({ lead }) => lead.id)])];
    const [leads, sources] = await Promise.all([
      t.customers.list({ where: inArray(schema.customers.id, ids) }),
      t.leadSources.list({ where: and(eq(schema.leadSources.channel, "content"), inArray(schema.leadSources.customerId, ids)),
        orderBy: desc(schema.leadSources.createdAt), limit: Math.min(ids.length * 12, 3500) }),
    ]);
    const scanned = new Map<string, ResearchEvidence[]>();
    for (const row of sources) {
      const evidence = persistedOfficialBuyerEvidence(row);
      if (!evidence) continue;
      const list = scanned.get(row.customerId) || [];
      if (list.length < 12) { list.push(evidence); scanned.set(row.customerId, list); }
    }
    const scope = effectiveProduct(c.product, brand.product);
    const ready = new Set(leads.filter(lead => demofeedResearchAllowsPaidContact(
      demofeedBuyerResearch(scope, lead.website, scanned.get(lead.id) || []),
    )).map(lead => lead.id));
    // Missing proof remains a review/queued case, not "no email" and not a paid request.
    jobs = jobs.filter(j => ready.has(j.customerId));
    upgrades = upgrades.filter(({ lead }) => ready.has(lead.id));
  }
  if (!jobs.length && !upgrades.length) return [] as string[];
  const durableActorMarks = upgrades.length ? await t.leadSources.list({ where: and(eq(schema.leadSources.channel, "contact_actor"), inArray(schema.leadSources.customerId, upgrades.map(({ lead }) => lead.id)))! }) : [];
  const events = await t.campaignEvents.list({
    where: eq(schema.campaignEvents.campaignId, c.id),
    orderBy: desc(schema.campaignEvents.seq),
    limit: 600,
  });
  // 「继续补这批」重开时记过 email_retry：它之前的所有尝试都不算数（不删记录，只是不认），
  // 否则刚退回 need_contact 的那几家会在下一 tick 立刻又被判成「已试过 → 查不到邮箱」。
  const retryAt = events.find((event) => event.type === "email_retry");
  const retrySince = retryAt ? new Date(retryAt.createdAt).getTime() : 0;
  const tried = triedLookups(events.map((event) => ({ type: event.type, payload: payloadOf(event.payload), at: new Date(event.createdAt).getTime() })), Date.now(), retrySince);
  // 每家最近一次补邮箱是什么时候发起的：结果还没回来前不能判“查不到”（0069）
  const lastLookupAt = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "contact_lookup_started") continue;
    const ids = payloadOf(event.payload).leadIds;
    const at = new Date(event.createdAt).getTime();
    for (const id of Array.isArray(ids) ? ids.map(String) : []) lastLookupAt.set(id, Math.max(lastLookupAt.get(id) ?? 0, at));
  }
  const contactsCrawled = await finishedCrawlDomains(c.userId, "contacts", retrySince);
  const contactsDone = (website: string) => contactsCrawled.has(siteDomain(website));
  const providers = searchHealth();
  // 1129：补邮箱只剩 Tavily 一家，hunter 已删除
  const aiOn = providers.tavily;
  const lookupOn = aiOn || apifyReady;
  // 只认「继续补这批」之后的尝试：用户点重开就是要给新一轮机会，不能被旧的三次失败钉死
  const attempts = await readContactAttempts(t, c.id, [...jobs.map((j) => j.customerId), ...upgrades.map(({ lead }) => lead.id)], retrySince);
  for (const [id, previous] of attempts) if (previous.length) tried.aiEmail.add(id);
  const byCountry = new Map<string, NeedContact[]>();
  const aiQueue: NeedContact[] = [];
  const exhausted: { job: (typeof jobs)[number]; lead: NeedContact; failed: boolean }[] = [];
  for (const job of jobs) {
    const lead = await t.customers.get(job.customerId);
    if (!lead) continue;
    // 0109：用途未明确的部门信箱也继续补全，明确采购入口不盲目替换。
    if (!needsRecipientEnrichment(lead.email)) continue;
    const item: NeedContact = { leadId: lead.id, companyName: lead.companyName, website: lead.website, phone: lead.phone, country: lead.country, contactName: lead.contactName, currentEmail: lead.email, lookupKey: contactLookupKey(lead) };
    const unit = units.find((u) => sameCountry(u.country, lead.country)) ?? units[0];
    const mix = resolveChannelMix(c.channels);
    if (lookupOn && contactAttemptAllowed(item.lookupKey!, attempts.get(lead.id) || [])) {
      aiQueue.push(item);
      continue;
    }
    if (!nextLookupStage(item, tried, apifyReady ? mix : [], contactsDone, aiOn, lookupSkipStages())) {
      // 以前最后一步刚发起就判“各渠道都查不到”，采集结果还没回来（0069）：等最后一步发起满 LOOKUP_SETTLE_MS 再判
      if (!lookupSettled(lastLookupAt.get(lead.id), Date.now())) continue;
      const previous = (attempts.get(lead.id) || []).filter((a) => a.key === item.lookupKey);
      /**
       * 看**最近一次**的结果，不是「历史上出现过失败」：
       * 先 429、后来成功空结果，答案已经有了（没有邮箱），不能因为历史里有一条 error
       * 就把它永远吊在「重试中」。反过来，最近一次是故障且次数没用完，就再给一次机会。
       */
      const lastOutcome = previous.at(-1)?.outcome;
      if (lastOutcome === "error" && previous.length < CONTACT_MAX_ATTEMPTS) continue;
      // 已经有公共信箱的不能标 no_email：它本来就能写信，标了反而从可写信队列里消失
      if (lead.email) continue;
      /**
       * 已经挂起过（服务故障重试用尽）就整条跳过：不用每个 tick 重复发事件。
       * 换过地址/姓名/官网（key 变了）、或用户点过「继续补这批」（retrySince 之后）都不算挂起。
       */
      const held = holds.get(lead.id);
      if (held && held.key === item.lookupKey && held.at >= retrySince) continue;
      // `failed` = 这次「没问成」，不是「问过、没有」——两者后面走完全不同的出口
      exhausted.push({ job, lead: item, failed: lastOutcome === "error" });
      continue;
    }
    const key = lead.country || unit?.country || "";
    byCountry.set(key, [...(byCountry.get(key) ?? []), item]);
  }
  // 公共信箱升级：排在「完全没邮箱」的后面，够不着时先保证后者（那些线索不补邮箱就写不了信）
  for (const { lead, score, qualified, emailId } of upgrades) {
    if (!lead.email || !needsRecipientEnrichment(lead.email)) continue;
    const mail = emailId ? await t.emails.get(emailId) : undefined;
    if (emailId && (!mail || mail.status !== "draft" || mail.manualApprovedAt || mail.scheduledAt || mail.deliveryIssue || mail.deletedAt)) continue;
    const lookupKey = contactLookupKey(lead);
    const previous = (attempts.get(lead.id) || []).filter((a) => a.key === lookupKey);
    const paid = paidContactUpgrade(qualified, score, c.scoreThreshold);
    const completed = new Set(durableActorMarks.filter((m) => m.customerId === lead.id && m.runId.startsWith(`contact-actor:${c.id}:`)).map((m) => String(payloadOf(m.evidence).stage)));
    const paidPending = apifyReady && paid && previous.length > 0 && completed.size < 2;
    if (!lookupOn || (!contactAttemptAllowed(lookupKey, previous) && !paidPending)) continue;
    if (jobs.some((j) => j.customerId === lead.id)) continue;
    aiQueue.push({ leadId: lead.id, companyName: lead.companyName, website: lead.website, phone: lead.phone, country: lead.country,
      upgrade: true, contactName: lead.contactName, currentEmail: lead.email, lookupKey, paidUpgrade: paidPending });
  }
  // 第 10 步（2026-11-21 换供应商）：b2bdata → bluesky → Tavily 搜正文 → Hunter domain-search 四档。
  // 前两档是异步 actor（起任务 → 下一轮导入），后两档是原来的同步搜索层，只对前两档都没查到的线索跑。
  //
  // 两个上限在这里卡住（审计结论 #1 / #2）：
  //   ① 业务上限：一批最多 12 家；
  //   ② 预算上限：今日 Hunter credit 剩余、本任务今日剩余——以前完全不受配置约束，
  //      单 tick 就能花 12 credit，把「每轮 5 次」的承诺变成「每 10 秒 12 次」。
  // 被预算削掉的线索**不落标记**，留到下一个 tick 继续，不算「查过了」。
  const emailStarted = 0;
  if (aiQueue.length && Date.now() - startedAt <= ROUND_MS) {
    const want = Math.min(12, aiQueue.length);
    const candidates10 = aiQueue.slice(0, want);

    /**
     * 前两档是异步 actor（b2bdata → bluesky）：这一 tick 只起任务，结果下一轮由 finalizeRun
     * 的 `applyExecContacts` 直接写回客户邮箱。等结果期间**不能**判「查不到」——
     * 刚发起就当失败会白花钱还丢邮箱（和 0069 的 lookupSettled 同一个道理）。
     */
    const marks = {
      exec: new Map<string, { runId: string; at: number }>(),
      sky: new Map<string, { runId: string; at: number }>(),
    };
    for (const event of events) {
      if (event.type !== "contact_lookup_started" && event.type !== "contact_lookup_failed") continue;
      const p = payloadOf(event.payload);
      const bucket = p.stage === "apify_exec" ? marks.exec : p.stage === "apify_sky" ? marks.sky : null;
      if (!bucket) continue;
      const at = new Date(event.createdAt).getTime();
      for (const id of Array.isArray(p.leadIds) ? p.leadIds.map(String) : []) {
        const prev = bucket.get(id);
        if (!prev || at >= prev.at) bucket.set(id, { runId: String(p.runId || ""), at });
      }
    }
    // 活动流会截断；阶段标记另存证据，避免日志翻页或重启后重跑付费 actor。
    const actorMarks = await t.leadSources.list({ where: and(eq(schema.leadSources.channel, "contact_actor"), inArray(schema.leadSources.customerId, candidates10.map((x) => x.leadId)))! });
    // 把仍在活动流里的旧标记补成持久化证据，只补当前这批，不重跑历史采集。
    for (const item of candidates10) {
      for (const [stage, bucket] of [["apify_exec", marks.exec], ["apify_sky", marks.sky]] as const) {
        const mark = bucket.get(item.leadId);
        const key = `contact-actor:${c.id}:${stage}`;
        if (mark && !actorMarks.some((m) => m.customerId === item.leadId && m.runId === key)) {
          await t.leadSources.insert({ id: crypto.randomUUID(), customerId: item.leadId, runId: key, actorId: "", channel: "contact_actor", sourceUrl: "", fields: "[]", confidence: "high", createdAt: new Date(mark.at), evidence: JSON.stringify({ stage, ...mark, restored: true }) });
        }
      }
    }
    for (const mark of actorMarks) {
      if (!mark.runId.startsWith(`contact-actor:${c.id}:`)) continue;
      const p = payloadOf(mark.evidence);
      const bucket = p.stage === "apify_exec" ? marks.exec : p.stage === "apify_sky" ? marks.sky : null;
      bucket?.set(mark.customerId, { runId: String(p.runId || ""), at: Number(p.at || new Date(mark.createdAt).getTime()) });
    }
    const emailRunIds = [...marks.exec.values(), ...marks.sky.values()].map((m) => m.runId).filter(Boolean);
    const emailRuns = emailRunIds.length ? await t.actorRuns.list({ where: inArray(schema.actorRuns.id, emailRunIds), limit: 400 }) : [];
    const settledRuns = new Set(emailRuns.filter((r) => r.finishedAt || !ACTIVE.has(r.status)).map((r) => r.id));

    /**
     * 分流：本地服务型买家（兽医/动物医院、训犬与行为机构）跳过 b2bdata / bluesky 两档。
     *
     * 这两档靠 LinkedIn 档案找人，而这类机构三五个人、没有采购岗，命中率实测为 0
     * （2026-11-27：b2bdata 14 次 + bluesky 22 次运行，补到 0 个邮箱，还占掉 Apify 并发）。
     * 同一批线索走 Tavily 正文 + social 兜底反而有产出。按人计费的两档对它们只花钱不出活。
     *
     * 判定优先用线索自己被判定时的买家类型（lead_assessments），
     * 拿不到才退回任务的全部买家类型 —— 只有全部都是服务型才整体跳过，避免误伤混合任务。
     */
    const serviceOnly = new Set<string>();
    if (candidates10.length) {
      const ownTypes = new Map<string, string>();
      const assessed = await t.leadAssessments.list({
        where: and(eq(schema.leadAssessments.campaignId, c.id), inArray(schema.leadAssessments.customerId, candidates10.map((x) => x.leadId)))!,
        orderBy: desc(schema.leadAssessments.createdAt),
        limit: 800,
      });
      for (const row of assessed) {
        if (ownTypes.has(row.customerId)) continue;
        const first = jsonStringList(row.buyerTypes)[0];
        if (first) ownTypes.set(row.customerId, first);
      }
      const campaignTypes = jsonStringList(c.buyerTypes);
      const allService = campaignTypes.length > 0 && campaignTypes.every(isLocalServiceBuyer);
      for (const item of candidates10) {
        const own = ownTypes.get(item.leadId);
        if (own ? isLocalServiceBuyer(own) : allService) serviceOnly.add(item.leadId);
      }
      if (serviceOnly.size) {
        log.info("[contact] 服务型买家跳过 LinkedIn 两档，直走正文搜索", { campaign: c.id, leads: serviceOnly.size, of: candidates10.length });
      }
    }

    /**
     * 1129：付费追加的两档（neuralverge 按邮箱反查 / blueskyscraper 按域名批量）已下线。
     *
     * 12 步方案里第 10 步只剩「官网公开邮箱 + Tavily」；要花钱找人，交给第 7–9 步
     * （memo23 员工搜索 / profileUrls 按主页换邮箱 / Google 补 /in/），不再在补邮箱这一步
     * 二次付费。候选线索全部直接进下面的 Tavily 批次。
     */
    const syncLeads = candidates10;

    const batch: NeedContact[] = [];
    for (const item of syncLeads) {
      const token = await claimContactSearch(c.userId, c.id, item.leadId, item.lookupKey!, Date.now(), retrySince);
      if (token) batch.push({ ...item, lookupClaim: token });
    }
    let found: Record<string, FoundEmail[]> = {};
    let traces: EmailLookupTrace[] = [];
    /**
     * 逐家的「查询失败」清单（上限/超时/额度/上游）。必须用它来判断结果，
     * **不能**用 `found[id].length === 0` —— 那对「成功但没搜到」和「429」是同一种形状，
     * 后者被当成前者就会把这家误写成「查不到邮箱」。
     */
    let siteFailed: Record<string, { kind: string; message: string }> = {};
    if (batch.length) {
      const context = { tenantId: c.userId, campaignId: c.id, stepId: "step10-ai-email" };
      const sites = (list: NeedContact[]) => list.map((x) => ({ id: x.leadId, website: x.website, companyName: x.companyName, personName: x.contactName || undefined }));
      /**
       * 1129：Hunter 那一档已下线，第 10 步只剩 Tavily。
       *
       * 原来这里是「Tavily 先问 → 没命中的再按额度问一次 Hunter domain-search」。
       * Hunter 全套弃用后，没命中的线索不再二次付费查询，直接按「搜不到」进入后续
       * 官网抓取/人工核查流程。`skip` 里的 "hunter" 也不再需要。
       */
      const tavily = await aiFindEmailsTracked(sites(batch), { context });
      if (tavily.found) found = { ...found, ...tavily.found };
      traces = [...traces, ...tavily.traces];
      siteFailed = { ...siteFailed, ...tavily.failed };
    }
    /**
     * 「这家没问成」的判定：要么 Tavily 明确报了错，要么这一家连一条 trace 都没有
     * （没有官网/域名解析不出来，等于没查）。两种都不能算「查过了、没有」。
     */
    const lookupFailed = (id: string) => Boolean(siteFailed[id]) || !traces.some((tr) => tr.siteId === id);
    {
      let hits = 0;
      for (const item of batch) {
        const list = found?.[item.leadId] ?? [];
        /**
         * 0106：先筛掉不可能用的地址，再比好坏。
         * - `info@www.client076.test` 这种结构不成立的；
         * - 域名属于**另一家公司**的（`info@client081.test` 被写成 PETSSIFIED 的收件箱就是这么来的）。
         */
        const emails = rankEmails(
          list
            .map((h) => h.email)
            .filter((e) => !malformedEmail(e) && (!item.website.trim() || emailBelongsToSite(e, item.website))),
        );
        if (!emails.length) continue;
        hits++;
        const best = list.find((h) => normalizeEmail(h.email) === emails[0]) ?? list[0];
        /**
         * 以前这里是 `if (!lead || lead.email) continue;` —— 只要客户已经有 info@，
         * 花掉的钱换来的个人邮箱就被直接丢掉。现在交给 `applyBetterEmail`：
         * 更好的才换（个人 > 部门 > 公共），并且顺手把还没发出去的草稿收件人和称呼一起改掉。
         */
        const applied = await applyBetterEmail(t, {
          leadId: item.leadId,
          next: emails[0]!,
          campaignId: c.id,
          confidence: best?.confidence,
          provider: best?.provider ? String(best.provider) : "",
          // 本阶段返回的是地址候选，不含同一行的姓名绑定；不能把已知名字套给另一个邮箱。
          expectedAddress: item.currentEmail,
          expectedName: item.contactName,
        });
        if (!applied.changed) continue;
        const lead = await t.customers.get(item.leadId);
        if (!lead) continue;
        await addEvent(c.userId, c.id, "contact_upgraded", {
          leadId: lead.id,
          company: lead.companyName,
          from: applied.from,
          to: applied.to,
          via: best?.provider || "ai_email",
          readdressed: applied.readdressed,
          mailId: applied.mailId,
        });
        // 成本归因：这笔钱换来了哪个客户的可联系邮箱（金额仍以账本为准，这里只做映射）
        await attributeCost({
          tenantId: c.userId,
          campaignId: c.id,
          stepId: "step10-ai-email",
          providerId: best?.provider ? String(best.provider) : "unknown",
          requestId: `${c.id || "chat"}:step10`,
          kind: "email",
          entityId: lead.id,
          country: lead.country || item.country || "",
        });
        await t.leadSources.insert({
          id: crypto.randomUUID(),
          customerId: lead.id,
          runId: `ai-email-${Date.now()}`,
          actorId: best?.provider ? `${best.provider}/email` : "ai/web-search",
          channel: "ai_email",
          sourceUrl: best?.sourceUrl || lead.website,
          evidence: JSON.stringify({
            emails,
            confidence: best?.confidence ?? "",
            sourceUrl: best?.sourceUrl ?? "",
            via: best?.provider === "tavily" ? "Tavily 网页公开邮箱" : "模型联网搜索公开联系邮箱",
          }),
          fields: JSON.stringify(["email"]),
          confidence: best?.confidence === "verified" ? "high" : "medium",
          tags: JSON.stringify(["AI 补邮箱"]),
          createdAt: new Date(),
        });
      }
      /**
       * 标记一定要写在 `found` 判断**之外**：
       * `found === null` 是「12 家全失败」，以前这时候什么都不写 → 下一 tick 从头重放整条付费链。
       * 现在无论成功、部分失败、全失败都留痕，`ok` 说明这一次的结果，`triedLookups` 只把
       * `ok:false` 当成「冷却期内不用再试」（见 lib/env.ts 的 lookupFailTtlMs）。
       */
      if (batch.length) {
        for (const item of batch) {
          const useful = (found[item.leadId] || []).some((h) => betterEmail(h.email, item.currentEmail || "") && (!item.website || emailBelongsToSite(h.email, item.website)));
          await finishContactSearch(t, c.id, item.leadId, item.lookupKey!, item.lookupClaim!, useful ? "found" : lookupFailed(item.leadId) ? "error" : "empty");
        }
        await addEvent(c.userId, c.id, "contact_lookup_started", {
          key: `lookup|ai_email|${batch.map((x) => x.leadId).sort().join(",")}`,
          stage: "ai_email",
          channel: "ai_email",
          leadIds: batch.map((x) => x.leadId),
          count: batch.length,
          hits,
          lookups: batch.map((item) => ({ leadId: item.leadId, key: item.lookupKey, outcome:
            (found[item.leadId] || []).some((h) => betterEmail(h.email, item.currentEmail || "")) ? "found" :
            lookupFailed(item.leadId) ? "error" : "empty" })),
          // 一次都没查到、且所有查询都报错（Tavily 挂了）= ok:false，
          // 让 `triedLookups` 只按冷却期算「试过」，下个 tick 还能再试一次
          ok: hits > 0 || traces.some((tr) => !tr.error),
        });
      }
    }
    // 兜底可见性 + 降级状态（0050）：放在 found 判断之外，因为「两家都挂了」正是要看的情况
    await reportEmailLookup(c, traces);
  }
  for (const { job, lead, failed } of exhausted) {
    /**
     * 服务故障用完了重试：**不能**落 `no_email`。`no_email` 的业务含义是「查过了，这家没有邮箱」，
     * 属于终态（看板上归「合格·查不到邮箱」）；而这里我们根本不知道有没有 —— 平台在限流/超时/报错。
     * 所以保持 `need_contact`（看板归「在补邮箱」），再落一条挂起记录 + 一条说明，
     * 让「明天/人工还能接着查」和「别每个 tick 反复烧钱」同时成立。
     */
    if (failed) {
      await holdContactLookup(t, c.id, lead.leadId, lead.lookupKey!, "service_failure");
      await addEvent(c.userId, c.id, "contact_route", {
        leadId: lead.leadId,
        company: lead.companyName,
        phone: lead.phone,
        outcome: "held",
        reason: "邮箱查询连续遇到服务故障（限流/额度/超时/上游），已挂起待重试：不认定这家没有邮箱，可稍后重跑或点「继续补这批」重开",
      });
      continue;
    }
    await t.campaignJobs.update(job.id, { status: "no_email" });
    await addEvent(c.userId, c.id, "contact_route", {
      leadId: lead.leadId,
      company: lead.companyName,
      phone: lead.phone,
      reason: lead.phone ? "各渠道都没找到邮箱，保留客户，走电话/WhatsApp/领英联系，不写信" : "各渠道都没找到邮箱，保留客户，走领英或官网表单联系，不写信",
    });
  }
  const started: string[] = [];
  if (emailStarted) started.push("ai_email");
  if (!apifyReady) return started;
  for (const [country, leads] of byCountry) {
    const unit = units.find((u) => sameCountry(u.country, country)) ?? units[0];
    const res = await runContactFallback({
      userId: c.userId,
      campaignId: c.id,
      country: country || unit?.country || "",
      leads,
      channels: c.channels,
      buyerType: unit?.buyerType || "",
      keywords,
      tried,
      launched,
      contactsDone,
      startedAt,
    });
    started.push(...res.started);
  }
  return started;
}

/** 每日额度暂停的任务，跨过用户时区零点且额度恢复后自动继续。手动暂停不会被这里拉起。 */
export async function resumeDailyCaps(now = new Date()) {
  const paused = await db.select().from(schema.campaigns).where(eq(schema.campaigns.status, "paused"));
  for (const c of paused) {
    if (c.pauseReason !== "daily_credit_cap" && c.pauseReason !== "daily_mailbox_cap") continue;
    const { decision } = await judge(c, now);
    if (decision.type !== "run") continue;
    const changed = await tenant(c.userId).campaigns.updateWhere(
      and(
        eq(schema.campaigns.id, c.id),
        eq(schema.campaigns.status, "paused"),
        inArray(schema.campaigns.pauseReason, ["daily_credit_cap", "daily_mailbox_cap"]),
      )!,
      { status: "running", pauseReason: "" },
    );
    if (!changed) continue;
    await addEvent(c.userId, c.id, "resumed", { reason: "次日额度已恢复" });
  }
}

export async function runCampaigns(now = new Date(), complete?: typeof completeChat) {
  await resumeDailyCaps(now);
  const active = await db.select().from(schema.campaigns).where(eq(schema.campaigns.status, "running"));
  /**
   * 第 4 步的兜底：海关线索入库那一刻（`finalizeRun`）已经补过一轮域名，这里每 tick
   * 再给每个租户补一批，兜住「入库时 Tavily 抖动 / 那一刻还没配密钥」的漏网线索。
   *
   * 放在任务循环外面，是为了和任务自己的门槛彻底脱钩：预算只够写信、任务刚暂停、
   * 补邮箱车道被 upgradeOnly 关掉，都不影响这一步。函数内部按租户做了并发去重，
   * 多个任务、入库回调同时触发也只会跑一批。
   */
  await Promise.all(
    [...new Set(active.map((c) => c.userId))].map((userId) =>
      fillCustomsWebsites(tenant(userId)).catch((e: unknown) => log.error("fill customs websites failed", e)),
    ),
  );
  // 各用户/各任务同时推进，不轮流排队（10 个任务轮一圈不再要 5 分钟）
  await Promise.all(
    active.map((c) =>
      runOne(c, now, complete).catch((e: unknown) => {
        log.error("campaign tick failed", e);
      }),
    ),
  );
}

/** 剩下的预算还能写几封（固定预算按任务上限，其他按账户余额） */
function budgetLettersLeft(c: CampaignRow, user: { credits: number } | null | undefined, budget: ReturnType<typeof resolveBudget>) {
  return Math.floor(
    spendableCredits({ mode: budget.mode, balance: user?.credits ?? 0, reserveCredits: budget.reserveCredits, capCredits: budget.capCredits, creditsSpent: c.creditsSpent }) /
      CREDIT_PER_LEAD,
  );
}

/**
 * 信写好了却没付上钱（预算用完、任务已结束、余额不够）：撤销这封草稿，删掉“已生成草稿”动态（今日积分按它算），
 * 任务行改回“写信中”，追加预算或充值后下一轮会重写。（0067）
 */
async function dropUnpaidDraft(c: CampaignRow, leadId: string, emailId: string, reason: string) {
  const t = tenant(c.userId);
  if (emailId) {
    // 清掉幂等键：不然重写时会被当成“这个邮箱已写过”
    await t.emails.update(emailId, { status: "cancelled", error: reason.slice(0, 200), idempotencyKey: "" });
    await t.campaignEvents.removeWhere(
      and(eq(schema.campaignEvents.campaignId, c.id), eq(schema.campaignEvents.type, "lead_drafted"), sql`${schema.campaignEvents.payload} like ${`%"emailId":"${emailId}"%`}`)!,
    );
  }
  const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, c.id), eq(schema.campaignJobs.customerId, leadId))!);
  if (job && job.emailId === emailId) await t.campaignJobs.update(job.id, { emailId: "", status: "writing", error: "" });
  await addEvent(c.userId, c.id, "draft_unpaid", { leadId, emailId, reason });
}

/** 这个任务剩下的预算还能写几封、合格等写的和在补邮箱的各几家，算出这一轮要不要找新公司、补邮箱 */
/**
 * 这一轮该把词里的城市换成哪一座。
 *
 * 口径只有一处：`discoveryParams()` 决定每轮的城市（round 0 用整份清单，round>0 取它算出的那一座）。
 * 不能直接拿 `cities`（整份国家清单）去替换 —— 它跨轮不变，等于永远不换城市。
 */
export function searchPlanCities(
  unit: { country: string; buyerType: string },
  keywords: string[],
  round: number,
  cities: string[],
): string[] {
  if (round <= 0) return cities;
  const params = discoveryParams(unit, keywords, ROUND_LEAD_CAP, round, cities);
  const city = String(params?.location ?? "").split(",")[0]!.trim();
  return city ? [city] : cities;
}

/** 搜索词计划的重试冷却：生成失败后别每个 tick 都去烧模型 token。 */
export const SEARCH_PLAN_RETRY_MS = 10 * 60_000;
/**
 * 生成失败最多试几次。用尽之后这个单元就走「关键词 + 国家」的确定性兜底，
 * 不再调模型 —— 冷却只是限速，光有冷却会永远重试下去。
 */
export const SEARCH_PLAN_MAX_ATTEMPTS = 3;

type PlanEvent = { type: string; payload: Record<string, unknown> };

/**
 * 第 2 步「AI 写搜索词」的口径（用户表格 F5/G5）：**每个市场单元只生成一次**，
 * 「该市场单元还没写过搜索词」才触发，不是每轮重写。
 *
 * 旧实现把 `search_plan` 事件按 `round` 匹配，进入下一轮就重新调一次 `aiSearchQueries` ——
 * 同一个单元每轮都烧一遍 token。现在：
 *   ① 复用该单元**任意轮次**最后一次保存的词（跨轮、跨重启都一样）；
 *   ② 城市轮换照旧推进：把计划里的旧城市换成这一轮的城市（只换词里的城市名，
 *      不重新生成），所以新城市的搜索不会因为「只生成一次」而停掉；
 *   ③ 生成失败时记冷却，冷却内不再调模型，交给 `collectUnit` 用「关键词+国家」兜底。
 */
export function searchPlanFor(
  events: PlanEvent[],
  unitId: string,
  cities: string[],
  now = Date.now(),
): { queries?: string[]; cooldownUntil?: number; exhausted?: true; attempts?: number } {
  const plan = events.find((e) => e.type === "search_plan" && e.payload.unitId === unitId && Array.isArray(e.payload.queries) && (e.payload.queries as unknown[]).length);
  if (plan) {
    const queries = (plan.payload.queries as unknown[]).map(String);
    const plannedCities = Array.isArray(plan.payload.cities) ? (plan.payload.cities as unknown[]).map(String).filter(Boolean) : [];
    return { queries: rotatePlannedCities(queries, plannedCities, cities) };
  }
  const failed = events.find((e) => e.type === "search_plan_failed" && e.payload.unitId === unitId);
  if (failed) {
    const at = Number(failed.payload.at ?? 0);
    const attempts = Math.max(1, Number(failed.payload.attempts ?? 1));
    // 试满次数就走确定性兜底（关键词 + 国家），不再调模型；证据留在事件里
    if (attempts >= SEARCH_PLAN_MAX_ATTEMPTS) return { exhausted: true, attempts };
    if (at && now < at + SEARCH_PLAN_RETRY_MS) return { cooldownUntil: at + SEARCH_PLAN_RETRY_MS, attempts };
    return { attempts };
  }
  return { attempts: 0 };
}

/** 计划里的旧城市 → 这一轮的城市（按顺序替换，只动出现过的城市名）。 */
export function rotatePlannedCities(queries: string[], plannedCities: string[], cities: string[]): string[] {
  const next = cities.map((c) => c.trim()).filter(Boolean);
  const planned = plannedCities.map((c) => c.trim()).filter(Boolean);
  if (!next.length || !planned.length) return queries;
  const map = new Map(planned.map((city, i) => [city.toLowerCase(), next[i % next.length]!]));
  if ([...map].every(([from, to]) => from === to.toLowerCase())) return queries;
  // 长名优先：New York 先于 York 命中；再去重，避免同一短语在交替里出现两次
  const ordered = [...new Set(planned)].sort((a, b) => b.length - a.length);
  return queries.map((q) => replaceCityPhrases(q, ordered, map));
}

/** 字母/数字判定：不依赖正则转义，Unicode 字母用「大小写不同」来认 */
function isWordChar(ch: string) {
  if (!ch) return false;
  if (ch >= "0" && ch <= "9") return true;
  return ch.toLowerCase() !== ch.toUpperCase();
}

/**
 * 把文本里的城市名按**完整短语**换成目标城市，一次扫描。
 *
 * 2026-11-29 复核：旧实现只按单个英文单词扫、却拿完整城市名去查表，
 * "New York" / "São Paulo" / "Mexico City" 这类多词城市永远换不掉。
 * 这里逐字符前进：命中最长的完整城市名就整段替换，否则原样抄一个字符 ——
 * 所以替换出来的新城市名不会被再扫一遍（不做链式二次替换），
 * 并且用「前后都不是字母/数字」挡住 Yorkshire 这种同前缀的词。
 */
function replaceCityPhrases(text: string, ordered: string[], map: Map<string, string>): string {
  const lower = text.toLowerCase();
  let out = "";
  let i = 0;
  while (i < text.length) {
    let hit = "";
    for (const city of ordered) {
      if (!lower.startsWith(city.toLowerCase(), i)) continue;
      const before = i > 0 ? text[i - 1]! : "";
      const after = text[i + city.length] ?? "";
      if (!isWordChar(before) && !isWordChar(after)) { hit = city; break; }
    }
    if (hit) {
      out += map.get(hit.toLowerCase()) ?? text.slice(i, i + hit.length);
      i += hit.length;
      continue;
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

export async function backlogFor(
  c: CampaignRow,
  user: { credits: number } | null | undefined,
  budget: ReturnType<typeof resolveBudget>,
) {
  const t = tenant(c.userId);
  const lettersLeft = Math.floor(
    spendableCredits({ mode: budget.mode, balance: user?.credits ?? 0, reserveCredits: budget.reserveCredits, capCredits: budget.capCredits, creditsSpent: c.creditsSpent }) /
      CREDIT_PER_LEAD,
  );
  const jobs = await t.campaignJobs.list({
    where: and(eq(schema.campaignJobs.campaignId, c.id), eq(schema.campaignJobs.qualified, true), eq(schema.campaignJobs.emailId, ""))!,
    limit: 500,
  });
  const people = jobs.length ? await t.customers.list({ where: inArray(schema.customers.id, jobs.map((j) => j.customerId)), limit: 500 }) : [];
  const emailOf = new Map(people.map((p) => [p.id, p.email]));
  /**
   * 挂起的线索不能算「在补邮箱」（2026-11-29 复核）：
   * 它们已经不会自动再查了，却一直被 `backlogPlan` 当成还要花预算的活，
   * 于是 `lettersLeft` 刚好够写的时候会误判「prospect=false」，新发现被停掉；
   * 而详情页/`judge` 早就算成 `email_hold`（closed）—— 同一个任务两套数。
   * 这里必须用**同一个** `readContactHolds()` + `summarizeUnwritten()`，不另写算法。
   */
  const held = new Set((await readContactHolds(t, c.id)).keys());
  const counts = summarizeUnwritten(jobs.map((j) => ({ job: { ...j, held: held.has(j.customerId) }, email: emailOf.get(j.customerId) || "" })));
  return { lettersLeft, waiting: counts.waiting, findingEmail: counts.finding_email, ...backlogPlan({ lettersLeft, waiting: counts.waiting, findingEmail: counts.finding_email }) };
}

async function runOne(c: CampaignRow, now: Date, complete?: typeof completeChat) {
  const startedAt = Date.now();
  const roundLaunched = new Set<string>();
  const { t, user, company, brandError, budget, autonomy, decision } = await judge(c, now);
  if (!company) {
    await pause(c, "missing_company", brandError);
    return;
  }
  if (decision.type === "complete") {
    const changed = await t.campaigns.updateWhere(and(eq(schema.campaigns.id, c.id), eq(schema.campaigns.status, "running"))!, {
      status: "done",
      // 记下结束原因，任务详情里告诉用户为什么“已完成”
      pauseReason: `done:${decision.reason}`,
    });
    if (!changed) return;
    await addEvent(c.userId, c.id, "completed", { reason: decision.reason });
    return;
  }
  if (decision.type === "pause") {
    await pause(c, decision.reason);
    return;
  }

  const goalReached = c.finishOnly || (budget.mode === "goal" && budget.goalQualifiedLeads > 0 && c.qualifiedCount >= budget.goalQualifiedLeads);
  if (goalReached && !c.finishOnly) await t.campaigns.update(c.id, { finishOnly: true });
  const countries = jsonStringList(c.countries);
  const buyerTypes = jsonStringList(c.buyerTypes);
  const units = (await ensureUnits(t, c.id, countries, buyerTypes))
    .filter((u) => u.status !== "skipped")
    .sort((a, b) => (b.boost || 0) - (a.boost || 0));
  if (!units.length) {
    await emitIfChanged(c.userId, c.id, "waiting", { reason: "市场单元都已跳过" });
    return;
  }
  const excluded = [...jsonStringList(c.excludeDomains), ...jsonStringList(c.excluded)];
  const keywords = jsonStringList(c.keywords);
  // 已补到邮箱的本任务客户独立取出，不能被全租户最近 80 条新线索挤掉。
  const jobs = schema.campaignJobs;
  const customers = schema.customers;
  const [recovered, pool] = await Promise.all([
    t.atomic((_, tx) => tx.select({ lead: customers }).from(jobs)
      .innerJoin(customers, and(eq(customers.id, jobs.customerId), eq(customers.userId, jobs.userId)))
      .where(and(eq(jobs.userId, c.userId), eq(jobs.campaignId, c.id), eq(jobs.qualified, true), eq(jobs.emailId, ""),
        inArray(jobs.status, ["no_email", "need_contact"]), eq(customers.stage, "新线索"), ne(customers.email, ""),
        batchMemberExclusion(c.companyId)))
      .orderBy(jobs.createdAt, jobs.id)),
    goalReached
      ? t.customers.list({ where: and(eq(customers.stage, "新线索"), inArray(customers.id, (await t.campaignJobs.list({ where: and(eq(jobs.campaignId, c.id), eq(jobs.qualified, true)) })).map(j => j.customerId)), batchMemberExclusion(c.companyId))! })
      // 未达标阶段才拉全租户的池子。多取一些再过滤：外来线索（名单导入/手工录入）要先自证同类，
      // 不然化妆品、日杂进口商会一直挤进这个任务的评分名额（见 budget.ts 的 outsiderAdmits）。
      /**
       * 0124 / Task5：只排除「**本品牌 + 本批次**」的专用成员，不排除这家客户本身。
       * 同一家公司可能在 A 品牌的专用批次里，同时还在 B 品牌正常跑 —— 全局 flag 会误伤。
       */
      : t.customers.list({
          where: and(eq(customers.stage, "新线索"), batchMemberExclusion(c.companyId))!,
          orderBy: desc(customers.updatedAt),
          limit: 240,
        }),
  ]);
  const recent = goalReached ? pool : pool.filter((lead) => outsiderAdmits(lead, buyerTypes, countries)).slice(0, 80);
  const recoveredIds = new Set(recovered.map(({ lead }) => lead.id));
  const leads = [...recovered.map(({ lead }) => lead), ...recent.filter((lead) => !recoveredIds.has(lead.id))]
    .filter((lead) => !domainExcluded(lead.website, lead.email, excluded));
  // 导入时的分数只是没抓官网前的规则初判，不能据此排除；本任务还没评过的公司都要等正文抓完再正式评分。
  // 没邮箱的公司要等官网正文抓完才评分（先核验再判断），评完合格再逐级补联系方式。
  const crawledContent = await finishedCrawlDomains(c.userId, "content");

  const chosen: { lead: (typeof leads)[number]; unitId: string }[] = [];
  let hasEmptyUnit = false;
  // 背调/写信一次处理一整批（像 sohobot 一轮 10 家同时背调）；节奏只管发信速度，不再一次只评 1 家
  void decision.batch;
  const busy = inflight.get(c.id) ?? new Set<string>();
  inflight.set(c.id, busy);
  const parallel = Math.max(1, Number(process.env.AUTOPILOT_PARALLEL || 10));
  // 0067：同时在写的信不超过剩下的预算能写的封数（上一轮还没写完的也算），不然预算用完时还有一批信在写
  const lettersLeft = Math.min(budgetLettersLeft(c, user, budget), budget.dailyCapCredits > 0
    ? Math.max(0, Math.floor((budget.dailyCapCredits - await campaignCreditsToday(t, c.id, now, user?.timezone)) / CREDIT_PER_LEAD))
    : Infinity);
  const room = Math.max(
    0,
    Math.min(ROUND_LEAD_CAP * 2, ROUND_LEAD_CAP + units.reduce((n, u) => n + Math.max(0, u.boost || 0), 0), parallel - busy.size, lettersLeft - busy.size),
  );
  /**
   * 海关买家跨市场放行。
   *
   * 海关查的是**供应商**，拆出来的是这家供应商的全球买家，天然跨国家。活动的市场计划只配了美国时，
   * 「客户国家 = 市场国」这条规则会把加拿大/墨西哥/欧洲的买家永远挡在背调之外 —— 数据抓到了、
   * 钱也花了，却一条都不会动。所以：有对应市场单元的照常按单元走；没有对应单元的，交给第一个单元
   * （买什么品类由产品和关键词决定，跟「货发到哪个国家」无关）。
   *
   * 只对 customs 生效，别的渠道仍然严格按市场国匹配。
   */
  const customsCrossMarket = (lead: { channel?: string | null }) => String(lead.channel ?? "") === "customs";
  for (const unit of units) {
    const slots = Math.ceil(room / units.length) + Math.max(0, unit.boost || 0);
    let taken = 0;
    for (const item of leads) {
      if (chosen.length >= room || taken >= slots) break;
      if (busy.has(item.id) || chosen.some((x) => x.lead.id === item.id)) continue;
      if (!leadMatchesUnit(item, unit, buyerTypes)) {
        // 有对应市场单元的，等轮到那个单元再处理（这里不放行，避免加拿大买家被塞进美国单元）
        const matchedElsewhere = units.some((u) => leadMatchesUnit(item, u, buyerTypes));
        if (!(customsCrossMarket(item) && unit.id === units[0]!.id && !matchedElsewhere)) continue;
      }
      // 有官网的一律等官网抓完再评分写信（AI 发现时带了邮箱也要等）：只凭一句发现介绍就写信，会把船舶补给这类误判成买家。
      // 抓取一直没结果（启动失败等）超过 15 分钟就放行，避免卡死。
      // Task5：本品牌的 Tavily 专用批次成员不进普通评分/写信（任务记录保留，不删）
      if (await isTavilyOnly(t as never, item.id, c.companyId)) continue;
      const seen = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, c.id), eq(schema.campaignJobs.customerId, item.id))!);
      if (goalReached && seen?.qualified !== true) continue;
      const waitCrawl = !seen?.qualified && item.website
        && stillWaitingCrawl({ crawled: crawledContent.has(siteDomain(item.website)), updatedAt: item.updatedAt });
      if (waitCrawl) continue;
      if (!item.email && !item.website) continue;
      if (!seen && item.qualified === false && !item.website) continue;
      const retryScreen = item.qualified === false && /竞争对手|官网无法核验/.test(item.fitReason || "") && seen?.status === "unqualified" && seen.error !== "rescreened";
      // 之前合格缺邮箱，现在补到邮箱了：重新进来写信
      const contactFound = Boolean(item.email) && (seen?.status === "need_contact" || seen?.status === "no_email");
      // 合格、有邮箱、却还没有信（写信被打断或失败）：拿回来再写，不再当“处理过”永远跳过（0049）
      const resume = shouldResumeWriting(seen, item.email);
      if (seen && !retryScreen && !contactFound && !resume) continue;
      if (item.email && (await addressTaken(c.userId, item.email, company.id))) continue;
      chosen.push({ lead: item, unitId: unit.id });
      taken++;
    }
    if (!taken) hasEmptyUnit = true;
    if (chosen.length >= room) break;
  }

  let wrote = 0;
  let queued = 0;
  let credits = 0;
  let low = 0;
  let screened = 0;
  let qualifiedDrafts = 0;
  let competitorSkips = 0;
  let needContact = 0;
  let stop = false;
  const outcomes: RoundOutcome[] = [];
  // 每家写完立刻记账（按完成顺序串行），不等同批其它家
  const book = async (item: (typeof chosen)[number], draft: Awaited<ReturnType<typeof draftPersonalized>> | null) => {
    // 止损线必须和承诺一致：ROUND_CREDIT_CAP 表示「一轮最多 10 封」，
    // 以前这里写的是 `* 2`（20 封），而日志和界面都按 10 封说（审计结论 #7）。
    if (stop || credits >= ROUND_CREDIT_CAP) return;
    if (draft) screened++;
    const outcome: RoundOutcome | null = draft
      ? { company: item.lead.companyName || item.lead.email || "", score: draft.score, qualified: draft.qualified, reason: draft.reason, wrote: false, needContact: Boolean(draft.needContact) }
      : null;
    if (outcome) outcomes.push(outcome);
    if (draft && /竞争对手/.test(draft.reason)) competitorSkips++;
    if (draft?.needContact) {
      needContact++;
      return;
    }
    // 先找负责人再写（0065）：这一轮不算低分、不扣积分
    if (draft?.needPerson) return;
    if (!draft || draft.skipped) {
      if (draft?.low || draft?.skipped) low++;
      return;
    }
    if (draft.degraded) return;
    qualifiedDrafts++;
    // 0067：先在任务预算里占 10 积分（一条 SQL：任务还在运行、占完不超预算），占到了才扣账户积分。
    // 以前先扣账户再记任务：任务这时已被下一轮判“预算用完”，记不上却已经扣了，50 积分的任务扣了 60。
    // 写信即扣费：包括邮箱待确认（held）的草稿 —— 信已经写出来了，成本已经发生，
    // 不因为「用户还没核对地址」就延后收费，免得有人靠不确认把托管当免费额度用。
    const payment = await t.atomic(async (scoped, tx) => {
      const [live] = await tx.select().from(schema.campaigns).where(and(eq(schema.campaigns.userId, c.userId), eq(schema.campaigns.id, c.id))).for("update");
      if (!live || live.status !== "running") return "ended" as const;
      const [account] = await tx.select().from(schema.users).where(eq(schema.users.id, c.userId)).for("update");
      // 这封首次草稿事件已保存，但尚未扣费，预算检查先扣掉它本身。
      const todayBefore = Math.max(0, await campaignCreditsToday(scoped, c.id, now, account?.timezone) - CREDIT_PER_LEAD);
      const issue = writeBudgetIssue(live, account?.credits ?? 0, todayBefore);
      if (issue) return issue;
      if (!await spendCredits(c.userId, CREDIT_PER_LEAD, "托管写信", tx)) return "insufficient_balance" as const;
      await scoped.campaigns.update(c.id, { creditsSpent: live.creditsSpent + CREDIT_PER_LEAD, failureStreak: 0 });
      return null;
    });
    if (payment) {
      stop = true;
      await dropUnpaidDraft(c, item.lead.id, draft.id, payment === "daily_credit_cap" ? "今日积分上限已到，这封未扣费；明天继续" : "任务预算、余额或状态已变化，这封未扣费，已撤销");
      if (payment === "insufficient_balance" || payment === "daily_credit_cap") await pause(c, payment);
      return;
    }
    credits += CREDIT_PER_LEAD;
    wrote++;
    if (outcome) outcome.wrote = true;
    const draftedJob = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, c.id), eq(schema.campaignJobs.customerId, item.lead.id))!);
    if (draftedJob && item.unitId) await t.campaignJobs.update(draftedJob.id, { unitId: item.unitId });
    const boosted = units.find((u) => u.id === item.unitId);
    if (boosted && boosted.boost > 0) {
      await t.campaignUnits.update(boosted.id, { boost: boosted.boost - 1 });
      boosted.boost -= 1;
    }
    if (draft.held || draft.qualified !== true || draft.low || autonomy !== "send" || !poolIds(c).length) return;
    const live = await t.campaigns.get(c.id);
    if (!live || live.status !== "running" || resolveAutonomy(live) !== "send") return;
    const binding = await resolveCampaignBrand(t, live);
    if (binding.company?.id !== company.id) {
      await pause(live, "missing_company", binding.reason || "任务品牌已变更，请核对草稿");
      return;
    }
    const userZone = resolveUserTimezone((await t.me())?.timezone);
    // 先按今天的余量挑邮箱，再按这个邮箱的发送节奏和收件人当地时间排时间
    const slot = pickSlot(await poolSlots(c.userId, live, now, userZone));
    if (!slot) {
      stop = true;
      await pause(c, "daily_mailbox_cap");
      return;
    }
    const at = await plannedSendAt(c.userId, slot.id, draft.country || item.lead.country, item.lead.timezone, now, normalizePace(live.pace), { preferMorning: true });
    if ((await mailboxUsedToday(c.userId, slot.id, at, userZone)) >= slot.cap) return;
    const row = await t.emails.get(draft.id);
    const block = row ? await outreachQueueBlock(c.userId, row) : "没有草稿";
    if (block) {
      await t.emails.update(draft.id, { campaignId: c.id, error: block.slice(0, 200) });
      return;
    }
    const reservedAt = await enqueueEmail(c.userId, row!, slot.id, draft.country || item.lead.country, item.lead.timezone, now, normalizePace(live.pace), { campaignId: c.id, manualApprovedAt: null });
    const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, c.id), eq(schema.campaignJobs.customerId, item.lead.id))!);
    if (job) await t.campaignJobs.update(job.id, { status: "queued" });
    await addEvent(c.userId, c.id, "email_queued", { leadId: item.lead.id, emailId: draft.id, at: reservedAt.toISOString(), smtpId: slot.id, mailbox: slot.email });
    queued++;
  };
  const tasks = chosen.map((item) => {
    busy.add(item.lead.id);
    return track(
      draftPersonalized(c.userId, item.lead.id, c.id, "autopilot", complete, { threshold: c.scoreThreshold, buyerTypes })
        .catch(async (e: unknown) => {
          log.error("draft failed", e);
          // 记下失败次数：下一轮会重试，失败满 3 次就停下，页面显示“写信失败”
          const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, c.id), eq(schema.campaignJobs.customerId, item.lead.id))!).catch(() => null);
          if (job && job.qualified === true && !job.emailId) {
            await t.campaignJobs.update(job.id, { status: "write_failed", error: failedWriteError(job.error, e instanceof Error ? e.message : String(e)) }).catch(() => {});
          }
          return null;
        })
        .then((draft) => serial(c.id, () => book(item, draft)))
        .catch((e: unknown) => log.error("draft booking failed", e))
        .finally(() => busy.delete(item.lead.id)),
    );
  });
  // 找公司、补邮箱和写信三条线同时跑，谁也不等谁。
  // 但预算只够写已合格的那些时，先把它们写完，不再找新公司（0058：以前追加预算后又去找新公司，“没写信”永远清不完）
  const plan = await backlogFor(c, user, budget);
  if (!plan.prospect) {
    await emitIfChanged(c.userId, c.id, "waiting", { reason: `预算只够写已合格的 ${plan.waiting + plan.findingEmail} 家，先写完它们，暂不找新公司` });
  }
  // 优先给最久没搜的单元机会。加量优先用于同批尚未搜索的单元和上面的背调配额。
  let blockedReason = "";
  const focus = [...units].sort((a, b) =>
    (a.lastProspectedAt?.getTime() ?? 0) - (b.lastProspectedAt?.getTime() ?? 0)
    || b.boost - a.boost || a.id.localeCompare(b.id),
  )[0];
  const prospecting = !goalReached && focus && plan.prospect ? lane(`prospect:${c.id}`, async () => {
    // 在 lane 里推进游标，前一轮仍在跑时多次 tick 不会跳过市场。
    await t.campaignUnits.update(focus.id, { lastProspectedAt: new Date() });
    return prospectRound(c, focus, company, keywords, roundLaunched, startedAt, (reason) => { blockedReason = reason; }, complete);
  }) : Promise.resolve([] as string[]);
  const contacting = lane(`contact:${c.id}`, () => contactRound(c, units, keywords, roundLaunched, startedAt, !plan.contact));
  // 找负责人（0065）：合格有邮箱、等着称呼对方的那几家，LinkedIn → 搜索 一步步找
  const findingPeople = lane(`people:${c.id}`, () => personRound(c.userId, c.id).then(() => [] as string[]));
  await within(Promise.all(tasks), waitMs());

  let roundId = "";
  if (wrote || queued || needContact) {
    const summary = `本轮处理 ${chosen.length} 条线索，写信 ${wrote} 封，排队 ${queued} 封，低分跳过 ${low}，合格缺邮箱待补 ${needContact}，消耗 ${credits} 积分`;
    roundId = crypto.randomUUID();
    await t.campaignRounds.insert({
      id: roundId,
      campaignId: c.id,
      startedAt: now,
      finishedAt: new Date(),
      leads: chosen.length,
      researched: wrote,
      drafted: wrote,
      queued,
      credits,
      outcome: queued ? "queued" : "drafted",
      summary,
    });
  }

  const [prospected, contacted] = await Promise.all([within(prospecting, waitMs()), within(contacting, waitMs()), within(findingPeople, waitMs())]);
  const discovered: string[] = [...(prospected ?? []), ...(contacted ?? [])];
  if (!wrote) {
    await emitIfChanged(c.userId, c.id, "waiting", {
      reason: blockedReason || (hasEmptyUnit ? "暂无可写信的新线索，等待采集结果" : "已有线索都写过或已发过"),
    });
  }
  if (wrote || queued || discovered.length) {
    const priority = chosen
      .map((item) => item.lead)
      .filter((lead) => lead.qualified !== false)
      .map((lead) => lead.companyName)
      .filter(Boolean)
      .slice(0, 3);
    const roundEvents = await t.campaignEvents.list({
      where: and(eq(schema.campaignEvents.campaignId, c.id), gte(schema.campaignEvents.createdAt, new Date(startedAt))),
      limit: 200,
    });
    const payloads = roundEvents.map((event) => ({ type: event.type, payload: payloadOf(event.payload) }));
    const numbers = tallyRound({
      importedResearched: payloads.filter((event) => event.type === "researched").length,
      importedUnqualified: payloads.filter((event) => event.type === "unqualified").length,
      duplicateEvents: payloads.filter((event) => event.type === "duplicate_skipped").length,
      competitorReasons:
        competitorSkips +
        payloads.filter((event) => event.type === "unqualified" && /竞争对手/.test(String(event.payload.reason || ""))).length,
      drafted: wrote,
      queued,
      channelsStarted: discovered,
      screened,
      qualifiedDrafts,
    });
    const stoppedText = Date.now() - startedAt > ROUND_MS ? "本轮时间已到上限" : credits >= ROUND_CREDIT_CAP ? "本轮积分已到上限" : "";
    const plain = plainRoundSummary({
      country: focus?.country || countries[0] || "",
      buyerType: focus?.buyerType || buyerTypes[0] || "",
      discovered:
        Math.max(0, payloads.filter((e) => e.type === "ai_discovered").reduce((n, e) => n + (Array.isArray(e.payload.companies) ? e.payload.companies.length : 0), 0) - numbers.duplicates) +
        (numbers.discovered - numbers.duplicates),
      duplicates: numbers.duplicates,
      outcomes,
      queued,
      credits,
      stopped: stoppedText,
    });
    if (roundId) await t.campaignRounds.update(roundId, { summary: plain });
    await addEvent(c.userId, c.id, "round_summary", {
      country: focus?.country || "",
      buyerType: focus?.buyerType || "",
      plain,
      summary: roundSummaryText({
        country: focus?.country || countries[0] || "",
        buyerType: focus?.buyerType || buyerTypes[0] || "",
        ...numbers,
        credits,
        priority,
        stopped: Date.now() - startedAt > ROUND_MS ? "本轮时间已到上限" : credits >= ROUND_CREDIT_CAP ? "本轮积分已到上限" : "",
      }),
    });
  }

  /* 失败连击：只在「本轮零进展 + 确实有外部失败」时记一次，两个条件缺一不可。
     · 只看“没进展”会误伤正常任务：线索都写完了、在等采集，本来就没进展；
     · 只看“有失败”会让个别域名失败把整个任务拖停。
     连到 FAILURE_LIMIT 时，下一轮 judge() 读到这个数就会按 pause_reason=failure 停掉。
     以前这一列只被清零、从不加一，于是 FAILURE_LIMIT=3 的自动暂停是死代码 —— 额度打满之后
     任务会一直「运行中」空转，谁都看不出来它在白费时间。 */
  let progressed = wrote > 0 || queued > 0 || discovered.length > 0;
  let failureCount = 0;
  let failureKinds: string[] = [];
  if (!progressed) {
    const roundEvents = await t.campaignEvents.list({
      where: and(eq(schema.campaignEvents.campaignId, c.id), gte(schema.campaignEvents.createdAt, new Date(startedAt)),
        inArray(schema.campaignEvents.type, [...FAILURE_EVENTS, "contact_lookup_started"])),
      limit: 200,
    });
    // 补到邮箱也算进展。不然「Hunter 额度挂了、兜底救回来几家」会被判成零进展 + 有失败，
    // 三轮之后把好好的任务停掉 —— 那正是这次要修的毛病换了个地方复发。
    progressed = roundEvents.some((e) => e.type === "contact_lookup_started" && Number(payloadOf(e.payload).hits || 0) > 0);
    const failures = roundEvents.filter((e) => FAILURE_EVENTS.includes(e.type));
    failureCount = failures.length;
    failureKinds = [...new Set(failures.map((e) => e.type))];
  }
  const streak = nextFailureStreak({ current: c.failureStreak, progressed, failures: failureCount });
  if (streak !== c.failureStreak) {
    await t.campaigns.update(c.id, { failureStreak: streak });
    if (streak > 0) {
      await addEvent(c.userId, c.id, "failure_streak", {
        streak,
        limit: FAILURE_LIMIT,
        kinds: failureKinds,
        plain: `这一轮没有任何进展，还失败了 ${failureCount} 次（连续第 ${streak}/${FAILURE_LIMIT} 轮）。到 ${FAILURE_LIMIT} 轮就会自动暂停，不再空转。`,
      });
    }
  }
}
