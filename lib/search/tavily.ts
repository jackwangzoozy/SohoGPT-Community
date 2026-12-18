/**
 * Tavily（https://docs.tavily.com）—— 通用网页搜索（主）、补邮箱（兜底）。
 *
 * 关键区别：Tavily 只是在网页里“搜到”一个邮箱，既不能推断也不能做 SMTP 投递验证，
 * 所以它找到的邮箱统一标 public_found，绝不当作可投递地址，不能直接进自动发信队列。
 */
import { tavilyBase, tavilyKey } from "@/lib/env";
import { countryIso, MARKETS } from "@/lib/markets";
import { FREE_MAIL } from "@/lib/free-mail";
import { jsonRequest, ProviderError } from "./http";
import type { CompanyResult, EmailResult, WebResult } from "./types";

export const tavilyConfigured = () => Boolean(tavilyKey());

type TavilyResult = { title?: string; url?: string; content?: string; raw_content?: string; score?: number };

/**
 * 200 响应的 `results` 必须是数组。缺字段、null、字符串都算**结构不可识别**，
 * 不能 `?? []` 补成空 —— 那会把“契约变了/被网关改了”伪装成“明确没有”，
 * 下游一落 miss 就再也不查了。元素畸形单独计数，全部畸形按“证据不足”处理。
 */
function parseResults(raw: Record<string, unknown>): { ok: true; items: TavilyResult[]; malformed: number } | { ok: false } {
  const list = (raw as { results?: unknown })?.results;
  if (!Array.isArray(list)) return { ok: false };
  const items: TavilyResult[] = [];
  let malformed = 0;
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) { malformed += 1; continue; }
    items.push(item as TavilyResult);
  }
  return { ok: true, items, malformed };
}

async function post(path: string, body: Record<string, unknown>, override?: string): Promise<Record<string, unknown>> {
  const key = String(override || "").trim() || tavilyKey();
  if (!key) throw new ProviderError("tavily", "not_configured", "未配置 TAVILY_API_KEY");
  const raw = await jsonRequest("tavily", `${tavilyBase()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ ...body, api_key: key }),
  });
  const err = (raw as { error?: unknown })?.error;
  if (err) throw new ProviderError("tavily", "invalid_input", `Tavily 拒绝了请求：${String(err).slice(0, 120)}`);
  return (raw ?? {}) as Record<string, unknown>;
}

/** 通用搜索（searchWeb 的主服务） */
export async function tavilySearch(input: {
  query: string;
  count: number;
  includeDomains?: string[];
  depth?: "basic" | "advanced";
  apiKey?: string;
}): Promise<WebResult[]> {
  const body: Record<string, unknown> = {
    query: input.query,
    max_results: Math.max(1, Math.min(20, input.count)),
    search_depth: input.depth ?? "basic",
  };
  if (input.includeDomains?.length) body.include_domains = input.includeDomains.slice(0, 20);

  const raw = await post("/search", body, input.apiKey);
  const results = (raw.results as TavilyResult[] | undefined) ?? [];
  return results
    .map((r) => ({
      title: String(r.title || "").trim().slice(0, 200),
      url: String(r.url || "").trim(),
      content: String(r.content || r.raw_content || "").trim().slice(0, 4000),
      score: typeof r.score === "number" ? r.score : undefined,
      provider: "tavily" as const,
    }))
    .filter((r) => /^https?:\/\//i.test(r.url));
}

/* ---------------- 公司名 → 官网（按官方网页结果取证） ---------------- */

/**
 * 历史兼容：旧实现假设 Tavily 会返回 `https://tavily.com/knowledge/company/…` 的“公司档案”，
 * 正文带固定的 `Website:` / `Headquarters:` 行。
 *
 * **这个假设没有官方文档或真实响应作证**：官方 `/search` 文档的 `results[]` 只有
 * title / url / content / score / raw_content，示例是普通网页（britannica.com/facts/…）。
 * 所以这里只把旧格式当“可能出现的兼容输入”，**不再是唯一入口**；
 * 主路径改成从普通网页结果里找官网首页 + 原文证据（见 `tavilyCompanyCandidate` / `tavilyCompanies`）。
 */
export const TAVILY_KNOWLEDGE_PREFIX = "https://tavily.com/knowledge/company/";

export type CompanyProfile = {
  name: string;
  website: string;
  domain: string;
  location: string;
  linkedin: string;
  sourceUrl: string;
};

/** 补官网的三种结果：找到了 / 请求成功但零结果 / 有结果但没有可核实的证据（不能落 miss） */
export type CompanyCandidateOutcome =
  | { kind: "ok"; profile: CompanyProfile }
  | { kind: "none" }
  | { kind: "unverified"; reason: string };

/** 旧格式档案里的字段行可能写成 `Website: x`、`- **Website**: x`、`## Website: x` 三种 */
function profileField(content: string, label: string) {
  const re = new RegExp(`^[\\s\\-*•>#]*\\**${label}\\**\\s*[:：]\\s*(.+)$`, "im");
  return (re.exec(content)?.[1] ?? "").trim().replace(/^[[<]|[]>]$/g, "").trim();
}

/** 平台站点不当官网：社交、目录、市场、媒体、知识库 */
const NON_COMPANY_HOST = /(^|\.)(linkedin\.com|facebook\.com|instagram\.com|twitter\.com|x\.com|youtube\.com|tiktok\.com|pinterest\.com|wikipedia\.org|wikidata\.org|bloomberg\.com|zoominfo\.com|crunchbase\.com|dnb\.com|apollo\.io|glassdoor\.com|indeed\.com|yelp\.[a-z.]+|yellowpages[a-z.-]*\.[a-z.]+|tripadvisor\.[a-z.]+|alibaba\.com|aliexpress\.com|made-in-china\.com|globalsources\.com|amazon\.[a-z.]+|ebay\.[a-z.]+|etsy\.com|medium\.com|substack\.com|blogspot\.com|wordpress\.com|tumblr\.com|reddit\.com|quora\.com|forbes\.com|reuters\.com|nytimes\.com|bbc\.co\.uk|bbc\.com|cnn\.com|prnewswire\.com|businesswire\.com|globenewswire\.com|thomasnet\.com|kompass\.com|europages\.[a-z.]+)$/i;
/** 主机名里出现这些词，基本是内容站而不是公司官网 */
const CONTENT_HOST = /(?:^|\.)(?:news|blog|article|press|magazine|directory|marketplace)\b|(?:news|blog|press)\./i;

/** "Website: https://www.client065.test/" → client065.test；解析不出来返回空串（旧格式用） */export function domainFromProfile(content: string): string {
  const raw = profileField(content, "Website");
  if (!raw) return "";
  if (!/^https?:\/\//i.test(raw) && !/^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(raw)) return "";
  try {
    const host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, "");
    return host.includes(".") && !NON_COMPANY_HOST.test(host) ? host : "";
  } catch {
    return "";
  }
}

const LEGAL_SUFFIX = /\b(?:llc|l\.l\.c|ltd|limited|inc|incorporated|corp|corporation|co|company|gmbh|sarl|s\.a\.r\.l|bv|b\.v|ag|sa|s\.a|plc|pte|kk|wll|w\.l\.l|est|holdings?)\b\.?/gi;

/** 去掉法律后缀与标点，只留下用于比对的词 */
export function normalizeCompanyName(name: string) {
  return String(name || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(LEGAL_SUFFIX, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function companyNameTokens(name: string) {
  return [...new Set(normalizeCompanyName(name).split(" ").filter((t) => t.length >= 3))];
}

/** 官网首页：根路径，或 /en、/home、/index.html 这类语言/首页别名；再深就是内页，不收 */
function homepageOf(raw: string): { domain: string; site: string; source: string } | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const path = u.pathname.replace(/\/+$/, "");
    if (path && !/^\/(?:[a-z]{2}(?:-[a-z]{2})?|home|homepage|index\.html?|[a-z]{2}\/home)$/i.test(path)) return null;
    const domain = u.hostname.toLowerCase().replace(/^www\./, "");
    if (!domain.includes(".") || NON_COMPANY_HOST.test(domain) || CONTENT_HOST.test(domain)) return null;
    return { domain, site: `${u.protocol}//${domain}`, source: raw };
  } catch {
    return null;
  }
}

/** 企业自述证据：没有这类原文，就不能凭标题断言“这是一家公司” */
const COMPANY_EVIDENCE = /\b(we are|we're|our company|our team|our factory|founded in|established in|since (?:19|20)\d{2}|supplier|suppliers|manufacturer|distributor|importer|exporter|wholesale|trading company|headquartered|contact us|request a quote|about us)\b/i;

/** 列表页/文章标题：即使挂在首页形态的域名上，也不是公司 */
const LIST_TITLE = /^(?:best|top|how|what|why|when|guide|list of|\d+\s+(?:best|top))\b/i;

/** 名称证据：查询词里“有辨识度”的词必须全部命中；通用词（Trading/International/Supplies…）不算身份 */
const GENERIC_COMPANY_WORDS = new Set([
  "trading", "trade", "international", "intl", "supplies", "supply", "supplier", "suppliers", "global", "group",
  "industries", "industry", "enterprise", "enterprises", "import", "imports", "export", "exports", "importer",
  "exporter", "general", "national", "united", "brothers", "sons", "holding", "holdings", "wholesale",
  "distribution", "distributor", "distributors", "company", "companies", "solutions", "services", "products",
  "materials", "equipment", "machinery", "technology", "systems", "agency", "associates", "limited", "llc",
]);

function nameMatched(text: string, tokens: string[], domain: string) {
  if (!tokens.length) return false;
  const hay = text.toLowerCase();
  const host = domain.replace(/[^a-z0-9]/g, "");
  const hit = (t: string) => containsWord(hay, t) || host.includes(t.replace(/[^a-z0-9]/g, ""));
  const distinctive = tokens.filter((t) => !GENERIC_COMPANY_WORDS.has(t));
  if (distinctive.length) return distinctive.every(hit); // 有辨识度的词一个都不能少
  return tokens.filter(hit).length >= Math.min(2, tokens.length); // 全是通用词：只能靠数量
}

/** ISO → 英文国名（Intl 自带数据，不手抄表）；用于把 US/QA 这类代码翻成可核验的国名 */
const ISO_REGIONS = "AD AE AF AG AL AM AO AR AT AU AZ BA BB BD BE BF BG BH BI BJ BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CL CM CN CO CR CU CV CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FR GA GB GD GE GH GM GN GQ GR GT GW GY HN HR HT HU ID IE IL IN IQ IR IS IT JM JO JP KE KG KH KI KM KN KP KR KW KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MR MT MU MV MW MX MY MZ NA NE NG NI NL NO NP NR NZ OM PA PE PG PH PK PL PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SY SZ TD TG TH TJ TL TM TN TO TR TT TV TZ UA UG US UY UZ VA VC VE VN VU WS YE ZA ZM ZW".split(" ");
const REGION_NAMES: Map<string, string> = (() => {
  try {
    const display = new Intl.DisplayNames(["en"], { type: "region" });
    const map = new Map<string, string>();
    for (const code of ISO_REGIONS) {
      const name = display.of(code);
      if (name && name !== code) map.set(code, name);
    }
    return map;
  } catch {
    return new Map();
  }
})();
/** 用于“反证”的国家名单：Intl 全量 + MARKETS；只做 mismatch 判断，不要求调用方维护 */
const ALL_COUNTRY_NAMES = [...new Set([...REGION_NAMES.values(), ...Object.values(MARKETS).map((m) => m.en)])]
  .map((n) => n.toLowerCase())
  .filter((n) => n.length > 3);

/** 带词边界的包含判断：`us` 不能命中 `Contact us` 之外的 `industry`，`in` 也不能命中 `India` 以外的东西 */
function containsWord(hay: string, phrase: string) {
  const p = phrase.toLowerCase();
  if (!p) return false;
  let i = hay.indexOf(p);
  while (i !== -1) {
    const before = i === 0 ? " " : hay[i - 1]!;
    const after = hay[i + p.length] ?? " ";
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    i = hay.indexOf(p, i + 1);
  }
  return false;
}

/** 目标国家的可核验写法：ISO → 英文全名；本地名（美国）→ 英文全名；本身是全称则原样 */
function countryAliases(want: string): string[] {
  const w = want.trim();
  if (!w) return [];
  const out = new Set<string>();
  if (/^[a-z]{2}$/i.test(w)) {
    const name = REGION_NAMES.get(w.toUpperCase());
    if (name) out.add(name);
  }
  if (MARKETS[w]) out.add(MARKETS[w].en);
  if (w.length > 3) out.add(w);
  return [...out];
}

/**
 * 地区核对：明确提到目标国 → match；只提到**别的国家** → mismatch；都没提 → unknown。
 * 关键：两字母代码先翻成国名，再按词边界比对 —— 绝不拿 `us`/`in` 这种子串当国家证据。
 */
function regionVerdict(text: string, country?: string): "match" | "mismatch" | "unknown" {
  const want = String(country || "").trim();
  if (!want) return "unknown";
  const hay = text.toLowerCase();
  const aliases = countryAliases(want).map((a) => a.toLowerCase());
  if (aliases.some((a) => containsWord(hay, a))) return "match";
  const other = ALL_COUNTRY_NAMES.find((n) => !aliases.includes(n) && containsWord(hay, n));
  return other ? "mismatch" : "unknown";
}

function profileFromLegacy(content: string, sourceUrl: string, fallbackName: string): CompanyProfile | null {
  const domain = domainFromProfile(content);
  if (!domain) return null;
  const title = /^#{1,6}\s+(.+)$/m.exec(content)?.[1]?.trim() || fallbackName;
  return {
    name: title.slice(0, 160),
    website: `https://${domain}`,
    domain,
    location: profileField(content, "Headquarters").slice(0, 120),
    linkedin: profileField(content, "LinkedIn").slice(0, 200),
    sourceUrl,
  };
}

/**
 * 按公司名 + 地区核实官网候选。**普通网页结果**是主路径：
 *   - 只收首页形态的 URL（根路径或 /en、/home 这类别名），文章/内页/目录/社交都不收；
 *   - 公司名的主要词要能在标题、正文或域名里命中；
 *   - 地区：明确提到别国 → 拒绝；提到目标国 → 采用；都没提 → 接受但不冒充有地区；
 *   - 域名只从结果 URL 的 origin 取，**绝不按公司名拼域名**。
 * 零结果是 `none`（明确没有）；有结果但都不合格是 `unverified`（证据不足，调用方不能落永久 miss）。
 */
export async function tavilyCompanyCandidate(input: { companyName: string; country?: string; apiKey?: string }): Promise<CompanyCandidateOutcome> {
  const name = String(input.companyName || "").trim().replace(/\s+/g, " ");
  const tokens = companyNameTokens(name);
  if (name.length < 2 || !tokens.length) return { kind: "unverified", reason: "公司名无法用于核对（过短或无有效英文词）" };
  const query = [name, input.country, "official website"].filter(Boolean).join(" ");
  const raw = await post("/search", { query, max_results: 5, search_depth: "basic" }, input.apiKey);
  const parsed = parseResults(raw);
  if (!parsed.ok) throw new ProviderError("tavily", "upstream", "搜索接口返回了无法识别的结构（没有 results 数组），不能当成“确实没有”");
  if (!parsed.items.length) {
    // 只有“合法空数组”才是 none；元素全畸形说明响应结构变了，按证据不足处理
    return parsed.malformed ? { kind: "unverified", reason: "响应结构异常（results 元素无法识别）" } : { kind: "none" };
  }
  const results = parsed.items;

  let sawMismatch = "";
  for (const r of results) {
    const url = String(r.url || "").trim();
    const title = String(r.title || "");
    const content = String(r.content || r.raw_content || "");
    const text = `${title}\n${content}`;

    // 旧格式（未经验证）：先按档案解析，再按同样的公司名/地区规则复核，不能“见到档案就采信”
    if (url.startsWith(TAVILY_KNOWLEDGE_PREFIX)) {
      const profile = profileFromLegacy(content, url, name);
      if (!profile || !nameMatched(`${profile.name} ${profile.location}`, tokens, profile.domain)) continue;
      const verdict = regionVerdict(`${profile.name} ${profile.location}`, input.country);
      if (verdict === "mismatch") { sawMismatch ||= title; continue; }
      return { kind: "ok", profile };
    }

    const site = homepageOf(url);
    if (!site || LIST_TITLE.test(title)) continue;
    if (!nameMatched(text, tokens, site.domain)) continue;
    const verdict = regionVerdict(text, input.country);
    if (verdict === "mismatch") { sawMismatch ||= title; continue; }
    return {
      kind: "ok",
      profile: {
        name: (title.replace(/\s*[|–—-]\s*.*$/i, "").trim() || site.domain.split(".")[0]!).slice(0, 160),
        website: site.site,
        domain: site.domain,
        location: (profileField(content, "Headquarters") || "").slice(0, 120),
        linkedin: (profileField(content, "LinkedIn") || "").slice(0, 200),
        sourceUrl: site.source,
      },
    };
  }
  return { kind: "unverified", reason: sawMismatch ? `候选页地区与「${input.country}」不符` : "结果里没有可核实的官网证据" };
}

/**
 * 兼容旧签名：0122 的 `lookupCompanyWebsite` 仍可调用。找不到/证据不足都返回 null；
 * 需要区分“明确没有”和“证据不足”的调用方请用 `tavilyCompanyCandidate`（或 `searchCompanyWebsite`）。
 */
export async function tavilyCompanyWebsite(companyName: string, hint = "", apiKey?: string): Promise<CompanyProfile | null> {
  const outcome = await tavilyCompanyCandidate({ companyName, country: hint, apiKey });
  return outcome.kind === "ok" ? outcome.profile : null;
}

/**
 * 找公司兜底（12 步第 1 步：Exa 公司库不可用时）。
 *
 * 按官方文档的普通网页结果取证：
 *   - 只收首页形态、非目录/社交/媒体/市场的站点；
 *   - 正文必须有企业自述证据（supplier / manufacturer / we are / founded in …），
 *     否则一个博客列表页也能叫“公司”；
 *   - 同域名只出一条；地区明确不符的丢掉；认不出地区就留空（交给 findCompanies 的 keepCountry 口径）。
 * 旧格式档案仍可作为输入（历史兼容），但不是唯一通道。
 */
export async function tavilyCompanies(input: { query: string; count: number; apiKey?: string; country?: string }): Promise<CompanyResult[]> {
  const raw = await post("/search", {
    query: `${input.query} supplier company official website`,
    max_results: Math.max(5, Math.min(20, input.count * 4)),
    search_depth: "basic",
  }, input.apiKey);
  const parsed = parseResults(raw);
  if (!parsed.ok) throw new ProviderError("tavily", "upstream", "搜索接口返回了无法识别的结构（没有 results 数组），不能当成“确实没有”");
  if (!parsed.items.length && parsed.malformed) throw new ProviderError("tavily", "upstream", "搜索响应结构异常（results 元素无法识别）");
  const results = parsed.items;
  const out: CompanyResult[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    const url = String(r.url || "").trim();
    const title = String(r.title || "");
    const content = String(r.content || r.raw_content || "");

    if (url.startsWith(TAVILY_KNOWLEDGE_PREFIX)) {
      const profile = profileFromLegacy(content, url, title);
      if (!profile || seen.has(profile.domain)) continue;
      const verdict = regionVerdict(`${profile.name} ${profile.location}`, input.country);
      if (verdict === "mismatch") continue;
      seen.add(profile.domain);
      // 旧档案自带总部，能解析出国家就用它；调用方给了目标国且命中时以目标国为准
      const tail = profile.location.split(",").map((s) => s.trim()).filter(Boolean).pop() || "";
      const hqIso = tail.length > 2 ? countryIso(tail) : "";
      out.push({
        name: profile.name.slice(0, 120),
        website: profile.website,
        domain: profile.domain,
        city: profile.location.slice(0, 60),
        country: verdict === "match" && input.country ? countryIso(String(input.country)) : hqIso,
        description: content.replace(/^#{1,6}\s+.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 600),
        provider: "tavily",
        sourceUrl: url,
      });
      if (out.length >= input.count) break;
      continue;
    }

    const site = homepageOf(url);
    if (!site || seen.has(site.domain) || LIST_TITLE.test(title)) continue;
    if (!COMPANY_EVIDENCE.test(content)) continue;
    if (regionVerdict(`${title}\n${content}`, input.country) === "mismatch") continue;
    seen.add(site.domain);
    out.push({
      name: (title.replace(/\s*[|–—-]\s*.*$/i, "").trim() || site.domain.split(".")[0]!).slice(0, 120),
      website: site.site,
      domain: site.domain,
      city: "",
      country: regionVerdict(`${title}\n${content}`, input.country) === "match" ? countryIso(String(input.country)) : "",
      description: content.replace(/\s+/g, " ").trim().slice(0, 600),
      provider: "tavily",
      sourceUrl: url,
    });
    if (out.length >= input.count) break;
  }
  return out;
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;const NOISE = /(?:\.png|\.jpg|\.jpeg|\.gif|\.webp|\.svg|\.css|\.js)$|^(?:example|test|user|name|email|your|info@sentry|no-?reply)@|sentry\.io|wixpress\.com|godaddy\.com|cloudflare\.com|sentry-next|schema\.org|w3\.org/i;

function isOwnSource(url: string, domain: string) {
  try {
    const h = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
    if (h === domain || h.endsWith(`.${domain}`)) return true;
    return /(^|\.)(facebook\.com|linkedin\.com|instagram\.com|business\.google\.com)$/.test(h);
  } catch {
    return false;
  }
}

/**
 * 补邮箱兜底：按域名/公司名做定向搜索，从结果页正文里扒公开邮箱。
 * 只认“这个邮箱属于目标域名”或“免费邮箱出现在该公司自己的页面/社媒上”，其余丢掉。
 */
export async function tavilyFindEmails(input: {
  domain?: string;
  company: string;
  personName?: string;
  count?: number;
  apiKey?: string;
}): Promise<EmailResult[]> {
  const domain = (input.domain || "").replace(/^www\./, "").toLowerCase();
  const queries = [
    input.personName && domain ? { query: `"${input.personName.replace(/"/g, "")}" "${domain}" email`, includeDomains: [domain] } : null,
    domain ? { query: `"${domain}" contact email address`, includeDomains: [domain] } : null,
    domain ? { query: `${input.company} official website contact email procurement`, includeDomains: [domain] } : null,
    { query: `${input.company}${domain ? ` ${domain}` : ""} email contact purchasing manager`, includeDomains: undefined },
  ].filter(Boolean) as { query: string; includeDomains?: string[] }[];

  const hits: { email: string; url: string }[] = [];
  let completed = 0;
  let lastFailure: unknown;
  for (const q of queries) {
    try {
      const results = await tavilySearch({ query: q.query, count: input.count ?? 5, includeDomains: q.includeDomains, apiKey: input.apiKey });
      completed++;
      for (const r of results) {
        const blob = `${r.title}\n${r.content}`;
        for (const m of blob.match(EMAIL_RE) ?? []) {
          hits.push({ email: m.toLowerCase().replace(/[.,;:]+$/, ""), url: r.url });
        }
      }
    } catch (e) {
      // 单条查询失败不致命：其它查询有结果就还能用；全失败时由上层兜底记录异常
      if (!(e instanceof ProviderError)) throw e;
      lastFailure = e;
    }
    if (hits.length) break;
  }
  if (!completed && lastFailure) throw lastFailure;

  const seen = new Map<string, EmailResult>();
  for (const h of hits) {
    if (NOISE.test(h.email)) continue;
    const d = h.email.split("@")[1] ?? "";
    if (!d) continue;
    const own = domain ? d === domain || d.endsWith(`.${domain}`) : false;
    const social = isOwnSource(h.url, domain || d);
    if (!own && !(FREE_MAIL.has(d) && social)) continue;
    if (seen.has(h.email)) continue;
    seen.set(h.email, {
      email: h.email,
      confidence: "public_found",
      provider: "tavily",
      sourceUrl: h.url,
    });
  }
  // 自家域名的排在前面，免费邮箱往后放
  return [...seen.values()].sort((a, b) => {
    const ownA = domain && a.email.endsWith(`@${domain}`) ? 0 : 1;
    const ownB = domain && b.email.endsWith(`@${domain}`) ? 0 : 1;
    return ownA - ownB;
  });
}
