/**
 * 采集渠道目录（collector catalog）。
 *
 * “渠道”是业务概念（地图、官网联系方式、LinkedIn…），actor 是实现。每个渠道声明：
 *   - 通用参数（keywords/location/urls/handles/limit/country），模型和页面只需要填这些；
 *   - 默认 actor + 备用 actor，各自带输入模板（build）和预估单价；
 *   - 适用场景、基础可信度、默认标签。
 * 没有可靠预置 actor 的渠道（LinkedIn、海关数据）不硬写一个可能不存在的 id，
 * 而是给出 discover 检索词，走 search_actors → fetch_actor_details → call_actor 动态发现。
 *
 * 单价是“预估”：真实单价以 fetch_actor_details 读到的平台计费为准（runs.ts 会优先用它）。
 */
import { expandTerms } from "@/lib/lead-fit";
import { apifyConfigured } from "@/lib/env";
import { B2B_EXEC_EMAIL, BLUESKY_EMAIL, NEURALVERGE_IDENTITY, emailFinderCall, execBatchCall, identityCall } from "./email-finder";
export type ChannelId =
  | "maps"
  | "contacts"
  | "content"
  | "linkedin"
  | "whatsapp"
  | "facebook"
  | "social"
  | "search"
  | "customs"
  | "custom";
export type Confidence = "high" | "medium" | "low";

export type ChannelParams = {
  keywords?: string[];
  location?: string;
  urls?: string[];
  handles?: string[];
  /** WhatsApp 核验用的号码，不参与拓客检索 */
  phones?: string[];
  limit?: number;
  country?: string;
  /**
   * 本次运行的用途标记（只用于记账/分流，不参与参数校验）：
   *  - "people" = 找负责人用的搜索（0065）：结果是人，不导入成客户；
   *  - "exec"   = 第 15 步按域名批量找决策人（blueskyscraper）；
   *  - "identity" = 第 14 步按邮箱反查身份（neuralverge）；
   *  - "email"  = 第 10 步按域名查公开邮箱（b2bdata）；
   *  - "profile" = 按**已知的人**补邮箱（blueskyscraper 的 profileUrls 模式，2026-11-29 新增）。
   */
  purpose?: "people" | "exec" | "identity" | "email" | "profile";
  /**
   * 正文抓取的渲染方式。`static`（默认）= 直接取 HTML；`browser` = 用浏览器渲染。
   * 自建抓取已经证明「静态 HTML 拿不到正文」时才传 browser：那时再用 cheerio
   * 抓一遍是假兜底——同一份 HTML 抓两次，结果必然一样。
   */
  render?: "static" | "browser";
};

type Json = Record<string, unknown>;

export type ActorSpec = {
  actorId: string;
  role: "default" | "fallback";
  /**
   * 每条结果的单价（美元）。只用来估花费、过预算闸门（clampCallBudget），
   * 真实单价以平台账单为准（runs.ts 会优先用 fetch_actor_details 读到的价格）。
   */
  unitUsd: number;
  /**
   * 每次 run 的固定启动费（美元），对应 actor 自己的 `actor-start` 事件，按次收、跟条数无关。
   * 批量跑时会被摊薄，但单家跑时是主要成本，漏算会让闸门低估。
   *
   * ⚠️ 别和平台的 `apify-actor-start`（$0.00005，每个 run 都有）搞混，两者差 100 倍。
   * 有些 actor 压根没有 `actor-start`（如 `google-maps-extractor`、`whatsapp-number-validator`），
   * 那种情况真实启动费接近 0；这里若按别的 actor 的值填反而会高估——高估可以接受，低估不行。
   */
  startupUsd?: number;
  /** 启动费按「家公司」重复收（`companyBatchMode: "one_by_one"` 这类批模式），默认每次 run 只收一次 */
  startupPerCompany?: boolean;
  build: (p: Required<Pick<ChannelParams, "limit">> & ChannelParams) => Json;
  /** 预计返回的结果条数（用于估价和 maxItems 上限） */
  items: (p: Required<Pick<ChannelParams, "limit">> & ChannelParams) => number;
  /** 这种参数组合下这个 actor 根本不适用：直接跳过，别浪费一次启动 */
  skip?: (p: ChannelParams) => boolean;
};

/** 一次调用的预估花费：启动费（按次或按家）+ 单价 × 条数。保留 4 位小数，否则小单价会被抹成 0 */
export function estimateUsd(spec: ActorSpec, p: Required<Pick<ChannelParams, "limit">> & ChannelParams): number {
  const items = Math.max(1, spec.items(p));
  const companies = Math.max(1, (p.keywords ?? []).filter(Boolean).length);
  const startup = (spec.startupUsd ?? 0) * (spec.startupPerCompany ? companies : 1);
  return Math.round((startup + spec.unitUsd * items) * 10_000) / 10_000;
}

export type Channel = {
  id: ChannelId;
  label: string;
  description: string;
  scenarios: string[];
  /** 必填的通用参数 */
  needs: (keyof ChannelParams)[];
  baseConfidence: Confidence;
  tags: string[];
  /** leads：生成/合并客户；evidence：只给已有客户补充证据，不新建客户 */
  mode: "leads" | "evidence";
  actors: ActorSpec[];
  /** 没有预置 actor 时，用来动态检索的关键词 */
  discover?: string;
  optional?: boolean;
};

const n = (p: ChannelParams) => Math.min(100, Math.max(1, Math.floor(p.limit ?? 10)));
const kw = (p: ChannelParams) => (p.keywords ?? []).map((x) => x.trim()).filter(Boolean).slice(0, 6);
const urls = (p: ChannelParams) => (p.urls ?? []).map((x) => x.trim()).filter(Boolean).slice(0, 24);
const handles = (p: ChannelParams) =>
  (p.handles ?? [])
    .map((x) =>
      x
        .trim()
        .replace(/^https?:\/\/(www\.)?/i, "")
        .replace(/^(instagram\.com|facebook\.com)\//i, "")
        .replace(/^@/, "")
        .replace(/\/.*$/, ""),
    )
    .filter(Boolean)
    .slice(0, 20);

/** 地图 actor 要小写国家码（sa），WhatsApp 核验要大写（SA）。 */
const iso2 = (country: string | undefined, casing: "upper" | "lower" = "upper") => {
  const raw = (country ?? "").trim();
  if (!/^[a-z]{2}$/i.test(raw)) return "";
  return casing === "lower" ? raw.toLowerCase() : raw.toUpperCase();
};

const googleQueries = (p: ChannelParams) => {
  const place = (p.location ?? "").trim();
  return kw(p)
    .slice(0, place ? 3 : 6)
    .map((k) => (place && !k.toLowerCase().includes(place.toLowerCase()) ? `${k} ${place}` : k));
};

const PAGE_FN = `async function pageFunction(context) {
  const { $, request } = context;
  return { url: request.url, title: $('title').first().text().trim(), text: $('body').text().replace(/\\s+/g, ' ').slice(0, 20000) };
}`;

export const CHANNELS: Channel[] = [
  {
    id: "maps",
    label: "地图 / 地点",
    description: "按关键词 + 地区搜索地图上的商家，返回名称、官网、电话、地址、类目。",
    scenarios: ["本地批发商、门店、酒店餐饮、工程商", "按城市铺量找经销商"],
    needs: ["keywords", "location"],
    baseConfidence: "medium",
    tags: [],
    mode: "leads",
    actors: [
      {
        actorId: "compass/crawler-google-places",
        role: "default",
        // 启动 $0.007 + 每个地点 $0.004（contacts/lead/详情/评论事件都没打开，不产生）
        unitUsd: 0.004,
        startupUsd: 0.007,
        build: (p) => ({
          searchStringsArray: kw(p),
          locationQuery: p.location ?? "",
          maxCrawledPlacesPerSearch: n(p),
          language: "en",
          // 邮箱和关于页走后面的官网富化，不在地图这一步打开 scrapeContacts。
          scrapeContacts: false,
          maximumLeadsEnrichmentRecords: 0,
          ...(iso2(p.country, "lower") ? { countryCode: iso2(p.country, "lower") } : {}),
        }),
        items: (p) => kw(p).length * n(p),
      },
      {
        actorId: "compass/google-maps-extractor",
        role: "fallback",
        unitUsd: 0.004,
        startupUsd: 0.007,
        build: (p) => ({
          searchStringsArray: kw(p),
          locationQuery: p.location ?? "",
          maxCrawledPlacesPerSearch: n(p),
          language: "en",
          scrapeContacts: false,
          maximumLeadsEnrichmentRecords: 0,
          ...(iso2(p.country, "lower") ? { countryCode: iso2(p.country, "lower") } : {}),
        }),
        items: (p) => kw(p).length * n(p),
      },
    ],
  },
  {
    id: "contacts",
    label: "官网联系方式",
    description: "抓取指定官网的公开邮箱、电话、社媒链接。",
    scenarios: ["已有官网，补齐邮箱电话", "地图结果的二次富化"],
    needs: ["urls"],
    baseConfidence: "high",
    tags: [],
    mode: "leads",
    actors: [
      {
        actorId: "vdrmota/contact-info-scraper",
        role: "default",
        // PRICE_PER_DATASET_ITEM：约 $0.002/页，无启动费
        unitUsd: 0.002,
        build: (p) => ({
          startUrls: urls(p).map((url) => ({ url })),
          proxyConfig: { useApifyProxy: true },
          maxRequestsPerStartUrl: Math.min(n(p), 5),
          maxDepth: 1,
          sameDomain: true,
          mergeContacts: true,
        }),
        items: (p) => urls(p).length,
      },
      {
        // 备用：抓正文后在服务端从文本里识别邮箱（可信度会降一级）
        actorId: "apify/website-content-crawler",
        role: "fallback",
        // 只按 CU 计费（$0.20/CU），平台没有按条事件；这里按 cheerio 抓一页约 $0.0005 折算（估算，不是账单实测）
        unitUsd: 0.0005,
        build: (p) => ({
          startUrls: urls(p).map((url) => ({ url })),
          proxyConfiguration: { useApifyProxy: true },
          maxCrawlPages: Math.min(urls(p).length * 3, 12),
          maxCrawlDepth: 1,
          crawlerType: "cheerio",
          includeUrlGlobs: ["**/*about*", "**/*product*", "**/*contact*", "**/*hotel*", "**/our-*"],
          htmlTransformer: "readableTextIfPossible",
          saveMarkdown: true,
          saveHtml: false,
          saveScreenshots: false,
          saveFiles: false,
        }),
        items: (p) => urls(p).length * Math.min(n(p), 5),
      },
    ],
  },
  {
    id: "content",
    label: "官网正文",
    description: "抓取官网页面正文（产品线、品牌、关于我们），作为背调证据，不新建客户。",
    scenarios: ["客户背调", "判断产品是否匹配", "写个性化开发信前收集素材"],
    needs: ["urls"],
    baseConfidence: "medium",
    tags: ["官网资料"],
    mode: "evidence",
    actors: [
      {
        actorId: "apify/website-content-crawler",
        role: "default",
        // 只按 CU 计费（$0.20/CU），平台没有按条事件；这里按 cheerio 抓一页约 $0.0005 折算（估算，不是账单实测）
        unitUsd: 0.0005,
        build: (p) => ({
          startUrls: urls(p).map((url) => ({ url })),
          proxyConfiguration: { useApifyProxy: true },
          maxCrawlPages: Math.min(Math.max(urls(p).length * 3, 1), 36),
          maxCrawlDepth: 1,
          maxConcurrency: 2,
          // 静态 HTML 已经被自建抓取试过一遍的站才传 render=browser：只有渲染方式变了，重抓才有意义
          crawlerType: p.render === "browser" ? "playwright:adaptive" : "cheerio",
          includeUrlGlobs: ["**/*about*", "**/*product*", "**/*contact*", "**/*hotel*", "**/our-*"],
          htmlTransformer: "readableTextIfPossible",
          saveMarkdown: true,
          saveHtml: false,
          saveScreenshots: false,
          saveFiles: false,
        }),
        items: (p) => Math.min(Math.max(urls(p).length * 3, 1), 36),
      },
      {
        actorId: "apify/cheerio-scraper",
        role: "fallback",
        // 同样只按 CU 计费，无按条事件
        unitUsd: 0.0005,
        // cheerio-scraper 也是静态引擎：已经指定要浏览器渲染时跳过它，重跑一次必然同样失败
        skip: (p) => p.render === "browser",
        build: (p) => ({ startUrls: urls(p).map((url) => ({ url })), pageFunction: PAGE_FN, maxRequestsPerCrawl: Math.min(urls(p).length * n(p), 50), maxCrawlingDepth: 0 }),
        items: (p) => urls(p).length,
      },
    ],
  },
  {
    id: "linkedin",
    label: "LinkedIn 企业",
    description: "按关键词（和可选地区）搜索 LinkedIn 公司主页。",
    scenarios: ["品牌商、进口商、B2B 采购方", "按行业 + 国家找公司"],
    needs: ["keywords"],
    baseConfidence: "medium",
    tags: ["LinkedIn"],
    mode: "leads",
    actors: [
      {
        actorId: "harvestapi/linkedin-company-search",
        role: "default",
        // 启动 $0.001 + 每家公司 $0.002（Free/Bronze 档；Silver/Gold 更低）
        unitUsd: 0.002,
        startupUsd: 0.001,
        build: (p) => ({
          scraperMode: "full",
          searchQuery: expandTerms(kw(p)).slice(0, 8).join(" "),
          maxItems: n(p),
          startPage: 1,
          ...(p.location?.trim() ? { locations: [p.location.trim()] } : {}),
        }),
        items: (p) => n(p),
      },
      {
        actorId: "bebity/bebity-linkedin-companies-ppr",
        role: "fallback",
        unitUsd: 0.005,
        build: (p) => ({
          queryType: "keyword",
          keywords: kw(p),
          limit: n(p),
          ...(p.location?.trim() ? { location: [p.location.trim()] } : {}),
        }),
        items: (p) => kw(p).length * n(p),
      },
    ],
    discover: "linkedin company",
  },
  {
    id: "whatsapp",
    label: "WhatsApp",
    description: "按关键词发现公开 WhatsApp 频道与群组链接（不加入群、不读聊天）。",
    scenarios: ["找行业交流群", "找公开商业频道"],
    needs: ["keywords"],
    baseConfidence: "low",
    tags: ["WhatsApp"],
    mode: "leads",
    actors: [
      {
        actorId: "crawloop/whatsapp-scraper",
        role: "default",
        unitUsd: 0.004,
        build: (p) => ({
          queries: kw(p),
          maxItems: n(p),
          maxChannelsPerQuery: Math.min(20, n(p)),
          includePhones: false,
          includeCatalog: false,
          ...(iso2(p.country) ? { defaultCountry: iso2(p.country) } : {}),
        }),
        items: (p) => n(p),
      },
    ],
    discover: "whatsapp channel group",
  },
  {
    id: "facebook",
    label: "Facebook 主页",
    description: "按关键词（和可选地区）搜索 Facebook 公共主页。",
    scenarios: ["本地商家主页", "品牌官方页"],
    needs: ["keywords"],
    baseConfidence: "low",
    tags: ["Facebook"],
    mode: "leads",
    actors: [
      {
        actorId: "apify/facebook-search-scraper",
        role: "default",
        // 启动 $0.03 + 详细页 $0.012/条。以前写 0.006，把闸门低估了 2~5 倍。
        unitUsd: 0.012,
        startupUsd: 0.03,
        build: (p) => ({
          categories: kw(p),
          searchType: "pages",
          resultsLimit: n(p),
          ...(p.location?.trim() ? { locations: [p.location.trim()] } : {}),
        }),
        items: (p) => n(p),
      },
    ],
    discover: "facebook pages search",
  },
  {
    id: "social",
    label: "Instagram / 社媒",
    description: "读取社媒账号的公开资料（简介、外链官网、商务邮箱、粉丝数）。",
    scenarios: ["DTC 品牌、网店、设计师品牌", "已知账号名，补官网和邮箱"],
    needs: ["handles"],
    baseConfidence: "medium",
    tags: ["社媒"],
    mode: "leads",
    actors: [
      {
        actorId: "apify/instagram-profile-scraper",
        role: "default",
        unitUsd: 0.003,
        build: (p) => ({ usernames: handles(p) }),
        items: (p) => handles(p).length,
      },
      {
        actorId: "apify/instagram-scraper",
        role: "fallback",
        unitUsd: 0.003,
        build: (p) => ({ directUrls: handles(p).map((h) => `https://www.instagram.com/${h}/`), resultsType: "details", resultsLimit: 1 }),
        items: (p) => handles(p).length,
      },
    ],
  },
  {
    id: "search",
    label: "搜索引擎结果",
    description: "用搜索引擎找公司官网、行业名录、展商名单。结果只是“候选”，可信度低，需二次核实。",
    scenarios: ["冷启动摸底", "找展商名录 / 行业协会会员页", "找特定品类的进口商"],
    needs: ["keywords"],
    baseConfidence: "low",
    tags: ["搜索结果"],
    mode: "leads",
    actors: [
      {
        actorId: "apify/google-search-scraper",
        role: "default",
        // PRICE_PER_DATASET_ITEM：页面标 from $4.50/1k 结果页 → 约 $0.0045/页，无启动费
        unitUsd: 0.0045,
        // 每个关键词单独一条查询（带上地区），换行分隔；整串拼成一句 Google 什么也搜不到。resultsPerPage 已不在该 actor 的 schema 里。
        build: (p) => ({
          queries: googleQueries(p).join("\n"),
          maxPagesPerQuery: 1,
          ...(p.country && /^[a-z]{2}$/i.test(p.country) ? { countryCode: p.country.toLowerCase() } : {}),
          mobileResults: false,
        }),
        items: (p) => googleQueries(p).length,
      },
    ],
    discover: "search engine results scraper",
  },
  {
    id: "customs",
    label: "海关 / 贸易数据",
    description: "美国海关提单：先按报关品名找到供应商，再取它提单上的收货人（真实有到港记录的美国买家）。只在目标国是美国时固定跑一次，按产品词轮换。",
    scenarios: ["美国市场找真实有到港记录的买家", "看竞品的美国客户"],
    needs: ["keywords"],
    baseConfidence: "medium",
    tags: ["海关线索"],
    mode: "leads",
    actors: [
      {
        actorId: "silentflow/importyeti-scraper",
        role: "default",
        /**
         * 实测计价（2026-11-28 自己跑出来的，不是读目录页）：
         * `Result` 事件 $0.005/条 + 平台事件 `apify-start` $0.00005/次。
         *
         * **为什么从 `zen-studio/importyeti-scraper` 换过来**：那个 actor 对免费账号限
         * 「累计 10 次运行」，11-21 就耗尽了。之后 19 次运行全部只回一行
         * `{_upgradeRequired:true}`，status 照样是 SUCCEEDED、启动费照样扣 —— 海关渠道
         * 静默空转了 7 天，而它的 README 里一个字都没提这个限制。
         * 这一个的免费额度是按**条数**算的（$5 额度换 1,000 条），实测连跑 12 次全部正常出数。
         *
         * 输出结构与 zen-studio 逐字段一致（`topTradingPartners[]` 同名同义），
         * 所以 lib/actors/leads.ts 的 customsBuyersOf() 不用改。
         */
        unitUsd: 0.005,
        startupUsd: 0.00005,
        build: (p) => {
          // 关键词是**报关品名**（pet bowl，不是 slow feeder bowl），不是地名；
          // 一次只给一个词，词由 prospectCalls 按 customsDone 轮换
          const q = ((p.keywords ?? []).map((x) => x.trim()).filter(Boolean)[0] ?? "").slice(0, 60);
          return {
            // 跨 actor 通用：zen-studio 叫 query（单数），这一个叫 searchQueries（数组）
            searchQueries: [q],
            searchType: "search",
            /**
             * 查**供应商**，不是查公司。
             *
             * ImportYeti 的 company 搜索是按公司名匹配的（`q=petco` 能出，`q=pet bowl` 出不了），
             * 所以过去拿产品词查 company 永远是 0 条——跑到 SUCCEEDED 却 item_count=0 都是这个原因。
             * 换成 supplier 后，每行供应商的提单里有收货人（Consignee）= 美国买家，
             * 由 lib/actors/leads.ts 的 customsBuyerCandidates() 拆成多条买家线索。
             */
            type: "supplier",
            // 一年内有到港记录：只剩还在做生意的人，死号不占名额
            mostRecentShipment: "12mo",
            // zen-studio 叫 maxResults，这一个叫 maxItems（都是「每个搜索词最多几条」）
            maxItems: Math.min(100, Math.max(5, n(p))),
          };
        },
        items: (p) => Math.min(100, Math.max(5, n(p))),
        // 海关数据只有美国（提单来自美国海关），非美国市场直接跳过，别浪费一次启动
        skip: (p) => String(p.country ?? "").toUpperCase() !== "US",
      },
    ],
  },
];

/** 目录外的 actor（模型动态发现 / 用户自己的）归到这里：不预设可信度加分、不打标签 */
export const CUSTOM_CHANNEL: Channel = {
  id: "custom",
  label: "自选数据源",
  description: "模型动态发现或你自己加入目录的 actor。",
  scenarios: ["长尾渠道", "你已经验证过的私有 actor"],
  needs: [],
  baseConfidence: "low",
  tags: [],
  mode: "leads",
  actors: [],
};

/**
 * WhatsApp 不负责拓客名单，只校验/补全已有客户的号码。
 * actor：devscrapper/whatsapp-number-validator。
 * 输入 phoneNumbers（纯数字、带国家码、不带加号）。输出认 exists。
 * 预算走 ACTOR_MAX_USD_PER_CALL 与本次 budgetUsd，平台侧再加 maxTotalChargeUsd。
 */
export const WHATSAPP_VERIFY: ActorSpec = {
  actorId: "devscrapper/whatsapp-number-validator",
  role: "default",
  // 启动 $0.00005 + 每条 $0.00001 + 每个号 $0.005
  unitUsd: 0.005,
  startupUsd: 0.0001,
  build: (p) => ({
    phoneNumbers: (p.phones ?? [])
      .map((x) => x.replace(/[^\d]/g, ""))
      .filter((x) => x.length >= 8)
      .slice(0, Math.min(100, n(p))),
  }),
  items: (p) => Math.max(1, (p.phones ?? []).filter(Boolean).length),
};

/**
 * 找负责人（0065）：按公司搜 LinkedIn 上现在在职的采购、老板、总经理。只要短档资料（名字、职位、主页），
 * 一家最多 5 人：$0.003 启动费 + 5 × $0.004 ≈ $0.03 一家。结果只用来称呼对方，不新建客户。
 * 给 5 个而不是 3 个：同公司常有多个采购/副总，取最优的一位时选择面更宽；多出来的 2 人只是 $0.008。
 *
 * **2026-11-28 从 `harvestapi/linkedin-company-employees` 换到 `memo23/...`**：
 * harvestapi 对免费账号限「累计 10 次运行」，已用掉 6 次、只剩 4 次；这一个按条数计费、无次数上限。
 * 它官方声明兼容 HarvestAPI 入参（`profileScraperMode` / `jobTitles` / `maxItemsPerCompany` /
 * `maxItems` 都认），所以入参只多两处差异：
 *   1. `maxItems` 在这里表示**每家公司**的上限（harvestapi 是整个批次的总数）；
 *   2. 位置过滤字段是 `location`（字符串），不是 `locations`（数组）。
 * 免费档的两个约束：**一次最多跑 3 家公司**、每家最多 200 人，超出会被静默截断（日志里会写）。
 * 升级到任意付费计划后，把 PEOPLE_COMPANIES_PER_RUN 改回 10 即可。
 */
export const PEOPLE_COMPANIES_PER_RUN = 3;

/** 能拍板「买不买」的职位：采购优先，其次老板/总经理，最后运营管理岗。给 actor 当 jobTitles 用。 */
export const DECISION_TITLES = [
  "Purchasing Manager",
  "Procurement Manager",
  "Purchasing",
  "Procurement",
  "Buyer",
  "Sourcing Manager",
  "Supply Chain Manager",
  "Owner",
  "Founder",
  "CEO",
  "General Manager",
  "Managing Director",
  "Operations Manager",
];

export const DECISION_MAKERS: ActorSpec = {
  actorId: "memo23/linkedin-company-employees-scraper",
  role: "default",
  /**
   * 每人 $0.006 = 短档 $0.004 + Full 档追加 $0.002；启动 $0.003/次，**整次运行只收一次**，不再按公司收。
   *
   * **为什么用 Full 档而不是 Short**（2026-11-28 两档各跑 15 人对比）：
   *   Short：只有 2/15 人的行里有职位（Figma 这类公司的公开主页 headline 常只写公司名），
   *          其余 13 人被 decisionRank() 判成「不像负责人」直接丢掉 → $0.030/可用人；
   *   Full ：9/15 人有职位（额外从 experience[] 拿）→ $0.010/可用人。
   * 单价贵 50%，但按「真能用的那个人」算便宜 3 倍。
   */
  unitUsd: 0.006,
  startupUsd: 0.003,
  build: (p) => {
    const companies = (p.keywords ?? []).filter(Boolean).slice(0, PEOPLE_COMPANIES_PER_RUN);
    return {
      companies,
      maxItems: 5, // 每家公司最多留 5 人
      maxItemsPerCompany: 5, // HarvestAPI 兼容字段：万一要回滚，老 actor 也认
      /**
       * 职位过滤字段叫 `targetTitles`，**不是** `jobTitles`（2026-12-01 按 build
       * `k1j7cLy3iGcV2rsPN` 的 inputSchema 核对：47 个字段里没有 jobTitles）。
       * 写错名字的代价不是「过滤不生效」，而是 `validateInput()` 在预检阶段直接拒绝 ——
       * 生产上因此白丢了 10 次找人机会，报错还长得像上游 400。
       * 回归测试：`tests/people-actor-schema.test.ts`。
       */
      targetTitles: DECISION_TITLES,
      ...(p.location ? { location: p.location } : {}),
      // Full 档：多拿 experience[]（很多人的职位只在这里有，headline 只有公司名）
      profileScraperMode: "Full",
      fullProfiles: true,
    };
  },
  items: (p) =>
    Math.max(1, Math.min((p.keywords ?? []).filter(Boolean).length, PEOPLE_COMPANIES_PER_RUN) * 5),
};

/**
 * 找负责人第二步（0065）：LinkedIn 员工搜索没找到时，用 Google 搜 LinkedIn 个人主页
 * （"名字 - 职位 - 公司 | LinkedIn"）。一家一条查询，约 $0.005 一家。
 */
export const PEOPLE_SEARCH: ActorSpec = {
  actorId: "apify/google-search-scraper",
  role: "default",
  // 约 $0.0045/结果页，无启动费
  unitUsd: 0.0045,
  build: (p) => ({
    queries: (p.keywords ?? [])
      .filter(Boolean)
      .slice(0, 10)
      .map((name) => `site:linkedin.com/in "${name.replace(/"/g, "")}" (purchasing OR procurement OR buyer OR owner OR "general manager" OR CEO OR "managing director")`)
      .join("\n"),
    maxPagesPerQuery: 1,
    ...(p.country && /^[a-z]{2}$/i.test(p.country) ? { countryCode: p.country.toLowerCase() } : {}),
    mobileResults: false,
  }),
  items: (p) => Math.max(1, (p.keywords ?? []).filter(Boolean).length),
};

/**
 * 托管流程第 10 / 14 / 15 步换供应商（2026-11-21，业主指令）。
 *
 * 这三个 actor 只服务托管流程，**不进渠道目录**（渠道目录是给「发现公司」用的，参数语义完全不同）：
 * 它们吃的是域名或邮箱，返回的是人 + 邮箱，进目录会让 run_channel 用错参数去调。
 * 但 planCall 仍然要靠 spec 算「这次大概多少人、预扣多少积分」，所以在这里单独登记。
 * 单价口径见 email-finder.ts 的实测记录（b2bdata $0.0031/人 + $0.0005 启动，bluesky $0.008/人，
 * neuralverge $0.01/条且**没查到也计费**）。
 */
export const STEP_EXEC_EMAIL: ActorSpec = {
  actorId: B2B_EXEC_EMAIL.actorId,
  role: "default",
  unitUsd: B2B_EXEC_EMAIL.perPersonUsd,
  startupUsd: B2B_EXEC_EMAIL.startUsd,
  build: (p) => emailFinderCall((p.keywords ?? [])[0] ?? "")?.input ?? {},
  items: (p) => Math.max(1, Math.min(10, Number(p.limit) || 3)),
};

export const STEP_EXEC_BATCH: ActorSpec = {
  actorId: BLUESKY_EMAIL.actorId,
  role: "default",
  unitUsd: BLUESKY_EMAIL.perPersonUsd,
  build: (p) => execBatchCall(p.keywords ?? [])?.input ?? {},
  items: (p) => Math.max(1, (p.keywords ?? []).filter(Boolean).length * 2),
};

export const STEP_IDENTITY: ActorSpec = {
  actorId: NEURALVERGE_IDENTITY.actorId,
  role: "default",
  unitUsd: NEURALVERGE_IDENTITY.perResultUsd,
  build: (p) => identityCall((p.keywords ?? [])[0] ?? "")?.input ?? {},
  // 一封邮箱一条结果，没查到也算一条（实测：found:false 一样扣 $0.01）
  items: () => 1,
};

export const STEP_ACTORS: ActorSpec[] = [STEP_EXEC_EMAIL, STEP_EXEC_BATCH, STEP_IDENTITY];

const normActor = (actorId: string) => String(actorId ?? "").replace("~", "/").toLowerCase();

/** 这三个 actor 的 spec（渠道目录里查不到时才用）。不是它们 → undefined */
export function stepSpecOf(actorId: string): ActorSpec | undefined {
  const id = normActor(actorId);
  return STEP_ACTORS.find((a) => a.actorId.toLowerCase() === id);
}

/** 是否托管流程专用的 actor（不走渠道编排、不走渠道兜底重规划） */
export function isStepActor(actorId: string): boolean {
  return Boolean(stepSpecOf(actorId));
}

export const channelById = (id: string): Channel | undefined =>
  id === "custom" ? CUSTOM_CHANNEL : CHANNELS.find((c) => c.id === id);

/** 只允许真实公网地址（与旧采集器 inputFor 的规则一致） */
export function publicUrlError(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `网址格式错误：${raw.slice(0, 80)}`;
  }
  const host = u.hostname.toLowerCase();
  if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || !host.includes(".")) return `请填写真实公开官网：${raw.slice(0, 80)}`;
  if (/\.(invalid|example|localhost|local|test)$/.test(host) || /^example\./.test(host)) return `不要填写示例地址：${host}`;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host)) return `不要填写内网地址：${host}`;
  return null;
}

/** 前端展示用的 actor 引用：平台官方命名空间显示为“官方/…”，不在客户端出现供应商名称 */
export const actorRef = (actorId: string) => actorId.replace("~", "/").replace(/^apify\//i, "官方/");

/** actor → 它在目录里属于哪个渠道（同一个 actor 可能出现在多个渠道，取第一个） */
export function channelOfActor(actorId: string): Channel | undefined {
  const a = actorId.replace("~", "/").toLowerCase();
  return CHANNELS.find((c) => c.actors.some((x) => x.actorId.toLowerCase() === a));
}

export function specOf(channel: Channel, actorId: string) {
  const a = actorId.replace("~", "/").toLowerCase();
  return channel.actors.find((x) => x.actorId.toLowerCase() === a);
}

/** 渠道通用参数校验：返回缺失项（中文） */
export function missingParams(c: Channel, p: ChannelParams): string[] {
  const miss: string[] = [];
  const label: Record<keyof ChannelParams, string> = {
    keywords: "keywords（关键词数组）", location: "location（地区）", urls: "urls（官网地址数组）",
    handles: "handles（账号名数组）", phones: "phones（号码数组）", limit: "limit", country: "country", purpose: "purpose",
    render: "render（正文渲染方式）",
  };
  for (const k of c.needs) {
    const v = p[k];
    if (v === undefined || v === "" || (Array.isArray(v) && v.length === 0)) miss.push(label[k]);
  }
  return miss;
}

/**
 * 渠道自动选择：根据买家类型 / 已有信息推荐渠道（规则透明，可解释）。
 * 不是机器学习，只是把外贸获客的常识写成规则。
 */
export function recommendChannels(q: { buyerType?: string; goal?: string; hasUrls?: boolean; hasHandles?: boolean }) {
  const text = `${q.buyerType ?? ""} ${q.goal ?? ""}`.toLowerCase();
  const out: { channel: ChannelId; reason: string }[] = [];
  const add = (channel: ChannelId, reason: string) => !out.some((x) => x.channel === channel) && out.push({ channel, reason });
  if (q.hasUrls) add("contacts", "已有官网，先抓公开联系方式");
  if (q.hasHandles) add("social", "已有社媒账号，读取公开资料");
  if (/背调|调查|资料|产品线|investigat|research/.test(text)) add("content", "背调需要官网正文作为证据");
  if (/门店|零售|超市|餐|酒店|工程|安装|本地|批发|distributor|retail|store|shop|hotel|restaurant|contractor|wholesal/.test(text))
    add("maps", "本地实体商家在地图上覆盖最好");
  if (/海关|进口记录|提单|customs|bill of lading|importer/.test(text)) add("customs", "要有真实进口记录的买家");
  if (/品牌|进口商|采购|制造|b2b|brand|importer|manufactur|buyer|procure/.test(text)) add("linkedin", "B2B 公司在 LinkedIn 上信息较全");
  if (/whatsapp|wa\b|whats app/.test(text)) add("whatsapp", "要找公开 WhatsApp 频道或群");
  if (/facebook|脸书|\bfb\b/.test(text)) add("facebook", "目标有 Facebook 公共主页");
  if (/社媒|网红|instagram|dtc|独立站|网店|e-?commerce/.test(text)) add("social", "DTC/网店类买家活跃在社媒");
  add("maps", "通用：按关键词 + 城市铺量");
  add("search", "通用：搜索引擎摸底（结果需核实）");
  return out.slice(0, 4);
}

/* ---------------- 深度模式：「已启用的渠道」 ---------------- */

export type EnabledChannel = { id: string; label: string; mode: "leads" | "evidence"; needs: string[] };

/**
 * 「已启用的渠道」——此刻真的能跑的那些。
 *
 * 2.0 没有一张「渠道开关」表，能不能跑只取决于两件事：
 *  1. 外部采集服务配置了（没配 token 时任何 actor 都调不动，渠道全是摆设）；
 *  2. 渠道自带预置 actor（要现搜 actor 才能跑的不算「已启用」，模型一走就卡住）。
 *
 * 渠道各自的必填参数（关键词 / 地区 / 官网 / 账号）由模型从用户这句话里取。
 * 缺参数的渠道不是「没启用」，而是这一轮用不上——要如实告诉用户缺什么，不能编一条结果凑数。
 */
export function enabledChannels(): EnabledChannel[] {
  if (!apifyConfigured()) return [];
  return CHANNELS.filter((c) => c.actors.length > 0).map((c) => ({
    id: c.id,
    label: c.label,
    mode: c.mode,
    needs: [...c.needs] as string[],
  }));
}

/** 给系统提示用的一行渠道清单，例如「地图 / 地点（maps，需要 keywords+location）、…」 */
export function enabledChannelLine(list: EnabledChannel[] = enabledChannels()): string {
  if (!list.length) return "（当前一个渠道都跑不了：服务端没有配置外部采集服务的 API Token）";
  return list.map((c) => `${c.label}（${c.id}${c.needs.length ? `，需要 ${c.needs.join(" + ")}` : ""}）`).join("、");
}
