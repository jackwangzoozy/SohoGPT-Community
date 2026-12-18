/**
 * 一个市场单元一轮采集：地图 / 领英 / Facebook，
 * 再对有官网的线索抓联系方式和 about/products 正文，最后核验 WhatsApp。
 * 同一轮相同渠道不重复启动。单渠道失败只跳过，不中断整轮。
 */
import { DECISION_MAKERS, isStepActor } from "@/lib/actors/catalog";
import { executePlan, planCall, planChannel } from "@/lib/actors/runs";
import { CRAWL_CODE_LABEL, SELF_CRAWLER, selfCrawl } from "@/lib/actors/self-crawl";
import { addEvent } from "./events";
import { CREDIT_PER_LEAD } from "./budget";
import {
  contactFallbackCalls,
  enrichmentCalls,
  prospectCalls,
  type NeedContact,
  type ProspectCall,
} from "./prospect";
import { resolveChannelMix } from "@/lib/markets";
import { anchorFor } from "@/lib/business-terms";
import { shouldRememberFailure } from "@/lib/lead-fit";
import { freshSites } from "./prospect";

export const ROUND_MS = 3 * 60 * 1000;
export const ROUND_LEAD_CAP = 10;
/** 每轮最多扣的积分：约 10 封信的量，随每封计价缩放。 */
export const ROUND_CREDIT_CAP = 10 * CREDIT_PER_LEAD;
const ERROR_CHARS = 400;

export type LaunchResult = { ok: boolean; error?: string; runId?: string };
export type Launcher = (userId: string, call: ProspectCall) => Promise<LaunchResult>;

export function launchKey(unit: { country: string; buyerType: string }, call: ProspectCall) {
  const urls = [...(call.params.urls ?? [])].map((u) => u.trim()).filter(Boolean).sort().join(",");
  const phones = [...(call.params.phones ?? [])].map((p) => p.trim()).filter(Boolean).sort().join(",");
  // 海关按产品词轮换：URL/电话都为空，不放词进键的话「pet feeder」和「pet bed」会撞成同一个键，
  // 第二个词永远发不出去。
  const word = call.channel === "customs" ? (call.params.keywords ?? []).join(",").toLowerCase() : "";
  return `${unit.country}|${unit.buyerType}|${call.channel}|${urls}|${phones}${word ? `|q${word}` : ""}${call.round ? `|r${call.round}` : ""}`;
}

/**
 * 海关已经查过哪些产品词（只认真正发起过的运行；失败的也算，避免死循环重试烧钱）。
 * 和 triedLookups / discoveryRoundOf 一样从活动流还原，不额外加表、不加迁移。
 */
export function customsDoneOf(events: { type: string; payload: Record<string, unknown> }[]) {
  const done = new Set<string>();
  for (const event of events) {
    if (event.type !== "prospect_started" && event.type !== "prospect_failed") continue;
    if (String(event.payload.channel || "") !== "customs") continue;
    const word = String(event.payload.query || "").trim().toLowerCase();
    if (word) done.add(word);
  }
  return done;
}

/** 从活动流还原启动键。没有 key 的旧事件只挡住同一国家、买家类型、渠道的发现调用。 */export function keysToRemember(events: { type: string; payload: Record<string, unknown> }[], now = Date.now()) {
  const keys = new Set<string>();
  for (const event of events) {
    if (event.type !== "prospect_started" && event.type !== "prospect_failed") continue;
    const key = eventLaunchKey(event.payload);
    if (!key) continue;
    const urls = key.split("|")[3] || "";
    if (event.type === "prospect_failed") {
      if (urls) continue;
      if (!shouldRememberFailure(event.payload, now)) continue;
    }
    keys.add(key);
  }
  return keys;
}

export function tallyRound(input: {
  importedResearched: number;
  importedUnqualified: number;
  duplicateEvents: number;
  competitorReasons: number;
  drafted: number;
  queued: number;
  channelsStarted: string[];
  screened: number;
  qualifiedDrafts: number;
}) {
  const imported = input.importedResearched + input.importedUnqualified;
  return {
    discovered: imported + input.duplicateEvents,
    duplicates: input.duplicateEvents,
    enriched: input.channelsStarted.filter((ch) => ch === "contacts" || ch === "content").length,
    researched: imported || input.screened,
    qualified: input.importedResearched || input.qualifiedDrafts,
    drafted: input.drafted,
    queued: input.queued,
    competitors: input.competitorReasons,
  };
}

export function eventLaunchKey(payload: Record<string, unknown>) {
  if (typeof payload.key === "string" && payload.key) return payload.key;
  const channel = typeof payload.channel === "string" ? payload.channel : "";
  if (!channel) return "";
  const country = typeof payload.country === "string" ? payload.country : "";
  const buyerType = typeof payload.buyerType === "string" ? payload.buyerType : "";
  return `${country}|${buyerType}|${channel}||`;
}

export async function defaultLaunch(userId: string, call: ProspectCall): Promise<LaunchResult> {
  try {
    // 核验 WhatsApp、找负责人（0065）是固定的单个 actor：直接按 actorId 和 input 发起。
    // 第 10/14/15 步换的三个 actor 同理：它们不在渠道目录里，按渠道编排会换成别的采集器。
    const planned =
      call.channel === "whatsapp" || call.actorId === DECISION_MAKERS.actorId || call.params.purpose === "people" || isStepActor(call.actorId)
        ? await planCall(userId, {
            actorId: call.actorId,
            input: call.input,
            budgetUsd: call.budgetUsd,
            channel: call.channel,
            params: call.params,
          })
        : await planChannel(userId, { channel: call.channel, params: call.params, budgetUsd: call.budgetUsd });
    if (!planned.ok) return { ok: false, error: planned.error };
    const run = await executePlan(userId, planned.data, { origin: "autopilot", waitSecs: 0 });
    if (!run.ok) return { ok: false, error: run.error };
    return { ok: true, runId: run.data.runId };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function roundSummaryText(input: {
  country: string;
  buyerType: string;
  discovered: number;
  duplicates: number;
  enriched: number;
  researched: number;
  qualified: number;
  drafted: number;
  queued: number;
  competitors: number;
  credits: number;
  priority: string[];
  stopped?: string;
}) {
  const head = `本轮 ${input.country}·${input.buyerType}：发现 ${input.discovered}，重复跳过 ${input.duplicates}，富化 ${input.enriched}，背调 ${input.researched}，合格 ${input.qualified}，写信 ${input.drafted}，排队 ${input.queued}，过滤竞争对手 ${input.competitors}，积分 ${input.credits}。`;
  const who = input.priority.length ? `优先跟进：${input.priority.slice(0, 3).join("、")}。` : "优先跟进：无。";
  const stop = input.stopped ? `${input.stopped}。` : "";
  return `${head}${who}${stop}`;
}

export type RoundOutcome = {
  company: string;
  score: number | null;
  qualified: boolean | null;
  reason: string;
  wrote: boolean;
  needContact: boolean;
};

/** 把不合格原因归成几类人话，方便一眼看出这一轮为什么淘汰。 */
export function reasonBucket(reason: string) {
  const r = reason || "";
  if (/竞争对手|同行|自产|自有.*(产线|工厂)|manufactur|factory|mill\b/i.test(r)) return "是同行工厂，不是买家";
  if (/官网.*(无法|打不开|访问|核验|核实)|域名|unreachable|dead site/i.test(r)) return "官网打不开，无法核实";
  if (/不在目标(国|市场)|目标国/.test(r)) return "不在目标国家";
  if (/重复|已开发|已联系|归.*品牌|冷却/.test(r)) return "以前开发过或归其他品牌";
  if (/禁止联系|退订|退信|无效邮箱/.test(r)) return "邮箱无效或禁止联系";
  return "业务和你的产品不匹配";
}

/**
 * 每轮结束给用户看的一段话：找到多少、为什么淘汰（带公司名）、写了几封、先看谁。
 * 只用本轮已知的数字和原因，不调用模型，不花积分。
 */
export function plainRoundSummary(input: {
  country: string;
  buyerType: string;
  discovered: number;
  duplicates: number;
  outcomes: RoundOutcome[];
  queued: number;
  credits: number;
  stopped?: string;
}) {
  const parts: string[] = [];
  const where = [input.country, input.buyerType].filter(Boolean).join(" · ");
  const found = input.discovered
    ? `找到 ${input.discovered} 家新公司${input.duplicates ? `（另有 ${input.duplicates} 家以前开发过，已跳过）` : ""}`
    : input.duplicates
      ? `新找到的 ${input.duplicates} 家都开发过了，已跳过`
      : "";
  const researched = input.outcomes.length;
  const wrote = input.outcomes.filter((o) => o.wrote);
  const needContact = input.outcomes.filter((o) => o.needContact);
  const rejected = input.outcomes.filter((o) => !o.wrote && !o.needContact);
  parts.push(`${where ? `${where}这一轮：` : "这一轮："}${[found, researched ? `背调 ${researched} 家，写好 ${wrote.length} 封信` : ""].filter(Boolean).join("；")}。`);
  if (input.queued) parts.push(`其中 ${input.queued} 封已排队，按对方当地上午发（周末也发）。`);
  else if (wrote.length) parts.push("信在“待确认”里等你看。");
  if (needContact.length) parts.push(`${needContact.length} 家合格但还没找到邮箱，正在补：${needContact.slice(0, 3).map((o) => o.company).join("、")}。`);
  if (rejected.length) {
    const groups = new Map<string, string[]>();
    for (const o of rejected) {
      const key = reasonBucket(o.reason);
      groups.set(key, [...(groups.get(key) ?? []), o.company]);
    }
    const lines = [...groups.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([why, names]) => `${names.length} 家${why}（${names.slice(0, 3).join("、")}${names.length > 3 ? " 等" : ""}）`);
    parts.push(`没写的：${lines.join("；")}。`);
  }
  const best = [...wrote].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 3);
  if (best.length) parts.push(`建议先看：${best.map((o) => (o.score != null ? `${o.company}（${o.score} 分）` : o.company)).join("、")}。`);
  if (input.credits) parts.push(`本轮用了 ${input.credits} 积分。`);
  if (input.stopped) parts.push(`${input.stopped}。`);
  return parts.join("");
}

export async function collectUnit(opts: {
  userId: string;
  campaignId: string;
  unit: { id?: string; country: string; buyerType: string };
  keywords: string[];
  channels?: unknown;
  limit?: number;
  launched: Set<string>;
  sites?: { website: string; email?: string }[];
  recentCrawls?: { domain: string; at: number }[];
  phones?: string[];
  startedAt?: number;
  /** 第几轮发现；上一轮的线索都处理完才往下翻。 */
  round?: number;
  searchQueries?: string[];
  /** 海关已经查过的产品词（小写）。海上数据按词轮换，每词一次。 */
  customsDone?: ReadonlySet<string>;
  /** 这个市场国这轮要翻的城市（任务自己的城市计划）。不传就用静态表。 */
  cities?: string[];
  /** 公司档案的行业（例如「宠物用品」）：海关改用报关品名查询，网页检索补行业锚点。 */
  industry?: string;
  /** 跳过按需发现，保留海关及选择了固定地图的首轮。 */
  skipDiscovery?: boolean;
  keepFirstRoundMaps?: boolean;
  apifyReady?: boolean;
  launch?: Launcher;
  emit?: (type: string, payload: Record<string, unknown>) => Promise<void>;
}) {
  const emit =
    opts.emit ??
    ((type: string, payload: Record<string, unknown>) => addEvent(opts.userId, opts.campaignId, type, payload));
  const launch = opts.launch ?? defaultLaunch;
  const notes: string[] = [];
  const started: string[] = [];
  if (opts.startedAt && Date.now() - opts.startedAt > ROUND_MS) {
    notes.push("本轮时间已到上限，没有继续发起采集。");
    return { notes, started, planned: 0, skipped: 0 };
  }
  const mix = resolveChannelMix(opts.channels);
  // 海关用报关品名而不是营销词（pet bowl 而不是 slow feeder bowl），锚点只在有这个行业时才有
  const anchor = opts.industry ? await anchorFor(opts.industry) : "";
  const discovery =
    prospectCalls(opts.unit, opts.keywords, opts.limit ?? 5, mix, opts.round ?? 0, opts.searchQueries, opts.customsDone, opts.cities, anchor).filter(
      (call) => !opts.skipDiscovery || call.channel === "customs" || (opts.keepFirstRoundMaps && call.channel === "maps" && !call.round),
    );
  const due = freshSites(opts.sites ?? [], opts.recentCrawls ?? []);
  // 逐级查找第一步：发现 + 合并抓正文。联系方式、领英、Facebook、WhatsApp 只在 runContactFallback 里给合格缺邮箱的公司跑。
  const enrich = enrichmentCalls(due, { contacts: false, content: mix.includes("content") });
  const calls: ProspectCall[] = opts.apifyReady === false ? enrich : [...discovery, ...enrich];
  // 抓官网先自己抓（$0、几秒），被挡/太短的再交给 Apify。测试或自定义启动器时不走自建。
  const selfFirst = !opts.launch && process.env.SELF_CRAWL !== "off";
  /** 被「这一轮已经启动过」挡掉的调用数：只有它 > 0 才解释得通「有计划却一个都没发」 */
  let skipped = 0;
  for (const planned of calls) {
    let call = planned;
    if (opts.startedAt && Date.now() - opts.startedAt > ROUND_MS) {
      notes.push("本轮时间已到上限，剩余渠道未启动。");
      break;
    }
    const key = launchKey(opts.unit, call);
    if (opts.launched.has(key)) { skipped++; continue; }
    opts.launched.add(key);
    if (selfFirst && call.channel === "content") {
      const urls = ((call.params as { urls?: unknown }).urls as string[] | undefined) ?? [];
      const self = urls.length ? await selfCrawl(opts.userId, urls).catch(() => null) : null;
      if (self?.done.length) {
        started.push("content");
        notes.push(`${opts.unit.country}/${opts.unit.buyerType}/content 自建抓好 ${self.done.length} 家${self.cached ? `（其中 ${self.cached} 家命中 24 小时缓存）` : ""}`);
        await emit("prospect_started", {
          key,
          channel: "content",
          unitId: opts.unit.id || "",
          country: opts.unit.country,
          buyerType: opts.unit.buyerType,
          round: call.round ?? 0,
          actorId: SELF_CRAWLER,
          budgetUsd: 0,
          runId: self.runId,
          count: self.done.length,
        });
      }
      // 失败原因要能看到：站没了、被挡了、还是 robots 不让抓，处理方式完全不同
      if (self && (self.failed.length || self.dead.length || self.skipped.length)) {
        const spread = Object.entries(self.reasons)
          .reduce<Record<string, number>>((acc, [, code]) => ({ ...acc, [code]: (acc[code] ?? 0) + 1 }), {});
        const detail = Object.entries(spread)
          .map(([code, n]) => `${CRAWL_CODE_LABEL[code as keyof typeof CRAWL_CODE_LABEL] ?? code}×${n}`)
          .join("、");
        notes.push(
          `${opts.unit.country}/${opts.unit.buyerType}/content 自建未抓成 ${self.failed.length + self.dead.length + self.skipped.length} 家：${detail}` +
            (self.cachedFailures ? `（其中 ${self.cachedFailures} 家是上次已判定的结果，没有重抓）` : ""),
        );
      }
      if (self && !self.failed.length) continue;
      if (self) {
        // 自建抓取已经证明静态 HTML 拿不到正文（被挡/太短）：交给平台时要求浏览器渲染，
        // 否则同样的静态引擎再抓一次，结果一定一样，白花钱
        const rest = enrichmentCalls(self.failed.map((website) => ({ website })), { content: true, render: "browser" })[0];
        if (!rest) continue;
        call = { ...rest, round: call.round };
      }
    }
    if (opts.apifyReady === false) continue;
    const result = await launch(opts.userId, call);
    const reason = (result.error || "").slice(0, ERROR_CHARS);
    const keyPayload = {
      key,
      channel: call.channel,
      unitId: opts.unit.id || "",
      country: opts.unit.country,
      buyerType: opts.unit.buyerType,
      round: call.round ?? 0,
      // 海关按词轮换，词要落进活动流，下次才知道哪个词查过了（customsDoneOf 读这个字段）
      ...(call.channel === "customs" ? { query: String(call.input.query ?? "") } : {}),
    };
    if (!result.ok) {
      notes.push(`${opts.unit.country}/${opts.unit.buyerType}/${call.channel} 未采集：${reason || "未启动"}`);
      await emit("prospect_failed", { ...keyPayload, reason: reason || "未启动", at: new Date().toISOString() });
      continue;
    }
    started.push(call.channel);
    notes.push(`${opts.unit.country}/${opts.unit.buyerType}/${call.channel} 已发起采集，下轮使用`);
    await emit("prospect_started", {
      ...keyPayload,
      actorId: call.actorId,
      budgetUsd: call.budgetUsd,
      runId: result.runId || "",
    });
  }
  return { notes, started, planned: calls.length, skipped };
}


/** 从活动流还原每家公司已经走过哪几级补联系方式（只认成功启动的）。 */
/**
 * @param since 水位线（毫秒）：比它更早的尝试记录一律不算「试过」。
 *   用于「继续补这批」——重开一轮时只认重开之后的记录，否则每一家都还是「已试过」，
 *   刚退回去的 no_email 会在下一 tick 立刻又被判成查不到。
 */
export function triedLookups(events: { type: string; payload: Record<string, unknown>; at?: number }[], _now = Date.now(), since = 0) {
  const tried = {
    aiEmail: new Set<string>(),
    contacts: new Set<string>(),
    social: new Set<string>(),
    whatsapp: new Set<string>(),
  };
  for (const event of events) {
    if (event.type !== "contact_lookup_started") continue;
    if (since > 0 && (event.at ?? 0) < since) continue;
    const stage = String(event.payload.stage || "");
    const ids = Array.isArray(event.payload.leadIds) ? event.payload.leadIds.map(String) : [];
    const bucket =
      stage === "ai_email" ? tried.aiEmail : stage === "contacts" ? tried.contacts : stage === "social" ? tried.social : stage === "whatsapp" ? tried.whatsapp : null;
    // 1129：Hunter 那一段（`via === "hunter"` 的独立 bucket）已随 Hunter 删除。
    // 它原来只用来挡「同一 tick 反复给同一家花 credit」，而现在补邮箱只剩 Tavily 一档，
    // 冷却由 `lookupFailTtlMs` 在标记记录里保证，不需要再从活动流里重建这个集合。
    if (bucket) for (const id of ids) bucket.add(id);
  }
  return tried;
}

/**
 * 本轮「补联系方式」里整级不下线的级。
 * hunter 模式把联系方式采集器和 LinkedIn/Facebook 都关了，只剩 WhatsApp；
 * 必须把这两级显式声明为「跳过」，否则瀑布会卡在它们身上（三级要求二级跑过）。
 */
/**
 * 1129：补联系方式的瀑布只剩「Tavily 联网查公开邮箱」一级。
 *
 * 原来还有三级 Apify 采集：联系页抓取（$）、LinkedIn/Facebook 公司搜索、WhatsApp 核验。
 * 按 12 步方案这三类全部下线，`contacts` / `social` 显式声明为「跳过」，
 * 否则瀑布会卡在它们身上（后面几级要求前一级跑过）。
 */
export function lookupSkipStages(): ("contacts" | "social")[] {
  return ["contacts", "social"];
}

/** 某家公司还能往下走哪一级；都走完返回 null。 */
export function nextLookupStage(
  lead: NeedContact,
  tried: ReturnType<typeof triedLookups>,
  mix: string[],
  contactsDone: (website: string) => boolean = () => false,
  ai = false,
  /** 本轮整级不跑的级（现在是恒定的 contacts / social）：不能算成「还没试过」，否则永远走不完 */
  skip: readonly ("contacts" | "social")[] = [],
) {
  // 只剩这一级：模型联网查公开邮箱（Tavily，实测命中率最高）
  if (ai && !tried.aiEmail.has(lead.leadId)) return "ai_email";
  // 下面三级已下线，保留形参只为兼容调用方，阶段 3 清理
  void lead; void mix; void contactsDone; void skip;
  return null;
}

/**
 * 逐级补联系方式：每一级把这批合格缺邮箱的公司合成一个运行，领英/Facebook/WhatsApp 不再对所有线索大面积跑。
 */
export async function runContactFallback(opts: {
  userId: string;
  campaignId: string;
  country: string;
  leads: NeedContact[];
  channels?: unknown;
  buyerType: string;
  keywords: string[];
  tried: ReturnType<typeof triedLookups>;
  launched: Set<string>;
  contactsDone?: (website: string) => boolean;
  startedAt?: number;
  launch?: Launcher;
  emit?: (type: string, payload: Record<string, unknown>) => Promise<void>;
}) {
  const emit =
    opts.emit ??
    ((type: string, payload: Record<string, unknown>) => addEvent(opts.userId, opts.campaignId, type, payload));
  const launch = opts.launch ?? defaultLaunch;
  const mix = resolveChannelMix(opts.channels);
  const started: string[] = [];

  /**
   * 1129：Hunter domain-search 主路已下线。
   *
   * 原来这里先按域名问一次 Hunter（1 credit 拿回最多 10 个邮箱），命中就从 pending 摘掉、
   * 不进 Apify。现在补邮箱只剩「官网公开邮箱 → Tavily」两条免费/低价路，Hunter 不再参与，
   * 线索原样交给下面的兜底计划。
   */
  const pending = opts.leads;

  // hunter 模式下「补联系方式」这两级整体下线：
  //   contacts → 上面已经用 Hunter 补过，自建爬虫也覆盖官网
  //   social   → LinkedIn / Facebook 用的就是我们要砍的那几个
  // WhatsApp 核验保留——Hunter 没有替代能力。
  // 必须用 skipStages 告诉 contactFallbackCalls「这两级不跑」，不能只在结果上 filter：
  // 三级的前置条件是「二级跑过」，二级被过滤掉 → tried.social 永远是空 → WhatsApp 永不触发。
  const skipStages = lookupSkipStages();
  const plan = contactFallbackCalls(pending, opts.tried, {
    mix,
    country: opts.country,
    contactsDone: opts.contactsDone,
    skipStages,
  });
  for (const item of plan) {
    if (opts.startedAt && Date.now() - opts.startedAt > ROUND_MS) break;
    const key = `lookup|${item.stage}|${item.call.channel}|${[...item.leadIds].sort().join(",")}`;
    if (opts.launched.has(key)) continue;
    opts.launched.add(key);
    const result = await launch(opts.userId, item.call);
    const payload = { key, stage: item.stage, channel: item.call.channel, leadIds: item.leadIds, country: opts.country };
    if (!result.ok) {
      await emit("contact_lookup_failed", { ...payload, reason: (result.error || "未启动").slice(0, ERROR_CHARS) });
      continue;
    }
    started.push(item.call.channel);
    await emit("contact_lookup_started", { ...payload, actorId: item.call.actorId, runId: result.runId || "", count: item.leadIds.length });
  }
  return { started };
}


/** 某个市场单元已经发起到第几轮发现（看活动流里成功启动的发现渠道）。 */
export function discoveryRoundOf(events: { type: string; payload: Record<string, unknown> }[], unitId: string) {
  let max = -1;
  for (const event of events) {
    if (event.type !== "prospect_started") continue;
    if (String(event.payload.unitId || "") !== unitId) continue;
    if (!["ai_web", "maps", "search", "linkedin", "facebook"].includes(String(event.payload.channel || ""))) continue;
    const round = Number(event.payload.round ?? 0);
    if (Number.isFinite(round) && round > max) max = round;
  }
  return max;
}
