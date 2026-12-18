import { channelById, DECISION_MAKERS, estimateUsd, PEOPLE_COMPANIES_PER_RUN, PEOPLE_SEARCH, publicUrlError, WHATSAPP_VERIFY, type ChannelParams } from "@/lib/actors/catalog";
import { actorLimits, clampCallBudget } from "@/lib/actors/budget";
import { countryIso, countryLocation, MARKET_CITIES, resolveChannelMix, type MixChannel } from "@/lib/markets";
import { brandName, expandTerms, propertyUrl } from "@/lib/lead-fit";
import { hostOf, registrableDomain } from "@/lib/actors/leads";
import { B2B_EXEC_EMAIL, BLUESKY_EMAIL, BLUESKY_PROFILE_USD, NEURALVERGE_IDENTITY, bareDomain, emailFinderCall, execBatchCall, identityCall, profileEmailCall, skyEmailCall } from "@/lib/actors/email-finder";

export { countryIso, countryLocation, resolveChannelMix };

/**
 * 发现公司用的渠道。**顺序即执行顺序**：地图 → 海关（固定步骤，仅美国）→ 网页搜索。
 *
 * 领英 / Facebook 已从发现链路删除（2026-11-29，12 步对齐）：领英公司搜索的产出全是
 * 公司页，既补不到邮箱也拿不到人；Facebook 是按主页名回查，本来就只服务旧的
 * 「补联系方式二级」，那一级已经下线。第 7/8/9 步找人走的是独立的 actor
 * （memo23 员工搜索、bluesky profileUrls、Google 补 /in/），见 `lib/autopilot/people.ts`。
 */
export const PROSPECT_CHANNELS = ["maps", "customs", "search"] as const;
export type ProspectChannel = (typeof PROSPECT_CHANNELS)[number];
/**
 * 一次调用的渠道标记。`maps / customs / search` 是发现，`contacts / content` 是正文与联系页，
 * 后面三个**已经不是可勾选的发现渠道**（`CHANNEL_IDS` 里没有它们），但仍然要能表达：
 *   - `linkedin`：第 7 步 memo23 员工搜索的 run 行历史上就记成 linkedin（第 9 步 Google 补 /in/ 记 search）；
 *   - `facebook` / `whatsapp`：历史 run 行与 WhatsApp 号码核验 actor 的标记，删了会让旧行对不上。
 */
export type RoundChannel = ProspectChannel | "contacts" | "content" | "linkedin" | "facebook" | "whatsapp";

/**
 * 海关按**产品词**轮换，不是按城市/轮次。
 * ImportYeti 的 query 是公司名或品类词，同一个词查第二次结果基本一样，所以每个词只查一次；
 * 词都用完就整段跳过，不再花那 $0.007/条。
 */
export const CUSTOMS_WORD_LIMIT = 3;

/**
 * 海关按**报关口径**查，不按营销词查。
 *
 * ImportYeti 匹配的是提单上的公司名/货描。2026-11-26 慢食碗任务拿 "slow feeder bowl"、
 * "anti gulp dog bowl"、"maze feeder bowl" 查了 10 次：4 次成功但 `item_count=0`，
 * 6 次返回「订阅或使用次数限制」，一条线索都没进来。
 * 实测这个站按名字匹配：搜 "slow feeder bowl" 返回的是苏州/昆山的**工业振动盘**（bowl feeder），
 * 搜 "pet bowl" 才落到江苏中恒、杭州天元这类真实宠物用品公司。
 *
 * 改写规则（与任务关键词**一对一**，保持「每个词查一次」的轮换语义）：
 *   1. 短语自带动物词的，砍掉营销形容词，只留 "dog bowl" / "pet feeder"；
 *   2. 否则用「行业锚点 + 核心名词」：slow feeder bowl → pet bowl；
 *   3. 没有行业锚点（档案没填行业）：照旧用原词，不改写。
 */
const ANIMAL_WORD = /\b(dog|cat|puppy|kitten|pet|canine|feline)\b/;

export function customsWordOf(keyword: string, anchor = "") {
  const words = String(keyword || "").toLowerCase().replace(/[^a-z0-9\s]/gi, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  const noun = words[words.length - 1]!;
  const pair = words.slice(-2).join(" ");
  // 已经自带动物词的（"anti gulp dog bowl" → "dog bowl"）只砍形容词，不前置锚点
  if (ANIMAL_WORD.test(pair)) return pair;
  const tail = String(anchor || "").trim().toLowerCase();
  if (tail && noun.length >= 3) return `${tail} ${noun}`;
  return String(keyword || "").trim().toLowerCase();
}

export function customsWords(keywords: string[], anchor = "") {
  const out: string[] = [];
  for (const kw of keywords) {
    const word = customsWordOf(kw, anchor);
    if (word && !out.includes(word)) out.push(word);
  }
  return out;
}

function nextCustomsWord(keywords: string[], done: ReadonlySet<string>, anchor = "") {
  const words = customsWords(keywords, anchor).slice(0, CUSTOMS_WORD_LIMIT * 2);
  return words.find((w) => !done.has(w.toLowerCase())) ?? "";
}

/** 单次至少 $0.50，不超过单次上限。环境变量设得更低也会被抬上去。 */
export function unitBudgetUsd() {
  const cap = Number(process.env.AUTOPILOT_UNIT_USD);
  const wanted = Number.isFinite(cap) && cap > 0 ? cap : actorLimits().minUsd;
  return clampCallBudget(Math.min(actorLimits().perCallUsd, wanted)).budgetUsd;
}

/**
 * 地图搜索串要带行业锚点。
 *
 * 2026-11-27 慢食碗任务：地图 actor 收到的是裸品类词（"slow feeder bowls & plates"），
 * Google 地图按字面理解成「碗盘」，24 条搜索词里 8 条没有行业词，捞回来的全是餐厅用品商——
 * 42 家不合格里有 8 家来自地图，且都判「产品不是核心采购品类」。
 * 锚点本来只进了 Exa 画像句和海关报关词，地图这一路一直是裸词下推。
 *
 * 只在词里还没有这个行业词时前置，避免 "pet pet bowls"；去重后保持原顺序。
 */
export function anchoredSearchStrings(keywords: string[], anchor: string): string[] {
  const tail = String(anchor ?? "").trim().toLowerCase();
  if (!tail) return keywords;
  const head = tail.split(/\s+/).filter(Boolean)[0] ?? "";
  const out: string[] = [];
  for (const raw of keywords) {
    const s = String(raw ?? "").trim();
    if (!s) continue;
    const next = !head || s.toLowerCase().includes(head) ? s : `${tail} ${s}`;
    if (!out.some((x) => x.toLowerCase() === next.toLowerCase())) out.push(next);
  }
  return out;
}

export function channelParams(unit: { country: string; buyerType: string }, keywords: string[], limit = 5): ChannelParams {
  const words = keywords.map((k) => k.trim()).filter(Boolean).slice(0, 5);
  return {
    keywords: expandTerms(words.length ? words : [unit.buyerType]).slice(0, 8),
    location: countryLocation(unit.country),
    country: countryIso(unit.country),
    limit,
  };
}

/**
 * 第 n 轮发现用的参数。第 0 轮全国 + 全部关键词；之后按 城市 × 两两关键词 轮换，翻完返回 null（这个市场单元挖完了）。
 *
 * `cities` 由调用方给（任务自己的城市计划，见 lib/autopilot/city-plan.ts）：不给就用静态表。
 * 城市数是轮次的分母 —— `R = 1 + pairs × spots`，所以「不设城市上限」直接等于「这个市场能翻更多轮」。
 */
export function discoveryParams(
  unit: { country: string; buyerType: string },
  keywords: string[],
  limit: number,
  round: number,
  cities?: string[],
): ChannelParams | null {
  const base = channelParams(unit, keywords, limit);
  if (round <= 0) return base;
  const terms = base.keywords ?? [];
  const spots0 = cities ?? MARKET_CITIES[countryIso(unit.country)] ?? [];
  const pairs = Math.max(1, Math.ceil(terms.length / 2));
  const spots = Math.max(1, spots0.length);
  const i = round - 1;
  if (i >= pairs * spots) return null;
  const city = spots0.length ? spots0[i % spots] : "";
  const pair = Math.floor(i / spots) % pairs;
  const picked = terms.slice(pair * 2, pair * 2 + 2);
  return {
    ...base,
    keywords: picked.length ? picked : terms.slice(0, 2),
    location: city ? `${city}, ${countryLocation(unit.country)}` : base.location,
  };
}

export type ProspectCall = {
  channel: RoundChannel;
  /** 第几轮发现（0 起）。拼进启动键，翻页时不会被上一轮的键挡住。 */
  round?: number;
  actorId: string;
  label: string;
  unitUsd: number;
  estimatedUsd: number;
  budgetUsd: number;
  input: Record<string, unknown>;
  params: ChannelParams;
};

function asCall(channelId: RoundChannel, params: ChannelParams, budgetUsd: number): ProspectCall | null {
  if (channelId === "whatsapp") return null;
  const channel = channelById(channelId);
  const spec = channel?.actors[0];
  if (!channel || !spec) return null;
  const full = { ...params, limit: params.limit ?? 5 };
  return {
    channel: channelId,
    actorId: spec.actorId,
    label: channel.label,
    unitUsd: spec.unitUsd,
    estimatedUsd: estimateUsd(spec, full),
    budgetUsd,
    input: spec.build(full),
    params: full,
  };
}

/**
 * 海关那一步的输入。**不走城市维度**：ImportYeti 的 query 是公司名或品类词，
 * 同一个词换个城市查结果基本一样（它没有 location 参数），所以只按产品词轮换。
 *
 * 单次条数从 5 提到 20：一个报关品名（pet bowl）在美国海关一年内的供应商远不止 5 家，
 * 而每家供应商的提单里又带若干美国买家（见 lib/actors/leads.ts 的 customsBuyerCandidates）；
 * 5 条等于每查一次就丢掉大半池子。单条 $0.00699，20 条约 $0.14，比再查一次便宜。
 */
export const CUSTOMS_RESULTS = 20;

export function customsCall(
  unit: { country: string; buyerType: string },
  keywords: string[],
  limit: number,
  done: ReadonlySet<string>,
  round = 0,
  /** 行业锚点（公司档案 industry 归一后的词，例如 pet）：用来把营销词换成报关品名 */
  anchor = "",
): ProspectCall | null {
  // ImportYeti 只有美国提单，别国查了也是白花 $0.007/条
  if (countryIso(unit.country) !== "US") return null;
  const word = nextCustomsWord(keywords, done, anchor);
  if (!word) return null;
  const call = asCall("customs", { keywords: [word], country: "US", limit: Math.max(limit, CUSTOMS_RESULTS) }, unitBudgetUsd());
  return call && round ? { ...call, round } : call;
}

/** 一个市场单元在发现渠道上的输入。不发网络请求。 */
export function prospectCalls(
  unit: { country: string; buyerType: string },
  keywords: string[],
  limit = 5,
  channels?: unknown,
  round = 0,
  /** AI 写好的精准搜索词（已含城市）。给了就用它跑网页搜索，不再拼“关键词 + 国家”。 */
  searchQueries?: string[],
  /** 海关已经查过的产品词（小写）。每个词只查一次，词用完就不再花那笔钱。 */
  customsDone?: ReadonlySet<string>,
  /** 任务自己的城市计划（按客户产品生成、界面可改）。不传就用静态表。 */
  cities?: string[],
  /** 行业锚点（已翻译归一，例如 pet）：海关换成报关品名，地图搜索串和网页发现补行业词。 */
  industryAnchor?: string,
): ProspectCall[] {
  const budgetUsd = unitBudgetUsd();
  const out: ProspectCall[] = [];
  // 海关是**固定步骤**（托管流程第 3 步，紧接地图之后），所以：
  //   - 不看渠道组合：它不在 CHANNEL_IDS 里，用户勾不到，也不该被「没勾」挡掉；
  //   - 不看 skipDiscovery：「本轮 AI 已经找够了」只该停掉按量铺的地图/搜索，不该停海关这种一次性补量；
  //   - hunter 模式也照跑：它不走 Apify 代理那套搜索层逻辑，和 SOHOGPT_SOURCING 无关。
  const customs = customsCall(unit, keywords, limit, customsDone ?? new Set(), round, industryAnchor);

  const params = discoveryParams(unit, keywords, limit, round, cities);
  // 这个单元的词对 × 城市翻完了：后面几条发现渠道停下，但海关这种按词轮换的还能走
  if (!params) return customs ? [customs] : [];
  const mix = new Set(resolveChannelMix(channels));
  for (const id of PROSPECT_CHANNELS) {
    // 海关上面已经单独算好（它不看渠道组合），这里只负责放到正确的位置：地图之后、网页搜索之前
    if (id === "customs") {
      if (customs) out.push(customs);
      continue;
    }
    if (!mix.has(id)) continue;
    const own = id === "search" && searchQueries?.length
      ? { ...params, keywords: searchQueries.slice(0, 6), location: "" }
      // 地图按字面理解搜索串：不补行业锚点就会把「碗盘」当成餐具去搜（见 anchoredSearchStrings）
      : id === "maps"
        ? { ...params, keywords: anchoredSearchStrings(params.keywords ?? [], industryAnchor ?? "") }
        : params;
    const call = asCall(id, own, budgetUsd);
    if (call) out.push(round ? { ...call, round } : call);
  }
  return out;
}

/** 正文爬取从物业自己的地址出发，由爬虫发现 about/products，不再猜 6 个会 404 的路径。 */
export function researchPageUrls(website: string) {
  const page = propertyUrl(website);
  return page ? [page] : [];
}

export const CRAWL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 七天内已经抓过的域名不再进这一轮。 */
export function crawlMemory(rows: { channel: string; sourceUrl: string; createdAt: Date }[]) {
  return rows
    .filter((row) => row.channel === "contacts" || row.channel === "content")
    .map((row) => ({ domain: registrableDomain(hostOf(row.sourceUrl)), at: row.createdAt.getTime() }))
    .filter((row) => row.domain);
}

export function freshSites(
  sites: { website: string; email?: string }[],
  recent: { domain: string; at: number }[],
  now = Date.now(),
) {
  const skip = new Set(recent.filter((row) => row.domain && now - row.at < CRAWL_TTL_MS).map((row) => row.domain));
  return sites.filter((site) => {
    const domain = registrableDomain(hostOf(propertyUrl(site.website) || site.website));
    return !domain || !skip.has(domain);
  });
}

export function publicWebsite(website: string) {
  const raw = website.trim();
  if (!raw) return "";
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return publicUrlError(withProto) ? "" : withProto;
}

/**
 * 第一步只抓正文（about/products/contact 一起抓，正文里同域邮箱直接入库），一次最多 10 家合并成一个运行。
 * contacts 默认关：联系方式采集器只在逐级补联系方式时用（见 contactFallbackCalls）。只组输入，不启动。
 */
export const CONTENT_BATCH = 10;
export const FALLBACK_BATCH = 10;

export function enrichmentCalls(
  sites: { website: string; email?: string }[],
  opts: { contacts?: boolean; content?: boolean; render?: "static" | "browser" } = {},
): ProspectCall[] {
  const contacts = opts.contacts === true;
  const content = opts.content !== false;
  const budgetUsd = unitBudgetUsd();
  const out: ProspectCall[] = [];
  const homes = [...new Set(sites.map((s) => propertyUrl(s.website)).filter(Boolean))].slice(0, CONTENT_BATCH);
  const needEmail = [
    ...new Set(
      sites
        .filter((s) => !s.email?.trim())
        .map((s) => propertyUrl(s.website))
        .filter(Boolean),
    ),
  ].slice(0, FALLBACK_BATCH);
  if (contacts && needEmail.length) {
    const call = asCall("contacts", { urls: needEmail, limit: 3 }, budgetUsd);
    if (call) out.push(call);
  }
  if (content && homes.length) {
    // render=browser 只从自建抓取失败的地方传进来：那时静态 HTML 已经证明拿不到正文
    const call = asCall("content", { urls: homes, limit: 3, ...(opts.render ? { render: opts.render } : {}) }, budgetUsd);
    if (call) out.push(call);
  }
  return out;
}

export function whatsappVerifyCall(phones: string[]): ProspectCall | null {
  const list = phones.map((p) => p.trim()).filter(Boolean).slice(0, 20);
  if (!list.length) return null;
  const params: ChannelParams = { phones: list, limit: list.length };
  return {
    channel: "whatsapp",
    actorId: WHATSAPP_VERIFY.actorId,
    label: "WhatsApp 号码核验",
    unitUsd: WHATSAPP_VERIFY.unitUsd,
    estimatedUsd: estimateUsd(WHATSAPP_VERIFY, { ...params, limit: list.length }),
    budgetUsd: unitBudgetUsd(),
    input: WHATSAPP_VERIFY.build({ ...params, limit: list.length }),
    params,
  };
}

/**
 * 找负责人（0065）：一批最多 3 家公司（actor 免费档一次只跑前 3 家，见 catalog 的
 * PEOPLE_COMPANIES_PER_RUN），给 LinkedIn 公司主页地址（有就用）或公司名，
 * 只找目标国家里现在在职的采购、老板、总经理。每家最多取 5 个人，按职位排位挑一个入库。
 */
export function decisionMakerCall(companies: string[], country: string): ProspectCall | null {
  const list = [...new Set(companies.map((c) => c.trim()).filter(Boolean))].slice(0, PEOPLE_COMPANIES_PER_RUN);
  if (!list.length) return null;
  const perCompany = 5;
  const params: ChannelParams = { keywords: list, location: countryLocation(country), limit: list.length * perCompany };
  return {
    channel: "linkedin",
    actorId: DECISION_MAKERS.actorId,
    label: "LinkedIn 找负责人",
    unitUsd: DECISION_MAKERS.unitUsd,
    // 启动费 $0.003 整次运行只收一次（旧 actor 是 one_by_one，按公司重复收 $0.02）
    estimatedUsd: estimateUsd(DECISION_MAKERS, { ...params, limit: list.length * perCompany }),
    budgetUsd: unitBudgetUsd(),
    input: DECISION_MAKERS.build({ ...params, limit: list.length * perCompany }) as Record<string, unknown>,
    params,
  };
}

/** 找负责人第二步：Google 搜 LinkedIn 个人主页（0065） */
export function peopleSearchCall(companies: string[], country: string): ProspectCall | null {
  const list = [...new Set(companies.map((c) => c.trim()).filter(Boolean))].slice(0, 10);
  if (!list.length) return null;
  const params: ChannelParams = { keywords: list, country: countryIso(country), limit: list.length, purpose: "people" };
  return {
    channel: "search",
    actorId: PEOPLE_SEARCH.actorId,
    label: "搜索 LinkedIn 负责人主页",
    unitUsd: PEOPLE_SEARCH.unitUsd,
    estimatedUsd: estimateUsd(PEOPLE_SEARCH, { ...params, limit: list.length }),
    budgetUsd: unitBudgetUsd(),
    input: PEOPLE_SEARCH.build({ ...params, limit: list.length }) as Record<string, unknown>,
    params,
  };
}

export type Mix = MixChannel;

export type NeedContact = {
  leadId: string;
  companyName: string;
  website: string;
  phone: string;
  country: string;
  /**
   * 这条线索已经能发信，只是收件箱是公共信箱（0106）。
   * 0109：是否走付费 actor 由 paidUpgrade 与持久化的公司追加预算共同决定。
   */
  upgrade?: boolean;
  contactName?: string;
  currentEmail?: string;
  lookupKey?: string;
  lookupClaim?: string;
  paidUpgrade?: boolean;
};

/**
 * 逐级补联系方式 —— **已经全部下线，恒返回空**（2026-11-29，12 步对齐）。
 *
 * 旧的三级瀑布是：联系页采集器 → 领英 + Facebook 按品牌名搜 → WhatsApp 号码核验。
 * 12 步方案把这三档整体砍掉（第 10 步 = 官网公开邮箱，第 11 步 = Tavily 定向搜正文），
 * 所以领英/Facebook/WhatsApp 三条采集渠道也从 `CHANNEL_IDS` 里删了：
 * 用户勾不到、`resolveChannelMix` 也不认识，这一级的输入条件永远不成立。
 *
 * 函数签名保留只为兼容 `runContactFallback` 的调用形状；找不到邮箱就落 no_email，
 * 不再无限重试花钱。真正的补邮箱在 `website-contact.ts`（官网）与 tick 的 ai_email（Tavily）。
 */
export function contactFallbackCalls(
  leads: NeedContact[],
  tried: { contacts: Set<string>; social: Set<string>; whatsapp: Set<string>; aiEmail?: Set<string> },
  opts: { mix: MixChannel[]; country: string; contactsDone?: (website: string) => boolean; skipStages?: readonly ("contacts" | "social")[] },
): { call: ProspectCall; leadIds: string[]; stage: "contacts" | "social" | "whatsapp" }[] {
  void leads; void tried; void opts;
  return [];
}

const DIAL: Record<string, string> = { SA: "966", AE: "971", GB: "44", DE: "49", US: "1", FR: "33", ES: "34", IT: "39", TR: "90", EG: "20", BR: "55", IN: "91" };

/** 号码是否属于目标市场。不认识的国家不拦。 */
export function phoneInMarket(phone: string, iso: string) {
  const code = DIAL[iso];
  if (!code) return true;
  const raw = phone.trim();
  const digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+") || raw.startsWith("00")) return digits.replace(/^00/, "").startsWith(code);
  return true; // 本地格式（05x…）默认算本国
}

/* ---------------- 换供应商（2026-11-21，业主指令）----------------
 * 第 10 / 14 / 15 步原来走 Hunter 的同步接口，Hunter 额度用满后整条链就废了。
 * 现在改成 Apify 的三个 actor：起任务 → 下一轮导入（和 11/12/16/17 步同一套机制）。
 * 三个 actor 一次只能填一个域名/一封邮箱，所以「批量」只能靠一次起多个 run。
 */

/** 第 15 步：按公司域名**批量**找决策人（blueskyscraper，一次最多 10 家、每家最多 2 人） */
export function execContactsCall(domains: string[], country: string, buyerTypes: string[] = []): ProspectCall | null {
  const list = [...new Set(domains.map(bareDomain).filter((d) => d.includes(".")))].slice(0, 10);
  if (!list.length) return null;
  const call = execBatchCall(list, { country: countryLocation(country), maxPeoplePerCompany: 2, buyerTypes });
  if (!call) return null;
  const params: ChannelParams = { keywords: list, location: countryLocation(country), limit: call.maxItems, purpose: "exec" };
  return {
    channel: "linkedin",
    actorId: call.actorId,
    label: "批量找决策人（Apify）",
    unitUsd: BLUESKY_EMAIL.perPersonUsd,
    estimatedUsd: call.estimatedUsd,
    budgetUsd: Math.max(unitBudgetUsd(), call.estimatedUsd),
    input: call.input,
    params,
  };
}

/** 第 14 步：按邮箱反查身份（neuralverge，一次一封） */
export function identityLookupCall(email: string): ProspectCall | null {
  const call = identityCall(email);
  if (!call) return null;
  const params: ChannelParams = { keywords: [String(email).toLowerCase()], limit: 1, purpose: "identity" };
  return {
    channel: "contacts",
    actorId: call.actorId,
    label: "按邮箱反查身份（Apify）",
    unitUsd: NEURALVERGE_IDENTITY.perResultUsd,
    estimatedUsd: call.estimatedUsd,
    budgetUsd: Math.max(unitBudgetUsd(), call.estimatedUsd),
    input: call.input,
    params,
  };
}

/**
 * 第 15 步补邮箱（按人）：blueskyscraper 的 `profileUrls` 模式。
 *
 * 和 `execContactsCall` 的 `companies` 域名模式是两条完全不同的路：域名模式实测 0 产出，
 * profileUrls 模式一次就拿到 verified 邮箱。前提是**已经知道人**（memo23 抓到 profileUrl）。
 * 一次最多 2 个主页（免费档只给 2 次邮箱核验）；开 `findEmail: true`（默认值）就会核验邮箱。
 */
export function profileEmailLookupCall(profileUrls: string[]): ProspectCall | null {
  const call = profileEmailCall(profileUrls);
  if (!call) return null;
  const urls = (call.input.profileUrls as string[] | undefined) ?? [];
  const params: ChannelParams = { keywords: urls, limit: urls.length, purpose: "profile" };
  return {
    channel: "linkedin",
    actorId: call.actorId,
    label: "按人补邮箱（Apify）",
    unitUsd: BLUESKY_PROFILE_USD,
    estimatedUsd: call.estimatedUsd,
    budgetUsd: Math.max(unitBudgetUsd(), call.estimatedUsd),
    input: call.input,
    params,
  };
}

/** 第 10 步第二档：按域名查公开邮箱（bluesky，b2bdata 查不到时用） */
export function skyEmailLookupCall(domain: string, country = "", buyerTypes: string[] = []): ProspectCall | null {
  const call = skyEmailCall(domain, { maxPeople: 2, country: country ? countryLocation(country) : "", buyerTypes });
  if (!call) return null;
  const params: ChannelParams = { keywords: [bareDomain(domain)], ...(country ? { location: countryLocation(country) } : {}), limit: call.maxItems, purpose: "email" };
  return {
    channel: "contacts",
    actorId: call.actorId,
    label: "按域名查公开邮箱（bluesky）",
    unitUsd: BLUESKY_EMAIL.perPersonUsd,
    estimatedUsd: call.estimatedUsd,
    budgetUsd: Math.max(unitBudgetUsd(), call.estimatedUsd),
    input: call.input,
    params,
  };
}

/** 第 10 步：按域名查公开邮箱（b2bdata，一次一个域名、最多 3 人） */
export function emailLookupCall(domain: string, country = ""): ProspectCall | null {
  const call = emailFinderCall(domain, { maxPeople: 3 });
  if (!call) return null;
  const params: ChannelParams = { keywords: [bareDomain(domain)], ...(country ? { location: countryLocation(country) } : {}), limit: call.maxItems, purpose: "email" };
  return {
    channel: "contacts",
    actorId: call.actorId,
    label: "按域名查公开邮箱（Apify）",
    unitUsd: B2B_EXEC_EMAIL.perPersonUsd,
    estimatedUsd: call.estimatedUsd,
    budgetUsd: Math.max(unitBudgetUsd(), call.estimatedUsd),
    input: call.input,
    params,
  };
}
