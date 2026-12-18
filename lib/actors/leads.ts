/**
 * 把 actor 数据集的行变成“带来源与可信度的线索”，并合并进客户库。
 *
 * 原则：
 * - 只用数据集里真实出现的字段；不猜邮箱、不补全公司名以外的任何东西。
 * - 可信度规则写死、可解释（见 confidenceOf），理由一并存进证据，前端可展示。
 * - 合并时只填空字段，不覆盖用户已有的数据；多余的邮箱/网站进 altEmails/altWebsites。
 * - 同一公司多渠道命中：每次命中一条 lead_sources；customers 上的 channel/sourceUrl/confidence 取最强的一条。
 */
import { sharedMailbox } from "../email-kind";
import { rankBuyerContactCandidates } from "../buyer-contact-candidates";
import { betterEmail, excludedMailboxReason, junkMailboxReason, rankEmails, SHORTENER_DOMAIN } from "@/lib/email-kind";
import { normalizeEmail } from "@/lib/email-normalize";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";
import { recordCustomerEvent } from "@/lib/customers";
import { sameCountry, countryIso } from "@/lib/markets";
import type { Channel, Confidence } from "./catalog";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
const first = (row: Json, keys: string[]) => {
  for (const k of keys) {
    const v = str(row[k]);
    if (v) return v;
  }
  return "";
};

/** 免费邮箱判定搬到 lib/free-mail.ts（搜索层也要用，避免把 db 拉进去）；这里保留同名导出给老代码 */
import { FREE_MAIL } from "@/lib/free-mail";
export { FREE_MAIL };

export function hostOf(url: string) {
  if (!url) return "";
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}
export const domainOfEmail = (e: string) => (e.split("@")[1] ?? "").toLowerCase().replace(/^www\./, "");

const MULTI_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "com.sa", "net.sa", "org.sa", "com.au", "co.za", "com.br", "com.tr",
  "co.jp", "com.mx", "co.in", "com.eg", "com.ar", "co.nz", "com.cn", "com.hk", "com.tw", "com.sg",
  "co.kr", "com.my", "co.id", "com.ng", "co.ke",
]);

/** 去掉 www、land.、sa. 这类子域，留可注册域名，用来合并同一家公司。 */
export function registrableDomain(host: string) {
  const h = host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (!h.includes(".")) return h;
  const parts = h.split(".").filter(Boolean);
  const last2 = parts.slice(-2).join(".");
  if (MULTI_TLDS.has(last2) && parts.length >= 3) return parts.slice(-3).join(".");
  return parts.length >= 2 ? last2 : h;
}

/**
 * 同一品牌的另一个域名（0072）：官网 archisite.sa 公开的邮箱是 info@archi-site.test，以前因为主域名不同被丢掉。
 * 去掉后缀和连字符后品牌名一样（且至少 4 个字母）才算，不会把别家公司的邮箱收进来。
 */
export function sameBrandDomain(emailDomain: string, siteHost: string) {
  const brand = (h: string) => {
    const r = registrableDomain(h);
    return r.split(".")[0]!.replace(/[^a-z0-9]/g, "");
  };
  const a = brand(emailDomain);
  const b = brand(siteHost);
  return a.length >= 4 && a === b;
}

export function nameSimilar(a: string, b: string) {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const ta = na.split(" ").filter((w) => w.length > 2);
  const tb = new Set(nb.split(" ").filter((w) => w.length > 2));
  if (!ta.length || !tb.size) return false;
  const inter = ta.filter((w) => tb.has(w)).length;
  return inter / Math.min(ta.length, tb.size) >= 0.6;
}

function hostishName(name: string) {
  const n = name.trim().toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(n);
}

/** 平台/社交/地图域名：出现在 website 字段里也不代表公司官网 */
const NOT_COMPANY_SITE = /(^|\.)(google\.[a-z.]+|goo\.gl|facebook\.com|instagram\.com|linkedin\.com|twitter\.com|x\.com|youtube\.com|tiktok\.com|wa\.me|whatsapp\.com|linktr\.ee|yelp\.[a-z.]+|tripadvisor\.[a-z.]+|amazon\.[a-z.]+|alibaba\.com|apify\.com)$/;

/**
 * 目录站 / 黄页 / 企业名录 / 点评站。
 *
 * 这些域名出现在 `website` 字段里，说明数据源给的是「这家公司在某个目录上的页面」，不是公司官网。
 * 留着它的后果不只是评分失真：轮次判定会把它当成「等官网正文」的一家公司，于是整轮卡住
 * （2026-11-22 一次 `mapquest.com` 卡了 4 小时；11-24 同一家又卡在 `mapquest.com` 上，
 * 还顺手给 `directory-example@mapquest.com` 发了一封开发信）。
 *
 * 只收「一眼就是目录」的域名，宁缺勿滥：误把一个真公司判成目录站，会直接丢掉它的官网。
 */
const DIRECTORY_SITE =
  /(^|\.)(mapquest\.[a-z.]+|yelp\.[a-z.]+|yellowpages\.[a-z.]+|yellowbook\.com|whitepages\.com|manta\.com|bbb\.org|dnb\.com|opencorporates\.com|thomasnet\.com|kompass\.[a-z.]+|europages\.[a-z.]+|indiamart\.com|tradeindia\.com|made-in-china\.com|globalsources\.com|brownbook\.net|hotfrog\.[a-z.]+|cylex\.[a-z.]+|chamberofcommerce\.com|foursquare\.com|nextdoor\.com|zoominfo\.com|crunchbase\.com|glassdoor\.[a-z.]+|indeed\.[a-z.]+|trustpilot\.com|yellow\.ee)$/;

/** 目录站/黄页：抓它抓不出公司自己的业务，也不该为它排「等官网正文」 */
export const isDirectorySite = (host: string) => Boolean(host) && DIRECTORY_SITE.test(host.toLowerCase());

/** 短链/跳转（tinyurl、bit.ly…）：不是公司官网，跟到底也常常只是黄页或联盟页 */
export const isShortLink = (host: string) => Boolean(host) && SHORTENER_DOMAIN.test(host.toLowerCase().replace(/^www\./, ""));

export const isCompanySite = (host: string) => Boolean(host) && host.includes(".") && !NOT_COMPANY_SITE.test(host) && !isDirectorySite(host) && !isShortLink(host);

/** 搜索结果里的榜单、名录、文章、PDF、B2B 平台页不是公司本身，不进客户库。 */
export function listingResult(title: string, description: string, url: string) {
  const text = `${title} ${description}`;
  if (/\.pdf($|\?)/i.test(url) || /\/(blog|news|article|articles|insights|list|lists|directory|top-\d+)[/-]/i.test(url)) return true;
  return /\b(top\s*\d+|\d+\s+(best|top|leading)|best\s+\w+(\s+\w+)?\s+(companies|suppliers|manufacturers)|directory|list of|ranked|businesses in|marketplace|pdf|looking for|how to|guide to|near me)\b/i.test(text);
}

/** SEO 标题（“Hotel Linen | Hotel Supplies Saudi Arabia | Al Ikhlas”）里挑出和域名对得上的那段当公司名。 */
export function brandFromTitle(title: string, host: string) {
  const letters = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
  // sa.samplelinen.com / en.brand.com 这类国家或语言子域名，取后面那段当品牌
  const labels = host.replace(/^www\./, "").split(".");
  const first = labels[0] || "";
  const stem = letters(labels.length > 2 && (first.length <= 3 || /^(shop|store|en|ar|ksa)$/i.test(first)) ? labels[1] || first : first);
  const parts = title.split(/\s[|–—-]\s|\s\|\s|\|/).map((x) => x.trim()).filter(Boolean);
  const hit = parts.find((part) => {
    const l = letters(part);
    return l.length >= 3 && stem.length >= 3 && (stem.includes(l) || l.includes(stem));
  });
  if (hit) return hit;
  return parts.length === 1 && parts[0]!.split(/\s+/).length <= 5 ? parts[0]! : stem ? stem.charAt(0).toUpperCase() + stem.slice(1) : title;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}/g;
/** 过滤掉图片文件名、示例地址、平台系统邮箱这类“像邮箱但不是联系人”的字符串 */
export function cleanEmails(list: unknown[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    // 先还原 URL 编码、去空白和包裹符号：页面里抓到的 "%20support@xdemo.test" 是脏的，不能直接发
    const e = normalizeEmail(raw);
    if (!e) continue;
    if (/\.(png|jpe?g|gif|webp|svg)$/.test(e)) continue;
    /**
     * 2026-11-27：原来这里是 example/sentry/wixpress/noreply 一串手写清单，
     * 漏掉了社媒账号名（facebook@ 自己公司的域名）和拼接垃圾（emailhello@），
     * 于是它们进了客户库、也发出去了，最后靠 DSN 退信才发现。
     * 统一走 junkMailboxReason + excludedMailboxReason，新增词只改一处。
     */
    if (junkMailboxReason(e) || excludedMailboxReason(e)) continue;
    // 目录站自己的邮箱（directory-example@mapquest.com）不是客户邮箱：数据源把「某公司在黄页上的页面」
    // 当成公司信息给了我们，页面上的联系地址属于黄页本身，发给它等于给地图网站发开发信
    if (isDirectorySite(domainOfEmail(e))) continue;
    out.add(e);
  }
  return [...out].slice(0, 10);
}

export type Candidate = {
  companyName: string;
  website: string;
  emails: string[];
  phone: string;
  country: string;
  sourceUrl: string;
  /** 原始字段快照（截断） */
  evidence: Json;
  fields: string[];
  confidence: Confidence;
  reasons: string[];
  tags: string[];
  /** 名称是从标题/域名推出来的（不是数据源的“公司名”字段） */
  nameInferred: boolean;
  /** 用于 ICP 相关度判断的文本（类目、简介） */
  text: string;
};

function snapshot(row: Json, max = 4000): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(row)) {
    if (/^(html|screenshot|imageUrls?|images|reviews|reviewsDistribution|popularTimes|.*Histogram)$/i.test(k)) continue;
    if (typeof v === "string") out[k] = v.length > 500 ? `${v.slice(0, 500)}…` : v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 10);
    else out[k] = v;
    if (JSON.stringify(out).length > max) {
      delete out[k];
      out._truncated = true;
      break;
    }
  }
  return out;
}

/**
 * 可信度规则（打分 → 档位）：
 *   +2 公司域名邮箱且与官网同域   +1 有官网（非平台域名）   +1 有电话
 *   +1 数据源的“公司名”字段（不是标题/域名推的）   +1 结构化目录渠道（地图/LinkedIn/海关/官网联系方式）
 *   −1 邮箱是从正文里识别出来的   −1 只有搜索结果标题
 *   ≥4 高，2–3 中，其余低。
 */
export function confidenceOf(c: Omit<Candidate, "confidence" | "reasons">, channel: Channel, fromText: boolean) {
  let score = 0;
  const reasons: string[] = [];
  const host = hostOf(c.website);
  const sameDomain = c.emails.some((e) => host && domainOfEmail(e) === host);
  if (sameDomain) {
    score += 2;
    reasons.push("邮箱与官网同域");
  } else if (c.emails.some((e) => !FREE_MAIL.has(domainOfEmail(e)))) {
    score += 1;
    reasons.push("企业域名邮箱");
  }
  if (isCompanySite(host)) {
    score += 1;
    reasons.push("有官网");
  }
  if (c.phone) {
    score += 1;
    reasons.push("有电话");
  }
  if (!c.nameInferred) {
    score += 1;
    reasons.push("数据源提供公司名");
  }
  if (["maps", "linkedin", "customs", "contacts"].includes(channel.id)) {
    score += 1;
    reasons.push("结构化渠道");
  }
  if (fromText && c.emails.length) {
    score -= 1;
    reasons.push("邮箱从正文识别");
  }
  if (channel.id === "search") {
    score -= 1;
    reasons.push("搜索结果仅为候选");
  }
  let confidence: Confidence = score >= 4 ? "high" : score >= 2 ? "medium" : "low";
  if (!c.emails.length && !c.phone && !isCompanySite(host)) {
    confidence = "low";
    reasons.push("没有任何联系方式");
  }
  return { confidence, reasons };
}

/* ---------------- 海关：先找供应商，再拿它的全球买家 ----------------
 *
 * ImportYeti 的「公司」搜索是**按公司名**匹配的：拿产品词去查 `type:"company"` 永远是 0 条
 * （实测 `search?q=pet+bowl&type=company` → couldn't find，`q=petco&type=company` → 正常出列表；
 * actor 官方 FAQ 也写着「几乎每个空结果都是拿产品词当公司名查」）。
 *
 * 所以方向反过来：用报关品名查**供应商**（`type:"supplier"`），再从供应商行里取它的买家。
 *
 * 买家的字段位置（2026-11-29 实测 `silentflow/importyeti-scraper` 的 `type:"supplier"` 输出）：
 *   - `topTradingPartners[]` —— **主源**，交易对手，12 个字段：
 *     `name / url / country / countryCode / address / city / totalShipments / shipments12m /
 *      weightKg / teu / hsCodes / productDescription`；
 *   - `notifyParties[]` —— 辅源，同一条提单上的通知方：
 *     `name / url / address / shipments / shipments12m / isInternal`（**无国家码**，只能按地址判）；
 *   - `recentBols[].Consignee_Name` —— **旧字段，这个版本已经不再返回**（silentflow 整行没有
 *     `recentBols`、也没有 `notifyPartyTable`/`hsCodeSummary`）。保留分支只为防 actor 回滚。
 *
 * 2026-11-29 之前的解析只留了 name + countryCode + totalShipments + hsCodes 四个，另外八个
 * （真实申报品名、买家 ImportYeti 页、地址、城市、近 12 个月票数、TEU、重量）在解析时就丢了，
 * 背调里只剩一句「N 票到港」。而且 `products` 取的是 HS 编码串（"3926.90, 9503.00"），
 * 不是品名 —— 背调模型看到的「产品」是一串数字，等于没看到。
 *
 * 另：以前只收 `countryCode === "US"` 的交易对手。海关查的是供应商，拆出来的是它的**全球**买家，
 * 按美国一刀切会把加拿大/墨西哥/欧洲的买家整条丢掉。现在只排两类：供应商本国（多半是同集团工厂
 * 或国内代理），以及货代/清关行。
 *
 * 之前只读 `recentBols[].Consignee_Name`，于是 40 条供应商行（run f0611188 / 243b1991）里
 * 明明躺着 54 个美国实体（含 Barkbox、Artesana Import）却一个都没拆出来，5 次调用 $0.32 全白花。
 * 注释里旧版的「收货人里有 Chewy、Tractor Supply」来自 ImportYeti **网页版**的提单页，
 * 不是 actor 的返回字段——照着网页的字段名写代码，就会一直拿到空数组。
 *
 * 提单上的 notify party 大头是货代和清关行，`topTradingPartners` 里也混着（供应商的同一批提单上
 * 有买家的清关代理）。这类必须排掉，否则名单会被 PSP Logistics / Flexport 之流占满。
 */

/** 一个供应商最多取几个买家：同一家会在多条提单里重复出现，前几家够用了 */
const BUYERS_PER_SUPPLIER = 6;
/** 提单里不是公司名的占位符（ImportYeti 原文里真的会出现 "Missing in source document"） */
const NOT_A_COMPANY = /^(missing in source document|unknown|n\/?a|none|null|see all|view all|-+)$/i;
/**
 * 货代、清关行、报关行、堆场、船公司：提单上极常见，但不是买家。
 * 后半段是照名字能认出来的大货代/船公司 —— "Flexport"、"Expeditors" 这类名字里没有
 * logistics/freight 字样，只靠前半段永远排不掉，实测 Flexport International 就当过买家。
 */
const FORWARDER =
  /\b(logistic|logistics|shipping|freight|forwarder|forwarding|express|cargo|transport|transportation|trucking|broker|brokerage|customs|consolidat\w*|nvocc|3pl|gls|maritime|lines?|supply chain|warehous\w*|flexport|expeditors|kuehne|nagel|schenker|dsv|ceva|panalpina|maersk|hapag|cosco|one line)\b/i;
/** notifyPartyTable 只给地址，没有国家码 */
const US_ADDR = /(?:^|[\s,;])(?:us|usa|u\.s\.a?\.?|united states(?: of america)?)(?:[\s,;.]|$)/i;

/** 提单串里申报品名最多留多少字：真实品名之后全是地址/货代名噪声，留长了只会误导背调 */
const MAX_PRODUCTS = 140;

/**
 * 一条 `topTradingPartners[]` 记录（12 个字段全留，别再加「只取够用的几个」）。
 * 唯一例外是 `totalShipments` 会在同一买家出现多次时累加。
 */
type CustomsPartner = {
  name: string;
  /** 买家自己的 ImportYeti 页（https://www.importyeti.com/company/xxx） */
  url: string;
  /** 规范化后的国家码（US / CA / DE…）；拿不到码时存原始国名 */
  country: string;
  /** 原始国名（"United States"），写进背调比 "US" 好读 */
  countryName: string;
  city: string;
  address: string;
  /** 累计票数：这家买家在该供应商的提单里一共出现多少次 */
  shipments: number;
  /** 近 12 个月票数：判断「还在不在进货」比累计票数有用 */
  shipments12m: number;
  teu: number;
  weightKg: number;
  /** 提单 HS 编码（"3926.90"） */
  hsCodes: string[];
  /** HS 编码反查出来的品类（"39 Plastics"），品名为空时兜底当产品词 */
  categories: string[];
  /** 申报品名（`productDescription` 原文前段） */
  products: string;
};

const nameKey = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * ImportYeti 的国家写法不统一：交易对手给 `country: "United States"`，提单地址给
 * `"United States of America"`，两处都要能落到 `US` —— 否则 `sameCountry()` 认不出来，
 * 美国买家会被市场国过滤掉（找官网、找人、写信全都不跑）。
 */
const partnerCountry = (raw: string) => {
  const v = raw.trim();
  if (!v) return "";
  if (/^(?:us|u\.?s\.?a?\.?|united states(?: of america)?)$/i.test(v)) return "US";
  return countryIso(v) || v;
};

/** 提单 HS 编码 → 供应商档案的章节描述（"3926.90" 取 `row.hsCodes` 里 "39 Plastics" 那条） */
function hsCategoriesOf(row: Json, codes: string[]) {
  const chapters = [
    ...(Array.isArray(row.hsCodes) ? row.hsCodes : []),
    ...(Array.isArray(row.hsCodeSummary) ? row.hsCodeSummary : []),
  ]
    .map(obj)
    .map((h) => ({ code: str(h.code), description: str(h.description) }))
    .filter((h) => h.code && h.description)
    // 长码优先匹配，免得更短的 "3" 把 "39" 吃掉
    .sort((a, b) => b.code.length - a.code.length);
  const out: string[] = [];
  for (const code of codes) {
    const hit = chapters.find((h) => code.startsWith(h.code));
    const label = hit ? `${hit.code} ${hit.description}` : code;
    if (!out.includes(label)) out.push(label);
  }
  return out.slice(0, 5);
}

/**
 * 提单申报品名是拼串出来的：真实品名后面常黏着地址、货代名、船名。
 * 实测 `"Puppy Pads Also Damco Distributionservices Gum Court Chesapeake Dcm Nfk Damco"`、
 * `"Pet Supply Issue Seaway Show Fcl Door Tot Pkgs"`、`"Padspo Also Party Boc International
 * Global Logistics Leader Drydock Avenue"`。整段塞给背调，模型会把这家买家当成物流公司，
 * 所以只取第一段「像品名」的部分（`Also` / `Tobe Continued` / `Issue` 之后都是拼串噪声）。
 */
function tidyProducts(raw: string) {
  const s = raw.replace(/\s+/g, " ").trim();
  if (!s) return "";
  const cut = s.search(/\s+(?:also|tobe continued|to be continued|continued|issue)\s+/i);
  const head = (cut > 0 ? s.slice(0, cut) : s).trim();
  return (head || s).slice(0, MAX_PRODUCTS).replace(/[\s,;]+$/, "");
}

/** 供应商行 → 它的全球买家。主源交易对手，辅源通知方，最后才是旧提单收货人字段。 */
export function customsBuyersOf(row: Json): CustomsPartner[] {
  const supplierKey = nameKey(str(row.name));
  const supplierCountry = countryIso(str(row.countryCode) || str(row.country));
  const out = new Map<string, CustomsPartner>();
  /** 供应商的品牌首词：同集团在 ImportYeti 里常以 "Xxx Bowl Mills" / "Xxx Pulverizers" 两种名字出现 */
  const supBrand = supplierKey.split(" ")[0] ?? "";
  /** counts = true 时累加票数（提单口径）；false 只补空缺，避免两个来源把同一家的票数算两遍 */
  const put = (next: CustomsPartner, counts = true) => {
    const name = next.name.replace(/\s+/g, " ").trim();
    const key = nameKey(name);
    if (key.length < 3 || key === supplierKey) return;
    if (NOT_A_COMPANY.test(name) || FORWARDER.test(name)) return;
    // 同一供应商的关联公司（换后缀、换公司类型）不是买家，发信只会发给它自己的分公司
    if (supBrand.length >= 4 && key.split(" ")[0] === supBrand) return;
    // 供应商本国的交易对手（中国供应商的中国对手方）多半是同集团工厂或国内代理，不是出口买家。
    // 这一条不是「美国过滤」：加拿大、墨西哥、欧洲、中东的买家照收。
    if (supplierCountry && countryIso(next.country) === supplierCountry) return;
    const prev = out.get(key);
    if (!prev) {
      out.set(key, { ...next, name: name.slice(0, 160), shipments: Math.max(1, next.shipments) });
      return;
    }
    if (counts) prev.shipments += Math.max(1, next.shipments);
    prev.shipments12m = Math.max(prev.shipments12m, next.shipments12m);
    prev.teu = Math.max(prev.teu, next.teu);
    prev.weightKg = Math.max(prev.weightKg, next.weightKg);
    if (!prev.products && next.products) prev.products = next.products;
    if (!prev.url && next.url) prev.url = next.url;
    if (!prev.city && next.city) prev.city = next.city;
    if (!prev.address && next.address) prev.address = next.address;
    if (!prev.country && next.country) {
      prev.country = next.country;
      prev.countryName = next.countryName;
    }
    for (const c of next.hsCodes) if (!prev.hsCodes.includes(c)) prev.hsCodes.push(c);
    for (const c of next.categories) if (!prev.categories.includes(c)) prev.categories.push(c);
  };

  // ① 交易对手：supplier 档案里就是「这家供应商在给谁发货」，12 个字段全留
  for (const raw of Array.isArray(row.topTradingPartners) ? row.topTradingPartners : []) {
    const p = obj(raw);
    const codes = (Array.isArray(p.hsCodes) ? p.hsCodes : []).map(str).filter(Boolean);
    const code = str(p.countryCode) || str(p.addressCountryCode);
    const name = str(p.country);
    put({
      name: str(p.name),
      url: str(p.url),
      country: partnerCountry(code) || partnerCountry(name),
      countryName: name || code,
      city: str(p.city),
      address: str(p.address),
      shipments: Number(p.totalShipments) || 0,
      shipments12m: Number(p.shipments12m) || 0,
      teu: Number(p.teu) || 0,
      weightKg: Number(p.weightKg) || 0,
      hsCodes: codes,
      categories: hsCategoriesOf(row, codes),
      products: tidyProducts(str(p.productDescription)),
    });
  }

  /**
   * ② 通知方：同一条提单上的 notify party，只有地址、没有国家码 → 按地址串判美国。
   * 字段名两家 actor 不一样，两个数组都读（重复的靠 put(counts=false) 只补空缺，不会把票数算两遍）：
   *   - `zen-studio/importyeti-scraper` → `notifyPartyTable[]`，名字字段叫 `notifyParty`
   *   - `silentflow/importyeti-scraper` → `notifyParties[]`，名字字段叫 `name`
   */
  const notifyRows = [
    ...(Array.isArray(row.notifyPartyTable) ? row.notifyPartyTable : []),
    ...(Array.isArray(row.notifyParties) ? row.notifyParties : []),
  ];
  for (const raw of notifyRows) {
    const p = obj(raw);
    // isInternal=true 是供应商自己的关联方，不是买家
    if (p.isInternal === true) continue;
    if (!US_ADDR.test(str(p.address))) continue;
    put(
      {
        name: str(p.notifyParty) || str(p.name),
        url: str(p.url),
        country: "US",
        countryName: "United States",
        city: "",
        address: str(p.address),
        shipments: Number(p.shipments) || 0,
        shipments12m: Number(p.shipments12m) || 0,
        teu: 0,
        weightKg: 0,
        hsCodes: [],
        categories: [],
        products: "",
      },
      false,
    );
  }
  const sorted = () =>
    [...out.values()].sort((a, b) => b.shipments - a.shipments || b.shipments12m - a.shipments12m).slice(0, BUYERS_PER_SUPPLIER);
  if (out.size) return sorted();

  // ③ 旧字段兜底：当前 actor 版本不返回 Consignee，只在别的来源全空、或 actor 回滚时用
  for (const raw of Array.isArray(row.recentBols) ? row.recentBols : []) {
    const bol = obj(raw);
    const name = (str(bol.Consignee_Name) || str(bol.consigneeName)).replace(/\s+/g, " ").trim();
    const country = str(bol.company_address_country) || str(bol.Consignee_Country) || str(bol.company_address_loc);
    put({
      name,
      url: "",
      country: partnerCountry(country),
      countryName: country,
      city: "",
      address: "",
      shipments: 1,
      shipments12m: 0,
      teu: 0,
      weightKg: 0,
      hsCodes: [],
      categories: [],
      products: tidyProducts(str(bol.Product_Description)),
    });
  }
  return sorted();
}

type SupplierStat = {
  totalShipments: number;
  shipments12m: number;
  mostRecentShipment: string;
  topExitPort: string;
  topEntryPort: string;
  yoyGrowthPercent: number;
};

/**
 * 背调只读 evidence 里的 `markdown / text / description / about / biography / categoryName / tagline`
 * （见 `lib/apply-research.ts` 的 sourceText 和 `lib/research-report.ts` 的同名函数）。
 * 海关证据以前只有 `via / supplier / shipments / products` 这类结构化字段，一个都对不上，
 * 于是「查了海关」在报告里等于零贡献 —— 花了钱，背调一个字都没用上。
 * 这里拼一段人话：既给背调读，也给界面上的人看。
 */
function customsNarrative(b: CustomsPartner, ctx: { supplierName: string; supplierCountry: string; sup: SupplierStat }) {
  const s = ctx.sup;
  const where = [b.city, b.countryName || b.country].filter(Boolean).join(", ");
  const route = [s.topExitPort, s.topEntryPort].filter(Boolean).join(" → ");
  const growth = Number.isFinite(s.yoyGrowthPercent) ? `、同比 ${s.yoyGrowthPercent}%` : "";
  return (
    [
      `海关提单：${b.name}${where ? `（${where}）` : ""}是供应商 ${ctx.supplierName}${ctx.supplierCountry ? `（${ctx.supplierCountry}）` : ""}的提单交易对手`,
      `累计 ${b.shipments} 票${b.shipments12m ? `、近 12 个月 ${b.shipments12m} 票` : ""}`,
      b.products ? `申报品名「${b.products}」` : "",
      b.categories.length ? `HS 品类 ${b.categories.join(" / ")}` : "",
      b.teu ? `${b.teu} TEU、${Math.round(b.weightKg / 1000)} 吨` : "",
      s.mostRecentShipment ? `该供应商最近一票 ${s.mostRecentShipment.slice(0, 10)}` : "",
      route ? `航线 ${route}` : "",
      s.shipments12m ? `同一供应商近 12 个月共 ${s.shipments12m} 票${growth}` : "",
    ]
      .filter(Boolean)
      .join("；") + "。"
  );
}

/** 一行供应商 → 0..n 个买家候选（没有提单收货人就一个都不出，绝不把供应商自己当买家） */
export function customsBuyerCandidates(channel: Channel, supplier: Json): Candidate[] {
  const buyers = customsBuyersOf(supplier);
  if (!buyers.length) return [];
  const supplierName = str(supplier.name) || "未知供应商";
  const supplierCountry = countryIso(str(supplier.countryCode) || str(supplier.country)) || str(supplier.country);
  const detail = str(supplier.detailUrl) || str(supplier.url);
  const sourceUrl = detail
    ? (/^https?:\/\//i.test(detail) ? detail : `https://www.importyeti.com/${detail.replace(/^\/+/, "")}`)
    : "https://www.importyeti.com/";
  const sup: SupplierStat = {
    totalShipments: Number(supplier.totalShipments) || 0,
    shipments12m: Number(supplier.shipments12m) || 0,
    mostRecentShipment: str(supplier.mostRecentShipment),
    topExitPort: str(supplier.topExitPort),
    topEntryPort: str(supplier.topEntryPort),
    yoyGrowthPercent: Number(supplier.yoyGrowthPercent),
  };
  return buyers.map((b) => {
    const narrative = customsNarrative(b, { supplierName, supplierCountry, sup });
    const base = {
      companyName: b.name,
      website: "",
      emails: [],
      phone: "",
      country: b.country,
      sourceUrl,
      evidence: snapshot({
        via: "海关提单交易对手",
        // 必须在前面：snapshot 超长时按顺序丢 key，这段是背调唯一的入口
        text: narrative,
        supplier: supplierName,
        supplierCountry: supplierCountry || undefined,
        supplierUrl: sourceUrl,
        supplierShipments: sup.totalShipments || undefined,
        supplierShipments12m: sup.shipments12m || undefined,
        supplierRecentShipment: sup.mostRecentShipment || undefined,
        supplierYoY: Number.isFinite(sup.yoyGrowthPercent) ? sup.yoyGrowthPercent : undefined,
        shipments: b.shipments,
        shipments12m: b.shipments12m || undefined,
        country: b.country || undefined,
        city: b.city || undefined,
        address: b.address || undefined,
        products: b.products || undefined,
        hsCodes: b.hsCodes.length ? b.hsCodes : undefined,
        categories: b.categories.length ? b.categories : undefined,
        teu: b.teu || undefined,
        weightKg: b.weightKg || undefined,
        partnerUrl: b.url || undefined,
        // topTradingPartners[] 那条记录的 12 个字段，原样留一份，接口/报告都能取到
        partner: {
          name: b.name,
          url: b.url || undefined,
          country: b.countryName || b.country || undefined,
          countryCode: b.country || undefined,
          address: b.address || undefined,
          city: b.city || undefined,
          totalShipments: b.shipments,
          shipments12m: b.shipments12m || undefined,
          teu: b.teu || undefined,
          weightKg: b.weightKg || undefined,
          hsCodes: b.hsCodes.length ? b.hsCodes : undefined,
          productDescription: b.products || undefined,
        },
      }),
      fields: ["companyName", "country"],
      tags: [...channel.tags, `${b.shipments} 票到港`, ...(b.shipments12m ? [`近 12 月 ${b.shipments12m} 票`] : [])],
      nameInferred: false,
      // 背调靠这段判断「这家是不是真在进口这个品类」，比公司的自我介绍可信
      text: narrative,
    };
    return { ...base, ...confidenceOf(base, channel, false) };
  });
}

/** 一行数据 → 0..n 个候选（搜索结果一行里有多条 organicResults） */
export function extract(channel: Channel, raw: unknown): Candidate[] {
  const rawRow = obj(raw);
  if (!Object.keys(rawRow).length) return [];
  const author = obj(rawRow.authorMeta);
  const row = Object.keys(author).length
    ? {
        ...rawRow,
        name: str(rawRow.name) || str(author.nickName) || str(author.name),
        biography: str(rawRow.biography) || str(author.signature),
        website: str(rawRow.website) || str(author.bioLink),
        profileUrl: str(rawRow.profileUrl) || str(author.profileUrl),
      }
    : rawRow;

  // 海关：actor 查的是「供应商」，一行要拆成它的多个买家（各国都收，不只美国）。
  // 只有明确是供应商（或带提单、又没标成 company）的行才拆；标成 company 的行仍按老路子当一家公司。
  const customsKind = str(row.type).toLowerCase();
  if (channel.id === "customs" && (customsKind === "supplier" || (customsKind !== "company" && Array.isArray(row.recentBols)))) {
    return customsBuyerCandidates(channel, row);
  }

  // 搜索引擎：每页一行，展开 organicResults
  if (Array.isArray(row.organicResults)) {
    return (row.organicResults as unknown[]).slice(0, 20).flatMap((r) => {
      const o = obj(r);
      const url = str(o.url);
      const host = hostOf(url);
      if (!isCompanySite(host)) return [];
      if (listingResult(str(o.title), str(o.description), url)) return [];
      const base = {
        companyName: brandFromTitle(str(o.title), host).slice(0, 120) || host,
        website: `https://${host}`,
        emails: [],
        phone: "",
        country: "",
        sourceUrl: url,
        evidence: snapshot({ title: o.title, url, description: o.description, query: obj(row.searchQuery).term }),
        fields: ["companyName", "website"],
        tags: [...channel.tags],
        nameInferred: true,
        text: `${str(o.title)} ${str(o.description)}`,
      };
      return [{ ...base, ...confidenceOf(base, channel, false) }];
    });
  }

  const isText = typeof row.text === "string" || typeof row.markdown === "string";
  const text = str(row.text) || str(row.markdown);
  const fromText = isText && !Array.isArray(row.emails) && !row.email;

  const sourceUrl = first(row, ["url", "placeUrl", "profileUrl", "linkedinUrl", "pageUrl", "facebookUrl", "channelUrl", "inviteUrl", "inputUrl", "originalStartUrl", "link", "detailUrl"]);
  const listedSite = first(row, ["website", "companyWebsite", "externalUrl", "domain", "websiteUrl"]);
  let website = listedSite;
  if (!website && (channel.id === "contacts" || channel.id === "content")) website = first(row, ["originalStartUrl", "url"]);
  const host = hostOf(website);
  if (website && !isCompanySite(host)) website = "";

  // 官网正文里的邮箱只认与该官网同一主域的（info@brand.com），避免把页面上别家的地址当成客户邮箱。
  const siteReg = registrableDomain(host);
  const pageEmails =
    fromText && channel.id === "content" && siteReg
      ? (text.match(EMAIL_RE) ?? []).filter((e) => registrableDomain(domainOfEmail(e.toLowerCase())) === siteReg)
      : [];
  const emails = cleanEmails([
    ...(Array.isArray(row.emails) ? (row.emails as unknown[]) : []),
    row.email, row.businessEmail, row.public_email, row.contactEmail,
    ...(fromText && channel.id !== "content" ? text.match(EMAIL_RE) ?? [] : []),
    ...pageEmails,
  ]);
  const phones = [...(Array.isArray(row.phones) ? (row.phones as unknown[]) : []), row.phone, row.phoneUnformatted, row.phoneNumber, row.businessPhoneNumber];
  // ImportYeti 的电话是脱敏的（"XXX-XXX-X845"），存下来既打不通、又会被 WhatsApp 核验当成真号码去查，
  // 白花一次核验费。真号码里不会出现连续两个 x（"ext. 89" 只有一个）。
  const phone = phones.map(str).find((p) => p && !/x{2,}/i.test(p)) ?? "";
  const listedName = first(row, ["companyName", "company", "organizationName", "businessName", "pageName", "name", "fullName", "title"]);
  const usedTitle = !first(row, ["companyName", "company", "organizationName", "businessName", "name", "fullName"]);
  const metaTitle = str(obj(row.metadata).title);
  const fallbackHost = hostOf(website) || (emails[0] ? domainOfEmail(emails[0]) : "");
  // 正文/联系方式类：页面标题不是公司名，用域名占位并标记为推断
  const nameInferred = !listedName || (isText && usedTitle) || (channel.id === "contacts" && usedTitle);
  const companyName = (nameInferred ? fallbackHost || metaTitle || listedName : listedName).slice(0, 160);
  // 注意海关数据：ImportYeti 的 countryCode 是**这一行的主体所在地**，不是我们跑的「市场国」。
  // 海关现在查的是供应商（type:"supplier"），这里走到的是「标成 company 的行」这条老路；
  // 真正拆买家的是上面的 customsBuyerCandidates()，它按提单里的交易对手/通知方拆，各国都收。
  // 若将来改成 type:"any" 或 searchType:"addresses"，这里必须先按渠道区分，否则会把供应商当成买家。
  const country = first(row, ["country", "countryCode", "addressCountry"]) || str(obj(row.location).country);

  if (!companyName && !website && !emails.length) return [];

  const fields = [
    companyName && !nameInferred && "companyName", website && "website", emails.length && "email", phone && "phone", country && "country",
  ].filter(Boolean) as string[];
  const tags = [...channel.tags];
  // 海关行的价值就在「有真实到港记录」：票数放到标签上，列表里一眼能看出谁是真买家
  if (channel.id === "customs") {
    const shipments = Number(row.totalShipments ?? 0);
    if (Number.isFinite(shipments) && shipments > 0) tags.push(`${shipments} 票到港`);
  }
  if (emails.length && emails.every((e) => FREE_MAIL.has(domainOfEmail(e)))) tags.push("免费邮箱");
  const base = {
    companyName: companyName || fallbackHost,
    website: website ? (/^https?:\/\//i.test(website) ? website : `https://${website}`) : "",
    emails,
    phone,
    country,
    sourceUrl,
    evidence: snapshot(row),
    fields,
    tags,
    nameInferred,
    text: [first(row, ["categoryName", "category", "industry", "biography", "description", "about"]), metaTitle, text.slice(0, 2000)].join(" "),
  };
  return [{ ...base, ...confidenceOf(base, channel, fromText) }];
}

/* ---------------- ICP 匹配度（推断） ---------------- */

/**
 * 0–100，规则：可信度（高 35 / 中 20 / 低 5）+ 可联系（邮箱 20、电话 5、官网 10）
 * + 相关度（“我的公司”产品关键词出现在对方类目/简介里，每命中一个 10，最多 30）。
 * 这是排序参考，不是事实；前端标注“推断”。
 */
export function fitScore(c: Pick<Candidate, "confidence" | "emails" | "phone" | "website" | "text">, productKeywords: string[]) {
  let s = { high: 35, medium: 20, low: 5 }[c.confidence];
  if (c.emails.length) s += 20;
  if (c.phone) s += 5;
  if (c.website) s += 10;
  const text = c.text.toLowerCase();
  const hits = productKeywords.filter((k) => text.includes(k)).length;
  s += Math.min(30, hits * 10);
  return Math.max(0, Math.min(100, s));
}

export function productKeywords(product: string) {
  return [...new Set(product.toLowerCase().split(/[\s,，、;；/|]+/).map((x) => x.trim()).filter((x) => x.length >= 3 || /[一-龥]{2,}/.test(x)))].slice(0, 12);
}

/* ---------------- 合并入库 ---------------- */

const RANK: Record<string, number> = { high: 3, medium: 2, low: 1, "": 0 };
const parse = (s: string): string[] => {
  try {
    const v = JSON.parse(s) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

type Customer = typeof schema.customers.$inferSelect;

/**
 * 匹配已有客户（同一公司）：
 *  1) 任一邮箱相同（含 altEmails）
 *  2) 官网域名相同（含 altWebsites）
 *  3) 邮箱域名 == 对方官网域名（或反过来），免费邮箱除外
 *  4) 公司名 + 国家完全相同（名称是推断出来的不算）
 */
function regsOf(hosts: string[]) {
  return new Set(hosts.map((h) => registrableDomain(h)).filter((h) => h.includes(".")));
}

function domainsConflict(a: string[], b: string[]) {
  const A = regsOf(a);
  const B = regsOf(b);
  if (!A.size || !B.size) return false;
  for (const x of A) if (B.has(x)) return false;
  return true;
}

/** 域名冲突或国家明显不同时不合并，避免把另一座城市的同名店并进来。 */
export function compatibleLead(
  existing: { companyName: string; website: string; country: string; email?: string },
  c: Pick<Candidate, "companyName" | "website" | "country" | "emails" | "nameInferred">,
) {
  const existingHosts = [hostOf(existing.website), domainOfEmail(existing.email || "")].filter((h) => h && !FREE_MAIL.has(h));
  const incomingHosts = [hostOf(c.website), ...c.emails.map(domainOfEmail)].filter((h) => h && !FREE_MAIL.has(h));
  if (domainsConflict(existingHosts, incomingHosts)) return false;
  if (existing.country && c.country && !sameCountry(existing.country, c.country) && regsOf(existingHosts).size && regsOf(incomingHosts).size === 0) return false;
  if (existing.country && c.country && !sameCountry(existing.country, c.country) && !regsOf(existingHosts).size) return false;
  return true;
}

export function matchCustomer<T extends Pick<Customer, "companyName" | "website" | "country" | "email" | "altEmails" | "altWebsites" | "phone">>(
  all: T[], c: Pick<Candidate, "companyName" | "website" | "country" | "emails" | "phone" | "nameInferred">,
): T | undefined {
  const myHosts = [hostOf(c.website)].filter(Boolean);
  const myRegs = regsOf(myHosts);
  const myMailRegs = regsOf(c.emails.map(domainOfEmail).filter((d) => d && !FREE_MAIL.has(d)));
  const of = (x: T) => {
    const emails = [x.email, ...parse(x.altEmails)].map((e) => e.toLowerCase()).filter(Boolean);
    const hosts = [x.website, ...parse(x.altWebsites)].map(hostOf).filter(Boolean);
    return { emails, hosts, regs: regsOf(hosts), mailRegs: regsOf(emails.map(domainOfEmail).filter((d) => d && !FREE_MAIL.has(d))) };
  };
  const rows = all.map((x) => ({ x, a: of(x) })).filter(({ x }) => compatibleLead(x, c));
  const overlap = (left: Set<string>, right: Set<string>) => [...left].some((h) => right.has(h));
  return (
    rows.find(({ a }) => c.emails.some((e) => a.emails.includes(e)))?.x ??
    rows.find(({ a }) => overlap(a.regs, myRegs))?.x ??
    rows.find(({ a }) => overlap(a.mailRegs, myRegs) || overlap(a.regs, myMailRegs))?.x ??
    rows.find(({ x }) => c.phone && samePhone(x.phone, c.phone))?.x ??
    (c.nameInferred
      ? undefined
      : rows.find(({ x }) => nameSimilar(x.companyName, c.companyName) && sameCountry(x.country || "", c.country || ""))?.x)
  );
}

export type ImportResult = {
  added: number;
  updated: number;
  evidenceOnly: number;
  skipped: number;
  customerIds: string[];
  /** 名字已经在库里、没有新建的公司。活动流用来记「跳过重复」。 */
  duplicates: { id: string; companyName: string }[];
};

export async function importCandidates(
  s: TenantRepos,
  run: { id: string; actorId: string; channel: Channel },
  candidates: Candidate[],
  productKw: string[],
): Promise<ImportResult> {
  const res: ImportResult = { added: 0, updated: 0, evidenceOnly: 0, skipped: 0, customerIds: [], duplicates: [] };
  const all = await s.customers.list();
  const now = new Date();

  for (const c of candidates) {
    // 个人 > 部门 > 公共邮箱排好序，收件邮箱用最好的那个（0062）
    c.emails = rankEmails(c.emails);
    let target = matchCustomer(all, c);
    if (!target && run.channel.mode === "evidence") {
      res.skipped++; // 正文类只给已有客户补证据，不凭一页正文新建客户
      continue;
    }

    const score = fitScore(c, productKw);
    const provisionalReason = "采集初判，仅供参考；等待正式背调";
    if (!target) {
      const row = {
        id: crypto.randomUUID(),
        companyName: c.companyName,
        website: c.website,
        email: c.emails[0] ?? "",
        emailConfidence: c.emails.length ? "public_found" : "",
        phone: c.phone,
        country: c.country,
        stage: "新线索",
        source: run.id,
        notes: "",
        updatedAt: now,
        altEmails: JSON.stringify(c.emails.slice(1)),
        altWebsites: "[]",
        channel: run.channel.id,
        sourceUrl: c.sourceUrl,
        confidence: c.confidence,
        tags: JSON.stringify([...new Set(c.tags)]),
        fitScore: score,
        fitReason: provisionalReason,
        qualified: null,
        lastSeenAt: now,
      };
      await s.customers.insert(row);
      await recordCustomerEvent(s, row.id, "created", { source: `采集：${run.channel.label}`, runId: run.id });
      all.push({ ...row, userId: s.userId } as Customer);
      target = all[all.length - 1]!;
      res.added++;
    } else {
      // 只填空字段；多出来的邮箱进 altEmails；可信度/来源取更强的一条。公司名保留原来的，除非原来只是域名。
      const known = new Set([target.email, ...parse(target.altEmails)].map((e) => e.toLowerCase()).filter(Boolean));
      const extra = c.emails.filter((e) => !known.has(e));
      // 原来只有 info@、这次采到了个人或采购邮箱：换成更好的，原来的放进备用邮箱
      const upgrade = target.email && extra[0] && betterEmail(extra[0], target.email) ? extra.shift()! : "";
      const email = upgrade || target.email || extra.shift() || "";
      const altEmails = [...(upgrade ? [target.email] : []), ...parse(target.altEmails), ...extra].slice(0, 20);
      const stronger = RANK[c.confidence]! > (RANK[target.confidence] ?? 0);
      const prevSources = await s.leadSources.list({ where: eq(schema.leadSources.customerId, target.id) });
      const channels = new Set([target.channel, ...prevSources.map((p) => p.channel), run.channel.id].filter(Boolean));
      const tags = new Set([...parse(target.tags), ...c.tags]);
      if (channels.size > 1) tags.add("多渠道命中");
      const keepName = target.companyName && !hostishName(target.companyName);
      const companyName = keepName ? target.companyName : !c.nameInferred && c.companyName ? c.companyName : target.companyName;
      const patch = {
        companyName,
        website: target.website || c.website,
        email,
        ...(email !== target.email ? { emailConfidence: "public_found", emailConfirmedAt: null } : {}),
        phone: target.phone || c.phone,
        country: target.country || c.country,
        altEmails: JSON.stringify(altEmails),
        tags: JSON.stringify([...tags]),
        lastSeenAt: now,
        ...(stronger || !target.confidence ? { confidence: c.confidence, channel: run.channel.id, sourceUrl: c.sourceUrl } : {}),
        updatedAt: now,
      };
      const discovery = run.channel.id === "maps" || run.channel.id === "linkedin" || run.channel.id === "facebook" || run.channel.id === "customs";
      const matchedId = target.id;
      if (discovery && !res.duplicates.some((d) => d.id === matchedId)) res.duplicates.push({ id: matchedId, companyName });
      await s.customers.update(target.id, patch);
      Object.assign(target, patch);
      if (run.channel.mode === "evidence") res.evidenceOnly++;
      else res.updated++;
    }

    const dup = await s.leadSources.count(
      sqlAnd(target.id, run.id, c.sourceUrl),
    );
    if (!dup) {
      await s.leadSources.insert({
        id: crypto.randomUUID(),
        customerId: target.id,
        runId: run.id,
        actorId: run.actorId,
        channel: run.channel.id,
        sourceUrl: c.sourceUrl,
        evidence: JSON.stringify({ ...c.evidence, _confidenceReasons: c.reasons, _nameInferred: c.nameInferred || undefined }),
        fields: JSON.stringify(c.fields),
        confidence: c.confidence,
        tags: JSON.stringify(c.tags),
        createdAt: now,
      });
    }
    if (!res.customerIds.includes(target.id)) res.customerIds.push(target.id);
  }
  return res;
}

const sqlAnd = (customerId: string, runId: string, sourceUrl: string) =>
  and(eq(schema.leadSources.customerId, customerId), eq(schema.leadSources.runId, runId), eq(schema.leadSources.sourceUrl, sourceUrl))!;

const digits = (v: string) => v.replace(/\D/g, "");

function samePhone(a: string, b: string) {
  const da = digits(a);
  const db = digits(b);
  if (da.length < 8 || db.length < 8) return false;
  return da.endsWith(db.slice(-8)) || db.endsWith(da.slice(-8));
}

/** 号码核验结果只更新已有客户，不新建。核验通过且档案没号码时补上，并记一条证据。 */
export async function applyWhatsappChecks(
  s: TenantRepos,
  run: { id: string; actorId: string },
  rows: unknown[],
) {
  const customers = await s.customers.list();
  let updated = 0;
  for (const raw of rows) {
    const row = obj(raw);
    const phone = str(row.phone) || str(row.phoneNumber) || str(row.number);
    const ok = row.isWhatsapp === true || row.exists === true || row.valid === true || row.onWhatsapp === true;
    if (!phone) continue;
    const key = digits(phone);
    if (key.length < 8) continue;
    const email = str(row.email).toLowerCase();
    const company = str(row.companyName) || str(row.company) || str(row.name);
    const hit =
      customers.find((c) => samePhone(c.phone, phone)) ??
      customers.find((c) => email && c.email.toLowerCase() === email) ??
      customers.find((c) => company && c.companyName.toLowerCase() === company.toLowerCase());
    if (!hit) continue;
    const sourceUrl = `whatsapp:${key}`;
    const dup = await s.leadSources.count(sqlAnd(hit.id, run.id, sourceUrl));
    if (!dup) {
      await s.leadSources.insert({
        id: crypto.randomUUID(),
        customerId: hit.id,
        runId: run.id,
        actorId: run.actorId,
        channel: "whatsapp",
        sourceUrl,
        evidence: JSON.stringify({ phone, verified: ok }),
        fields: JSON.stringify(["phone"]),
        confidence: ok ? "high" : "low",
        tags: JSON.stringify(ok ? ["WhatsApp已核验"] : ["WhatsApp未开通"]),
        createdAt: new Date(),
      });
    }
    if (ok && (!hit.phone || !hit.whatsapp)) {
      // 核验过开通 WhatsApp 的号码也记进 WhatsApp 字段（0061）
      await s.customers.update(hit.id, { ...(hit.phone ? {} : { phone }), ...(hit.whatsapp ? {} : { whatsapp: phone }), updatedAt: new Date() });
      hit.phone = hit.phone || phone;
      hit.whatsapp = hit.whatsapp || phone;
    }
    if (ok) updated++;
  }
  return updated;
}


/** AI 从搜索结果里挑出的公司 → 候选（带一句介绍作为证据）。 */
export function candidateFromPick(
  pick: { companyName: string; website: string; summary: string; buyerType: string; sourceUrl: string },
  channel: Channel,
  country: string,
): Candidate {
  const base = {
    companyName: pick.companyName,
    website: pick.website,
    emails: [] as string[],
    phone: "",
    country,
    sourceUrl: pick.sourceUrl,
    evidence: { title: pick.companyName, url: pick.sourceUrl, description: pick.summary, buyerType: pick.buyerType, pickedBy: "ai" },
    fields: ["companyName", "website"],
    tags: [...channel.tags, "AI 筛选"],
    nameInferred: false,
    text: `${pick.summary} ${pick.buyerType}`,
  };
  return { ...base, ...confidenceOf(base, channel, false) };
}

/* ---------------- 找负责人（0065） ---------------- */

export type DecisionPerson = { name: string; title: string; company: string; companyUrl: string; linkedinUrl: string };

/**
 * LinkedIn 员工搜索的一行 → 人。现在的职位优先，没有就用 headline。
 *
 * 公司名/职位的字段名各家 actor 不一样，这里全列上（2026-11-28 换 actor 时补的）：
 *   - `harvestapi/linkedin-company-employees`：`currentPosition.companyName` / `currentPosition.position`
 *   - `memo23/linkedin-company-employees-scraper`：`currentEmployer` / `currentTitle`，
 *     Full 档的 `experience[].company`（注意是 `company`，不是 `companyName`）
 * 漏了这几个别名的后果很隐蔽：人能抽出来，但 `company` 是空字符串 → 匹配不上任何客户 →
 * 整批结果被 applyDecisionMakers() 静默丢掉，看起来像「这个 actor 找不到人」。
 */
export function personFromProfile(raw: unknown): DecisionPerson | null {
  const row = obj(raw);
  const name = [str(row.firstName), str(row.lastName)].filter(Boolean).join(" ") || str(row.fullName) || str(row.name);
  if (!name || name.split(/\s+/).length > 5 || /linkedin member/i.test(name)) return null;
  const currentRaw = Array.isArray(row.currentPosition) ? row.currentPosition[0] : row.currentPosition;
  const current = obj(currentRaw);
  const expList = (Array.isArray(row.experience) ? row.experience : []).map(obj);
  // 优先拿「在职」那条：memo23 直接给 `isCurrent`；老 actor 用「没有结束日期 / 写着 present」
  const exp =
    expList.find((e) => e.isCurrent === true) ??
    expList.find((e) => e.isCurrent !== false && !str(e.date).match(/\b(?:19|20)\d{2}\s*[-–]\s*(?:19|20)\d{2}\b/) &&
      (e.endDate == null || e.endDate === "" || /present/i.test(JSON.stringify(e.endDate))));
  const company = str(current.companyName) || str(row.currentEmployer) || str(exp?.companyName) || str(exp?.company) || str(row.companyName) || str(row.company);
  const title =
    str(current.position) ||
    str(row.currentTitle) ||
    str(current.title) ||
    str(exp?.position) ||
    // memo23 的 experience[] 用 `title`，不用 `position`
    str(exp?.title) ||
    str(row.position) ||
    str(row.headline);
  return {
    name: name.slice(0, 80),
    title: title.slice(0, 120),
    company,
    companyUrl: str(current.companyLinkedinUrl) || str(exp?.companyLinkedinUrl) || "",
    linkedinUrl: str(row.linkedinUrl) || str(row.profileUrl) || "",
  };
}

/** 采购 > 老板/总经理 > 其他管理岗；完全不像负责人的返回 9（不用） */
export function decisionRank(title: string) {
  const t = title.toLowerCase();
  if (/purchas|procure|buyer|sourcing|supply chain/.test(t)) return 0;
  if (/owner|founder|ceo|chief executive|general manager|\bgm\b|managing director|\bmd\b|president|partner|chairman/.test(t)) return 1;
  if (/director|head of|manager|operations/.test(t)) return 2;
  return 9;
}

const normCompany = (name: string) =>
  name
    .toLowerCase()
    // inc / corp 这类美国公司后缀必须一起剥掉：海关数据里同一家会以
    // "Pet Food Experts" / "Pet Food Experts Inc" / "PET FOOD EXPERTS, INC." 三种写法出现，
    // 不归一会各建一条客户。
    .replace(/\b(co|company|inc|incorporated|corp|corporation|ltd|llc|est|establishment|trading|group|hotel|hotels|for|the|and|of|est\.|w\.l\.l|wll)\b\.?/g, " ")
    .replace(/[^a-z0-9؀-ۿ]+/g, " ")
    .trim();

function sameCompany(a: string, b: string) {
  const x = normCompany(a), y = normCompany(b);
  return Boolean(x && y && x === y);
}

function linkedinCompanySlug(value: string) {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || !["linkedin.com", "www.linkedin.com"].includes(u.hostname.toLowerCase())) return "";
    const [path, slug, extra] = u.pathname.split("/").filter(Boolean);
    return path === "company" && slug && !extra ? slug.toLowerCase() : "";
  } catch { return ""; }
}

/**
 * 把找到的负责人记到对应客户上：按公司名或 LinkedIn 公司主页对上；每家挑职位最合适的一位。
 * 客户已有联系人的不覆盖。只记名字、职位和主页，用来在信里称呼对方，不新建客户、不猜邮箱。
 */
export async function applyDecisionMakers(s: TenantRepos, run: { id: string; actorId: string }, rows: unknown[]) {
  const people = rows.map(personFromProfile).filter((p): p is DecisionPerson => Boolean(p) && decisionRank(p!.title) < 9);
  if (!people.length) return 0;
  const customers = await s.customers.list();
  const best = new Map<string, DecisionPerson[]>();
  for (const p of people) {
    const slug = linkedinCompanySlug(p.companyUrl);
    const owners = customers.filter((c) => {
      if (p.company && sameCompany(c.companyName, p.company)) return true;
      let aliases: string[] = [];
      try { const value = JSON.parse(c.altWebsites || "[]"); if (Array.isArray(value)) aliases = value.filter((x): x is string => typeof x === "string"); } catch { /* old data */ }
      return Boolean(slug && [c.sourceUrl, c.website, ...aliases].some((url) => linkedinCompanySlug(url) === slug));
    });
    const hit = owners.length === 1 ? owners[0] : undefined;
    if (!hit) continue;
    best.set(hit.id, [...(best.get(hit.id) ?? []), p]);
  }
  let updated = 0;
  for (const [customerId, list] of best) {
    const c = customers.find((x) => x.id === customerId)!;
    const ranked = rankBuyerContactCandidates(list.map((p) => ({ ...p, source: p.linkedinUrl })),
      { website: c.website, companyName: c.companyName });
    const top = ranked[0];
    if (!top) continue;
    await s.leadSources.insert({
      id: crypto.randomUUID(),
      customerId,
      runId: run.id,
      actorId: run.actorId,
      channel: "linkedin",
      sourceUrl: top.source,
      evidence: JSON.stringify({ contactName: top.name, title: top.title, contactCandidates: ranked.slice(0, 5) }),
      fields: JSON.stringify(["contactName"]),
      confidence: "medium",
      tags: JSON.stringify(["LinkedIn 负责人"]),
      createdAt: new Date(),
    });
    if (!c.contactName.trim() && (!c.email.trim() || sharedMailbox(c.email))) {
      await s.customers.update(customerId, { contactName: top.name, updatedAt: new Date() });
      updated++;
    }
  }
  return updated;
}

/**
 * Google 搜到的 LinkedIn 个人主页标题 → 人（0065）：
 * "Ahmed Saleh - Purchasing Manager - Al Noor Hospitality | LinkedIn"
 */
export function personFromLinkedinTitle(title: string, url: string): DecisionPerson | null {
  if (!/linkedin\.com\/in\//i.test(url)) return null;
  const clean = title.replace(/\s*\|\s*LinkedIn.*$/i, "").trim();
  const parts = clean.split(/\s+[-–—|]\s+/).map((x) => x.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const name = parts[0]!;
  if (name.split(/\s+/).length > 5 || /linkedin/i.test(name)) return null;
  return { name: name.slice(0, 80), title: parts[1]!.slice(0, 120), company: parts[2] || "", companyUrl: "", linkedinUrl: url };
}

/** 找负责人的 Google 搜索结果：每条查询对应一家公司（查询里带引号的公司名） */
export async function applyPeopleFromSearch(s: TenantRepos, run: { id: string; actorId: string }, rows: unknown[]) {
  const profiles: unknown[] = [];
  for (const raw of rows) {
    const row = obj(raw);
    const term = str(obj(row.searchQuery).term);
    const company = /"([^"]+)"/.exec(term)?.[1] || "";
    for (const r of Array.isArray(row.organicResults) ? row.organicResults : []) {
      const o = obj(r);
      const p = personFromLinkedinTitle(str(o.title), str(o.url));
      if (!p) continue;
      // The search query isn't evidence that the displayed person works there.
      if (!p.company || (company && !sameCompany(p.company, company))) continue;
      profiles.push({ firstName: p.name, lastName: "", position: p.title, companyName: p.company, linkedinUrl: p.linkedinUrl });
    }
  }
  return applyDecisionMakers(s, run, profiles);
}
