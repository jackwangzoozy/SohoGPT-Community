import { aiKey } from "@/lib/env";
/**
 * AI 先挑公司（对齐 sohobot 的“AI + 网页搜索发现公司，每家一句介绍”）。
 *   1. aiSearchQueries：按国家、买家类型、我方产品写 5–6 条精准搜索（含城市、本地语言）
 *   2. 谷歌搜索合成一次运行（catalog search 渠道）
 *   3. aiPickCompanies：读搜索结果（标题/网址/摘要），只留真实的目标买家公司，剔除名录、榜单、文章、平台、同行，
 *      每家给一句介绍，再进客户库；后面照常抓官网、评分、补邮箱、写信
 * 模型不可用或输出不合格时返回 null，调用方退回规则抽取。
 *
 * 数据来源（2026-11 起）：找公司/补邮箱/通用搜索全部走 lib/search 的多供应商层
 * （找公司 Exa 公司库、补邮箱 Tavily、通用搜索 Tavily 主 + Exa 兜；Hunter 已于 2026-11-29 停用）。
 * 模型只负责“挑”和“写成中文一句话”，不需要联网能力。
 */
import { FREE_MAIL, hostOf, registrableDomain, sameBrandDomain } from "./leads";
import { completeChat } from "@/lib/ai";
import { businessTerms, buyerObjective, countryEnglish, exaCompanyQuery } from "@/lib/business-terms";
import { log } from "@/lib/logger";
import { MARKETS } from "@/lib/markets";
import { findEmails, searchCompanies, searchWeb, summarizeFallback } from "@/lib/search";
import type { SearchContext } from "@/lib/search";
import type { ContactResult, EmailConfidence, SearchProvider } from "@/lib/search/types";

function json<T>(raw: string): T | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

const timeout = () => AbortSignal.timeout(Number(process.env.AI_JUDGE_TIMEOUT_MS) || 60_000);

/** 国家名 → ISO alpha-2（Hunter 的地点筛选用） */
function isoOf(country?: string, countryEn?: string): string {
  for (const key of [country, countryEn]) {
    const k = (key || "").trim();
    if (!k) continue;
    const hit = MARKETS[k] ?? MARKETS[k.toLowerCase()];
    if (hit?.iso) return hit.iso;
  }
  return "";
}

/** 一次“只做整理、不联网”的模型调用，拿 JSON；失败返回 null（调用方自己降级） */
async function completeJson<T>(system: string, user: unknown, timeoutMs = timeout()): Promise<T | null> {
  if (!aiKey()) return null;
  try {
    const raw = await completeChat(
      [
        { role: "system", content: system },
        { role: "user", content: JSON.stringify(user) },
      ],
      timeoutMs,
    );
    return json<T>(raw);
  } catch {
    return null;
  }
}

/**
 * 把 Exa/Hunter 给的英文简介压成中文一句话（≤30 字）。
 * 模型不可用就退回英文原文截断——宁可有内容，也不要空着。
 */
async function localizeDescriptions(items: { name: string; description: string; city: string; country: string }[]): Promise<string[]> {
  const fallback = items.map((x) => x.description.replace(/\s+/g, " ").slice(0, 60));
  const targets = items.filter((x) => x.description.trim().length > 8).slice(0, 20);
  if (!targets.length) return fallback;
  const parsed = await completeJson<{ summaries?: string[] }>(
    [
      "把每家公司的英文简介压成一句中文（≤30 字），说清它卖什么、服务谁、在哪。",
      "只依据给的简介，不要编造规模、客户、认证。城市/国家已知就带上。",
      '只输出 JSON：{"summaries":["..."]}，顺序与输入 companies 一致。',
    ].join("\n"),
    { companies: targets.map((x) => ({ name: x.name, city: x.city, country: x.country, description: x.description.slice(0, 400) })) },
    AbortSignal.timeout(Number(process.env.AI_DISCOVER_TIMEOUT_MS) || 60_000),
  );
  const list = Array.isArray(parsed?.summaries) ? parsed!.summaries.map((s) => String(s).trim().slice(0, 60)) : [];
  if (list.length !== targets.length) return fallback;
  const out = [...fallback];
  targets.forEach((t, i) => {
    const idx = items.indexOf(t);
    if (idx >= 0 && list[i]) out[idx] = list[i]!;
  });
  return out;
}

export async function aiSearchQueries(input: {
  country: string;
  countryEn: string;
  cities: string[];
  buyerType: string;
  keywords: string[];
  product: string;
  round: number;
  /** 前几轮已经搜过的词，这一轮必须换城市或换说法 */
  used?: string[];
  complete?: typeof completeChat;
}): Promise<string[] | null> {
  if (!aiKey() && !input.complete) return null;
  const run = input.complete ?? completeChat;
  try {
    const raw = await run(
      [
        {
          role: "system",
          content: [
            "你是外贸获客研究员。为“在目标国家找会采购我方产品的公司”写谷歌搜索词。",
            "要求：像采购经理平时那样搜，短而宽（3–6 个词），不要加引号，不要堆很多产品词——加引号和堆词会把结果搜没了。",
            "覆盖不同说法：先按用户给的产品想「这个品类在上游怎么叫」（行业通用叫法、批发环节常说的叫法）+「具体产品怎么叫」+ 买家角色（distributor、wholesale、trading company）。不要照抄用户的中文产品名，也不要假设是哪个行业——换一个品类就要换一套说法。",
            "每条带一个城市或国家；英文为主，可加 1 条当地语言。不要写会搜出榜单/名录/新闻的词（top、best、list、directory、near me）。",
            "used 里是前几轮搜过的词：这一轮每条都要和它们不同（换城市、换说法、换买家角色），不能只改一个词。",
            "只输出 JSON：{\"queries\":[\"...\"]}，5–6 条。",
          ].join("\n"),
        },
        { role: "user", content: JSON.stringify(input, (k, v) => (k === "complete" ? undefined : v)) },
      ],
      timeout(),
    );
    const parsed = json<{ queries?: unknown }>(raw);
    const list = Array.isArray(parsed?.queries) ? parsed!.queries.map(String).map((q) => q.trim()).filter((q) => q.length >= 6 && q.length <= 120) : [];
    const used = new Set((input.used ?? []).map((q) => q.toLowerCase()));
    const fresh = [...new Set(list)].filter((q) => !used.has(q.toLowerCase()));
    return fresh.length ? fresh.slice(0, 6) : null;
  } catch {
    return null;
  }
}

export type SearchHit = { title: string; url: string; description: string; query?: string };
export type PickedCompany = {
  companyName: string;
  website: string;
  summary: string;
  buyerType: string;
  sourceUrl: string;
  /** 这家公司哪来的：exa / hunter；手工或老路径为空 */
  provider?: string;
};

/** 从搜索结果里挑真实的目标公司。一次最多看 40 条。 */
export async function aiPickCompanies(input: {
  hits: SearchHit[];
  country: string;
  buyerType: string;
  product: string;
  complete?: typeof completeChat;
}): Promise<PickedCompany[] | null> {
  if (!input.hits.length) return [];
  if (!aiKey() && !input.complete) return null;
  const run = input.complete ?? completeChat;
  const hits = input.hits.slice(0, 40).map((h, i) => ({ i, title: h.title.slice(0, 160), url: h.url, description: h.description.slice(0, 300) }));
  try {
    const raw = await run(
      [
        {
          role: "system",
          content: [
            "从谷歌搜索结果里挑出“可能采购我方产品的真实公司”的官网。",
            "只留：贸易商、进口商、分销商、批发商、行业供应商、连锁/集团采购等目标买家，且位于或服务目标国家。买家所在的行业按 wantedBuyerType 和 product 判断，不要把别的行业的买家套进来（例如产品是宠物用品时，酒店用品商就不是目标客户）。",
            "剔除：行业名录、榜单、文章、新闻、PDF、B2B 平台/市场、招聘、社交媒体页面；明确自己生产同类产品的工厂（同行）；与我方产品无关的行业。",
            "同一家公司只保留一次，用官网首页网址。companyName 写品牌/公司名，不要写 SEO 标题。summary 用中文一句话（≤30 字）说它做什么、在哪。",
            "只输出 JSON：{\"companies\":[{\"i\":序号,\"companyName\":\"\",\"website\":\"https://...\",\"summary\":\"\",\"buyerType\":\"\"}]}；一个都不合适就输出空数组。",
          ].join("\n"),
        },
        { role: "user", content: JSON.stringify({ country: input.country, wantedBuyerType: input.buyerType, product: input.product, results: hits }) },
      ],
      timeout(),
    );
    const parsed = json<{ companies?: unknown }>(raw);
    if (!parsed || !Array.isArray(parsed.companies)) return null;
    const out: PickedCompany[] = [];
    const seen = new Set<string>();
    for (const item of parsed.companies as Record<string, unknown>[]) {
      const idx = Number(item.i);
      const hit = Number.isInteger(idx) ? hits[idx] : undefined;
      let website = String(item.website || hit?.url || "").trim();
      if (!/^https?:\/\//i.test(website)) website = website ? `https://${website}` : "";
      let host = "";
      try {
        host = new URL(website).hostname.replace(/^www\./, "").toLowerCase();
      } catch {
        continue;
      }
      // 只认搜索结果里真出现过的域名，防止模型编网址
      if (!hits.some((h) => h.url.toLowerCase().includes(host))) continue;
      if (seen.has(host)) continue;
      seen.add(host);
      out.push({
        companyName: String(item.companyName || "").trim().slice(0, 120) || host,
        website: `https://${host}`,
        summary: String(item.summary || "").trim().slice(0, 120),
        buyerType: String(item.buyerType || "").trim().slice(0, 40),
        sourceUrl: hit?.url || website,
      });
    }
    return out;
  } catch {
    return null;
  }
}


/**
 * sohobot 式发现：让模型联网搜索，直接列出 N 家真实目标公司（名称、官网、一句介绍）。
 * 一轮一次调用；已在库里的公司名/域名传进 exclude，避免重复。
 */
type DiscoverInput = {
  country: string;
  countryEn: string;
  cities: string[];
  buyerType: string;
  product: string;
  /** 公司档案的行业（例如「宠物用品」）：品类短语没带行业词时用它补锚点 */
  industry?: string;
  count?: number;
  exclude?: string[];
  round?: number;
  suggestedQueries?: string[];
  /**
   * 记账维度：托管任务调用时传进来，账本才能按任务归集。
   * 不带的话 exa 的 api_usage_ledger.campaign_id 是空串，事后只能看到「这个月花了多少」，
   * 分不出哪个任务找公司花掉的（2026-11-27 那次 34 次 Exa 调用里 32 次没有任务号）。
   */
  campaignId?: string;
  tenantId?: string;
};

/**
 * 上游一次取多少条原始结果再本地筛。
 *
 * 不能拉满 100：Exa Auto Search 是「$7/1k 请求含 10 条结果，超出部分 +$1/1k 条」，
 * 100 条 = $0.007 + 90×$0.001 ≈ $0.097，是基准价的 14 倍；取 30 条约 $0.027，性价比合理。
 * 多出来的部分用来抵消国家/名录/黑名单过滤的损耗（实测沙特查询约 20% 是别国同行）。
 */
function rawResultsFor(count: number) {
  return Math.min(50, Math.max(10, count * 3));
}

/** 域名形状的字符串（hha.com.sa / https://x.com）：这类只用于本地过滤，不传给 Hunter 的 exclude */
const DOMAIN_SHAPE = /^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

/** exclude 里挑出「公司名」给 Hunter 原生剔除（实测它只认公司名，传域名一条都排不掉） */
function companyNamesOf(exclude?: string[]): string[] {
  return (exclude ?? [])
    .map((x) => String(x ?? "").trim())
    .filter((x) => x.length >= 3 && !DOMAIN_SHAPE.test(x))
    .slice(0, 25);
}

/**
 * 新路径（生产默认）：Exa 公司库（主）→ Hunter Discover（兜）。
 * 模型只做两件轻活：把中文业务词译成英文检索词、把英文简介压成中文一句话；不依赖联网能力，所以 DeepSeek 也能用。
 *
 * 两个供应商的输入分开喂，不是把同一句话丢给两家：
 *   Exa    —— 一句「公司画像」，主语是公司本身、地区放句尾（它只有语义检索，没有结构化过滤）
 *   Hunter —— 结构化英文词表 + ISO 国家 + 已知公司名排除（它按「公司名 + 描述」做 OR 匹配，词不对全是噪音）
 */
async function providerDiscoverOnce(input: DiscoverInput): Promise<PickedCompany[] | null> {
  const count = Math.max(3, Math.min(15, input.count ?? 10));
  const known = new Set((input.exclude ?? []).slice(0, 120).map((x) => x.toLowerCase()));
  const cities = input.cities.filter(Boolean).slice(0, 3);

  const countryEn = await countryEnglish(input.countryEn || input.country);
  const terms = await businessTerms({ buyerType: input.buyerType, product: input.product, industry: input.industry });
  // 品类词没有静态表，全靠模型翻：翻不出来会只剩买家角色词，召回会变宽变脏，必须留痕
  if (terms.missing.length) {
    log.warn("[discover] 有中文词没译出来，已跳过（不把中文下推）", { missing: terms.missing, buyerType: input.buyerType, product: input.product });
  }

  const planned = input.suggestedQueries?.filter(Boolean).slice(0, 3).join("; ");
  const outcome = await searchCompanies({
    query: [exaCompanyQuery({ roles: terms.roles, productPhrase: terms.productPhrase, cities, countryEn }), planned].filter(Boolean).join(". "),
    keywords: terms.keywords,
    excludeNames: companyNamesOf(input.exclude),
    count,
    rawCount: rawResultsFor(count),
    countryIso: isoOf(input.country, countryEn),
    country: countryEn || input.country,
    city: cities[0],
    objective: buyerObjective({ productPhrase: terms.productPhrase, countryEn }),
    // 带上任务号：Exa 的账本这一栏以前是空串，分不出是哪个任务找公司花掉的
    context: { campaignId: input.campaignId, tenantId: input.tenantId, stepId: "找公司" },
  });

  const rows = outcome.items
    .filter((c) => c.domain.includes(".") && !known.has(c.domain) && !known.has(c.name.toLowerCase()))
    .slice(0, count);
  if (!rows.length) return outcome.error ? null : [];

  const summaries = await localizeDescriptions(
    rows.map((r) => ({ name: r.name, description: r.description, city: r.city, country: r.country })),
  );
  return rows.map((r, i) => ({
    companyName: r.name,
    website: r.website,
    summary: (summaries[i] || r.city || "").slice(0, 120),
    buyerType: input.buyerType.slice(0, 40),
    sourceUrl: r.sourceUrl,
    provider: r.provider,
  }));
}

export async function aiWebDiscoverOnce(input: DiscoverInput): Promise<PickedCompany[] | null> {
  return providerDiscoverOnce(input);
}

/**
 * 并行版：按城市分 4 路（AI_DISCOVER_LANES）同时搜，每路要一半数量，合并去重。总耗时约等于最慢的一路（实测单路 10 家 ~55 秒）。
 * 没有城市表或只要很少几家时退回单路。
 */
export async function aiWebDiscover(input: Parameters<typeof aiWebDiscoverOnce>[0] & { lanes?: number }): Promise<PickedCompany[] | null> {
  const count = Math.max(3, Math.min(15, input.count ?? 10));
  const lanes = Math.max(1, Math.min(4, input.cities.length, input.lanes ?? Number(process.env.AI_DISCOVER_LANES || 4)));
  if (lanes === 1 || input.cities.length < 2 || count < 6) return aiWebDiscoverOnce({ ...input, count });
  // 4 路并发会同时开始译同一批中文词，先预热一次，后面三路直接命中缓存（否则同一批词会被翻 4 次）
  await Promise.all([
    businessTerms({ buyerType: input.buyerType, product: input.product, industry: input.industry }),
    countryEnglish(input.countryEn || input.country),
  ]);
  const groups: string[][] = Array.from({ length: lanes }, () => []);
  input.cities.forEach((city, i) => groups[i % lanes]!.push(city));
  const per = Math.ceil(count / lanes);
  const results = await Promise.all(groups.map((cities) => aiWebDiscoverOnce({ ...input, cities, count: per })));
  if (results.every((r) => r === null)) return null;
  const seen = new Set<string>();
  const out: PickedCompany[] = [];
  for (const list of results) {
    for (const item of list ?? []) {
    const host = registrableDomain(hostOf(item.website));
      if (seen.has(host)) continue;
      seen.add(host);
      out.push(item);
    }
  }
  return out.slice(0, count);
}



export type FoundEmail = { email: string; confidence: EmailConfidence; provider: string; sourceUrl: string };

async function mapLimit<T, R>(list: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < list.length; i += size) out.push(...(await Promise.all(list.slice(i, i + size).map(fn))));
  return out;
}

/**
 * 一条候选邮箱能不能收（补邮箱/背调共用，导出便于直接测）：
 *   - 免费邮箱（Gmail/Outlook…）必须能证明出处是它自己的官网/社媒/地图，名录上抄来的一律不要；
 *   - 付费域名只收本公司域名、子域，或同品牌不同后缀（archisite.sa ↔ archi-site.test）。
 */
export function keepEmailForDomain(email: string, sourceUrl: string, host: string): boolean {
  const d = String(email).split("@")[1]?.trim().toLowerCase();
  if (!d) return false;
  const base = mainDomain(host);
  if (!base) return false;
  if (FREE_MAIL.has(d)) return ownSource(sourceUrl, base);
  return d === base || d.endsWith(`.${base}`) || sameBrandDomain(d, host);
}

/**
 * 一次补邮箱的“过程记录”：主路怎么了、兜底有没有上场、兜底有没有救回来。
 * 托管据此落「主路失败 / 兜底成功 / 兜底也失败」三种不同的事件——只看 items 是分不出这三种的。
 */
export type EmailLookupTrace = {
  siteId: string;
  companyName: string;
  host: string;
  /** 真正给出邮箱的 provider；空 = 两家都没给 */
  deliveredBy: string;
  /** 主路是谁、兜底是谁（配置决定，事件文案要写清楚） */
  primaryProvider: string;
  fallbackProvider: string;
  primaryFailed: boolean;
  primaryKind: string;
  fallbackUsed: boolean;
  fallbackOk: boolean;
  fallbackKind: string;
  /** 额度用尽的 provider（主路或兜底都算） */
  quotaProviders: string[];
  /** 两家都异常时的中文说明 */
  error: string;
  /** 通过域名校验后真正留下的邮箱数 */
  kept: number;
};

/**
 * 这一家**查询失败**，不是「查无此人」。
 *
 * 为什么必须单独给出来（2026-11-30 Codex 复核）：`found[id] = []` 对「成功但没搜到」
 * 和「429/超时/额度用尽/上游 5xx」是完全一样的形状，调用方只能靠猜。
 * 猜错的代价是把一次平台抖动当成「这家公司没有邮箱」，进而把它写进 `no_email` 终态，
 * 以后再也不查。所以失败的家在这里逐家列出原因，调用方据此落「可重试」而不是「查不到」。
 */
export type SiteLookupFailure = { kind: string; message: string };

/**
 * 新路径（生产默认）：Hunter Email Finder / Domain Search 主，Tavily 定向搜索兜。
 * 返回带 confidence 的邮箱：verified 可以直接自动发信；public_found 必须人工确认。
 */
export async function aiFindEmailsTracked(
  sites: { id: string; website: string; companyName: string; personName?: string }[],
  opts: { context?: SearchContext; skip?: SearchProvider[] } = {},
): Promise<{ found: Record<string, FoundEmail[]> | null; traces: EmailLookupTrace[]; failed: Record<string, SiteLookupFailure> }> {
  if (!sites.length) return { found: {}, traces: [], failed: {} };

  const rows = sites
    .slice(0, 15)
    .map((s) => ({ ...s, host: hostOfUrl(s.website) }))
    .filter((s) => s.host);
  if (!rows.length) return { found: {}, traces: [], failed: {} };

  let failures = 0;
  const traces: EmailLookupTrace[] = [];
  const failed: Record<string, SiteLookupFailure> = {};
  const results = await mapLimit(rows, 4, async (r) => {
    const outcome = await findEmails({
      domain: r.host,
      company: r.companyName,
      personName: r.personName,
      context: opts.context,
      // 降级真的改变路由：Hunter 额度已确认耗尽时，这一次就不再把它排在第一顺位
      skip: opts.skip,
    });
    if (!outcome.items.length && outcome.error) failures++;
    const keep = outcome.items
      .filter((e) => keepEmailForDomain(e.email, e.sourceUrl, r.host))
      .slice(0, 3)
      .map((e) => ({ email: e.email, confidence: e.confidence, provider: String(e.provider), sourceUrl: e.sourceUrl }));
    const s = summarizeFallback(outcome);
    traces.push({
      siteId: r.id,
      companyName: r.companyName,
      host: r.host,
      deliveredBy: String(s.deliveredBy ?? ""),
      primaryProvider: String(s.primaryProvider ?? ""),
      fallbackProvider: String(s.fallbackProvider ?? ""),
      primaryFailed: s.primaryFailed,
      primaryKind: s.primaryKind,
      fallbackUsed: s.fallbackUsed,
      fallbackOk: s.fallbackOk,
      fallbackKind: s.fallbackKind,
      quotaProviders: s.quotaProviders.map(String),
      error: s.error,
      kept: keep.length,
    });
    if (s.error) failed[r.id] = { kind: String(s.primaryKind || s.fallbackKind || ""), message: String(s.error) };
    return [r.id, keep] as const;
  });

  // 全员异常（不是“确实没有”）才返回 null：调用方据此区分「服务挂了」和「真的搜不到」
  if (failures && failures === results.length) return { found: null, traces, failed };
  return { found: Object.fromEntries(results), traces, failed };
}

/** 只要结果、不要过程的老入口 */
export async function aiFindEmailsDetailed(
  sites: { id: string; website: string; companyName: string; personName?: string }[],
): Promise<Record<string, FoundEmail[]> | null> {
  const { found } = await aiFindEmailsTracked(sites);
  return found;
}

/** 兼容旧调用：只要邮箱字符串 */
export async function aiFindEmails(sites: { id: string; website: string; companyName: string }[]): Promise<Record<string, string[]> | null> {
  const detailed = await aiFindEmailsDetailed(sites);
  if (!detailed) return null;
  return Object.fromEntries(Object.entries(detailed).map(([id, list]) => [id, list.map((e) => e.email)]));
}

function hostOfUrl(url: string) {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function ownSource(url: string, base: string) {
  const h = hostOfUrl(url);
  if (!h) return false;
  return (Boolean(base) && (h === base || h.endsWith(`.${base}`))) || /(^|\.)(facebook\.com|fb\.com|linkedin\.com|instagram\.com)$/.test(h) || /(^|\.)google\.[a-z.]+$/.test(h) && /maps/.test(url);
}

/** sa.samplelinen.com → gentelle.com；foo.com.sa → foo.com.sa */
function mainDomain(host: string) {
  const parts = host.split(".");
  const tail2 = parts.slice(-2).join(".");
  if (/^(com|net|org|co|gov|edu)\.[a-z]{2}$/.test(tail2)) return parts.slice(-3).join(".");
  return tail2;
}

export type EnrichPerson = { name: string; title: string; source: string; email?: string };
export type LeadEnrichment = {
  business: string;
  people: EnrichPerson[];
  emails: { email: string; owner: string; source: string; confidence?: EmailConfidence; provider?: string }[];
  /** 页面上公开的电话、WhatsApp（0061：合格的公司都要尽量找到，有没有邮箱都找） */
  phones: string[];
  whatsapp: string[];
  sources: string[];
};

/** 电话号码：留 + 和数字，8–15 位才算 */
export function cleanPhone(raw: string) {
  const s = String(raw || "").trim();
  const digits = s.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return "";
  return `${s.startsWith("+") || s.startsWith("00") ? "+" : ""}${digits.replace(/^00/, "")}`;
}

/** wa.me/966500000001、api.whatsapp.com/send?phone=… 里的号码 */
export function whatsappFromLink(url: string) {
  const m = /wa\.me\/(\+?\d{8,15})|whatsapp\.com\/send\/?\?phone=(\+?\d{8,15})/i.exec(url || "");
  const n = m?.[1] || m?.[2] || "";
  return n ? cleanPhone(n.startsWith("+") ? n : `+${n}`) : "";
}

const DECISION_TITLE = /owner|founder|ceo|chief executive|general manager|\bgm\b|managing director|\bmd\b|president|partner|purchas|procure|buyer|sourcing|supply chain|sales manager|commercial|director/i;

/** 决策人排序：采购 > 老板/总经理 > 销售负责人。 */
export function rankPeople(people: EnrichPerson[]) {
  const rank = (t: string) => (/purchas|procure|buyer|sourcing|supply chain/i.test(t) ? 0 : /owner|founder|ceo|chief executive|general manager|\bgm\b|managing director|president|partner/i.test(t) ? 1 : 2);
  return [...people].filter((p) => p.name && DECISION_TITLE.test(p.title || "")).sort((a, b) => rank(a.title) - rank(b.title));
}


/**
 * 新路径（生产默认）：Exa 找公司 + Tavily 补邮箱 + Tavily 网页摘录，最后让模型把摘录整理成
 * 主营业务和电话/WhatsApp。模型不联网，只用我们给的真实材料，避免编造。
 *
 * 1129：Hunter 弃用后这里不再「顺手找人」——`searchContacts` 已删，决策人交给托管第 7–9 步
 * （memo23 / profileUrls / Google 补 /in/），那三步能直接带邮箱，比这里搜出一堆没邮箱的空人更值。
 */
async function providerEnrichLead(lead: { companyName: string; website: string; country: string }, ctx?: SearchContext): Promise<LeadEnrichment | null> {
  const host = hostOfUrl(lead.website);
  const base = host ? mainDomain(host) : "";

  const [about, contact, mails] = await Promise.all([
    searchWeb({ query: `${lead.companyName} ${host} what they sell products distributors showroom`, count: 4, context: ctx }),
    searchWeb({ query: `${lead.companyName} ${host} contact email phone whatsapp procurement`, count: 4, context: ctx }),
    base ? findEmails({ domain: host, company: lead.companyName }) : Promise.resolve(null),
  ]);

  const people: EnrichPerson[] = [];

  const emails = (mails?.items ?? [])
    .filter((e) => {
      const d = e.email.split("@")[1]!;
      if (FREE_MAIL.has(d)) return ownSource(e.sourceUrl, base);
      if (!base) return false;
      return d === base || d.endsWith(`.${base}`) || sameBrandDomain(d, host);
    })
    .map((e) => ({ email: e.email, owner: "", source: e.sourceUrl, confidence: e.confidence, provider: String(e.provider) }));

  const snippets = [...about.items, ...contact.items]
    .map((s) => `${s.title} (${s.url})\n${s.content.slice(0, 600)}`)
    .join("\n---\n")
    .slice(0, 7000);

  const parsed = snippets
    ? await completeJson<{ business?: string; phones?: unknown; whatsapp?: unknown }>(
        [
          "读下面的网页摘录，整理这家公司的资料。只依据摘录，找不到就留空，绝不编造。",
          '只输出 JSON：{"business":"2-4 句中文：主要卖什么、卖给谁、在哪、规模证据；纺织只是副业要直说","phones":["+..."],"whatsapp":["+..."]}',
          "phones/whatsapp 只写摘录里出现过的号码，必须是国际格式；没有就给空数组。",
        ].join("\n"),
        { company: lead.companyName, website: lead.website, country: lead.country, snippets },
      )
    : null;

  const nums = (v: unknown) =>
    [...new Set((Array.isArray(v) ? v : []).map((n) => whatsappFromLink(String(n)) || cleanPhone(String(n))).filter(Boolean))].slice(0, 4);

  const business = String(parsed?.business || "").trim().slice(0, 1200);
  if (!business && !people.length && !emails.length) return null;

  return {
    business,
    people: rankPeople(people).slice(0, 5),
    emails: emails.slice(0, 6),
    phones: nums(parsed?.phones),
    whatsapp: nums(parsed?.whatsapp),
    sources: [...new Set([...people.map((p) => p.source), ...emails.map((e) => e.source)].filter((s) => /^https?:\/\//.test(s)))].slice(0, 8),
  };
}

/** ctx 用来给 Exa/Tavily 的账本带上任务号（不带的话 campaign_id 是空串，事后分不出是哪个任务花的） */
export function aiEnrichLead(lead: { companyName: string; website: string; country: string }, ctx?: SearchContext): Promise<LeadEnrichment | null> {
  return providerEnrichLead(lead, ctx);
}

/* ---------------- AI 对话：按任意需求联网找公司（0071） ---------------- */
export type FoundCompany = {
  companyName: string;
  website: string;
  city: string;
  type: string;
  summary: string;
  email: string;
  phone: string;
  whatsapp: string;
  contactName: string;
  contactTitle: string;
  sources: string[];
  /** 公司/联系人的来源服务（exa / hunter） */
  provider?: string;
  /** 这个邮箱的可信度；public_found 不能直接自动发信 */
  emailConfidence?: EmailConfidence;
};


/**
 * 新路径（生产默认）：Exa 公司库找公司 → Exa 找人 → Hunter/Tavily 补邮箱 → 模型压中文简介。
 * 电话/WhatsApp 不在这里猜，交给调用方打开官网核实（chat-web-find 的 verifyOnSite）。
 */
async function providerResearchCompanies(input: {
  need: string;
  country: string;
  city?: string;
  segment?: string;
  count?: number;
  exclude?: string[];
}): Promise<FoundCompany[] | null> {
  const count = Math.max(3, Math.min(15, input.count ?? 12));
  const known = new Set((input.exclude ?? []).slice(0, 150).map((x) => x.toLowerCase()));
  const query = [input.segment || input.need, input.city, input.country].filter(Boolean).join(", ");

  const outcome = await searchCompanies({
    query,
    count: Math.min(40, count * 2),
    countryIso: isoOf(input.country),
    country: input.country,
    city: input.city,
    objective: `Find ${count} real operating companies for this request: ${input.need}. Exclude directories, marketplaces, news and job boards.`,
  });
  const rows = outcome.items.filter((c) => c.domain.includes(".") && !known.has(c.domain) && !known.has(c.name.toLowerCase())).slice(0, count);
  if (!rows.length) return outcome.error ? null : [];

  // 1129：决策人不再由这里搜（searchContacts 已删），只补公司资料与邮箱
  const [mailLists, summaries] = await Promise.all([
    mapLimit(rows.slice(0, 10), 4, (r) => findEmails({ domain: r.domain, company: r.name })),
    localizeDescriptions(rows.map((r) => ({ name: r.name, description: r.description, city: r.city, country: r.country }))),
  ]);

  const people: ContactResult[] = [];
  return rows.map((r, i) => {
    const mails = mailLists[i]?.items ?? [];
    const best = mails.find((m) => m.confidence === "verified") ?? mails.find((m) => m.confidence === "accept_all") ?? mails[0];
    const person = people.find((p) => {
      const c = (p.company || "").toLowerCase();
      const n = r.name.toLowerCase();
      return (c && (c.includes(n) || n.includes(c))) || p.headline.toLowerCase().includes(r.domain);
    });
    const sources = [r.sourceUrl, person?.sourceUrl, best?.sourceUrl].filter((x): x is string => Boolean(x));
    return {
      companyName: r.name,
      website: r.website,
      city: r.city || input.city || "",
      type: input.segment || "",
      summary: (summaries[i] || "").slice(0, 120),
      email: best?.email ?? "",
      phone: "",
      whatsapp: "",
      contactName: person?.name ?? "",
      contactTitle: person?.title ?? "",
      sources: [...new Set(sources)].slice(0, 5),
      provider: r.provider,
      emailConfidence: best?.confidence,
    };
  });
}

/**
 * 不限行业：用户说“利雅得的装修公司”“迪拜的酒店布草批发商”都行。
 * 只收能核实的，查不到的字段留空，不编。
 */
export function aiResearchCompanies(input: {
  need: string;
  country: string;
  city?: string;
  segment?: string;
  count?: number;
  exclude?: string[];
}): Promise<FoundCompany[] | null> {
  return providerResearchCompanies(input);
}
