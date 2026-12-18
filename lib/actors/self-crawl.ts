/**
 * 自建抓官网：直接访问首页 + About/Contact/Products 几页，提取正文，按 website-content-crawler 的数据形状导入。
 * 实测约 70% 的官网 5 秒内抓好；被防爬挡（403/拦截页）、连不上、JS 渲染导致正文太短的，交回采集平台用浏览器渲染重抓。
 *
 * 口径（改动原因写在各自的注释里）：
 *  1. 只抓公网地址。官网字段是用户填的，不挡内网地址就是 SSRF（`urlIsPublic`）；
 *  2. 先查 robots.txt，明确 Disallow 的站**不抓也不交回平台**（换成代理绕开 robots 是另一回事，这里不做）；
 *  3. 同一个注册域 24 小时内只抓一次，结果落 `crawl_cache`；**确定的失败也缓存**（死站 7 天、被挡 6 小时），
 *     但超时/连不上这类瞬时故障不缓存 —— 否则站恢复了还一直被挡着；
 *  4. 失败分成确定的几类，只有「换浏览器渲染还有机会」的那几类才值得花钱重抓；
 *  5. 结果写进 `actor_runs.raw_sample`，不再只放进程内 Map —— 多进程/重启/重试时 finalizeRun 还能恢复；
 *  6. 并发有上限（默认 4）：一轮 10 家全并发就是 50 个请求打出去，同 IP 很容易被判成扫描，
 *     而 403/429 会被归类成 blocked 再交给平台，等于花钱买自己制造的失败；
 *  7. 按 content-type 或 `<meta charset>` 解码：中国工厂站多是 GBK，硬按 UTF-8 解会整页乱码还照样入库。
 */
import { publicUrlError } from "./catalog";
import { tenant } from "@/lib/tenancy";
import { log } from "@/lib/logger";
import { finalizeRun } from "./runs";
import { cleanEmails, domainOfEmail, FREE_MAIL, registrableDomain, sameBrandDomain } from "./leads";
import { robotsAllows, robotsFor, type RobotsStore } from "./robots";
import { prioritizeBuyerCrawlerLinks } from "../buyer-site-path";
import { schema } from "@/lib/db";
import { and, eq } from "drizzle-orm";
import { parseRetryAfter, retryThrottled, throttlePolicy } from "@/lib/throttle";

export const SELF_CRAWLER = "self/website-crawler";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36";
/** 我们自己的 bot 标识：robots 里写了专门针对它的组时优先用那一组 */
export const CRAWLER_AGENTS = ["sohogptbot", "sohogpt"];
const PAGE = /about|company|who-?we|profile|contact|product|service|solution|catalog|من-نحن|اتصل/i;
const BLOCKED = /just a moment|attention required|enable javascript|access denied|checking your browser|cloudflare|captcha|request blocked/i;
export const MIN_CHARS = Number(process.env.SELF_CRAWL_MIN_CHARS || 800);
/** 官网正文缓存时长：同一个域名一天内只抓一次 */
export const CACHE_TTL_MS = Number(process.env.SELF_CRAWL_CACHE_HOURS || 24) * 60 * 60_000;
/**
 * 同时抓几个站。一轮内容渠道最多 10 家，每家 1 个首页 + 最多 4 个内页，
 * 全并发就是 50 个请求打出去 —— 从同一个出口 IP 出发，很容易被 WAF 判成扫描，
 * 而 429/403 会被归类成 blocked 再交给采集平台，等于白花钱。
 */
export const CONCURRENCY = Math.max(1, Number(process.env.SELF_CRAWL_CONCURRENCY || 4));
/** 写进 raw_sample 的上限，留余量给 runs.ts 的 200_000 字节快照上限 */
const SNAPSHOT_CAP = 180_000;

/**
 * 内网/示例地址默认拦掉。
 *
 * 抓取器只认「能解析成 URL」是不够的：线索的官网字段是用户自己填的，
 * 填成 http://169.254.169.254/ 这种地址，服务端就会替他请求内网，是实打实的 SSRF。
 * 上游 `planChannel` 也拦，但那是另一条路径的判断，这里必须自己把关（少一层就可能被新入口绕开）。
 * 测试要打本地 http 服务器时设 SELF_CRAWL_ALLOW_LOCAL=1，只放开这一处。
 */
const allowLocal = () => process.env.SELF_CRAWL_ALLOW_LOCAL === "1";
export const urlIsPublic = (raw: string) => allowLocal() || !publicUrlError(raw);

/** 小并发池：limit 个 worker 从同一个下标队列里取任务 */
async function mapLimit<T, R>(list: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** 去掉脚本、样式、导航、页脚等，留下可读正文。 */
export function htmlText(html: string) {
  return html
    .replace(/<(script|style|noscript|svg|nav|footer|iframe|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : " ";
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function titleOf(html: string) {
  return htmlText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").slice(0, 200);
}

const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

const originOf = (u: string) => {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}`;
  } catch {
    return "";
  }
};

/* ---------------- robots 的二级缓存（落库） ---------------- */

/** crawl_cache 里两类行共用一张表，读写都必须带上 kind，否则会撞上另一类的那行 */
const rowOf = (kind: "crawl" | "robots", domain: string) =>
  and(eq(schema.crawlCache.kind, kind), eq(schema.crawlCache.domain, domain))!;

/**
 * 把 robots 规则存进 `crawl_cache` 的 kind='robots' 行。
 *
 * 为什么需要二级：`robots.ts` 里的 Map 只在进程存活期内有效。托管是定时任务，
 * 一次发布重启（或者多实例部署落到另一个进程）缓存就空了，几十个站每个都要重新拉一遍
 * robots.txt —— 站多的时候这批请求正好又是最没信息量的那批。
 *
 * 键用**主机名**（含 www）而不是注册域：robots.txt 是挂在主机上的，
 * www.acme.de 和 acme.de 完全可能是两套规则，用注册域会把两边混在一起。
 */
export function robotsStoreFor(userId: string): RobotsStore {
  const key = (origin: string) => hostOf(origin);
  return {
    async get(origin) {
      const host = key(origin);
      if (!host) return null;
      try {
        const row = await tenant(userId).crawlCache.find(rowOf("robots", host));
        if (!row || !row.expiresAt) return null;
        return { text: row.body, expiresAt: row.expiresAt.getTime() };
      } catch (e) {
        logCacheFailure("read", host, e);
        return null;
      }
    },
    async set(origin, text, expiresAt) {
      const host = key(origin);
      if (!host) return;
      const cells = {
        kind: "robots",
        body: text.slice(0, 60_000),
        items: "[]",
        pageCount: 0,
        chars: 0,
        code: "",
        fetchedAt: new Date(),
        expiresAt: new Date(expiresAt),
      };
      try {
        const t = tenant(userId);
        const row = await t.crawlCache.find(rowOf("robots", host));
        if (row) await t.crawlCache.update(row.id, cells);
        else await t.crawlCache.insert({ id: crypto.randomUUID(), domain: host, ...cells });
      } catch (e) {
        logCacheFailure("write", host, e);
      }
    },
  };
}

/* ---------------- 失败分类 ---------------- */

/**
 * 失败原因。给到底是为了两件事：只把「值得花钱」的交给采集平台；
 * 以及在事件流里能看清到底是站没了、被挡了、还是我们没抓到内容。
 */
export type CrawlCode =
  | "invalid_url"
  | "robots_disallow"
  | "blocked"
  | "timeout"
  | "network"
  | "non_html"
  | "dead"
  | "empty"
  | "too_short"
  | "http_error";

export const CRAWL_CODE_LABEL: Record<CrawlCode, string> = {
  invalid_url: "网址不合法",
  robots_disallow: "robots.txt 禁止抓取",
  blocked: "被反爬拦截",
  timeout: "超时",
  network: "连不上",
  non_html: "不是网页（PDF/图片等）",
  dead: "网站已不存在（404/410）",
  empty: "首页没有正文",
  too_short: "正文太短（多半要 JS 渲染）",
  http_error: "服务器返回错误",
};

/** 只有这些失败换个渲染方式还有机会；其余重抓是白花钱。 */
export const RETRYABLE_CODES: CrawlCode[] = ["blocked", "timeout", "network", "empty", "too_short", "http_error"];

export const isRetryable = (code: CrawlCode) => RETRYABLE_CODES.includes(code);

export type CrawlItem = { url: string; originalStartUrl: string; text: string; metadata: { title: string }; emails?: string[]; phone?: string; images?: string[] };

export type CrawlResult =
  | { ok: true; items: CrawlItem[]; chars: number; code: ""; reason: "" }
  | { ok: false; items: []; chars: number; code: CrawlCode; reason: string };

const fail = (code: CrawlCode, reason?: string): CrawlResult => ({ ok: false, items: [], chars: 0, code, reason: reason ? `${CRAWL_CODE_LABEL[code]}：${reason}` : CRAWL_CODE_LABEL[code] });

/* ---------------- 抓取 ---------------- */

type Fetched = {
  url: string;
  status: number;
  location: string | null;
  html: string;
  contentType: string;
  error: "timeout" | "network" | "";
  nonHtml: boolean;
};

/**
 * 按 content-type 或页面里的 <meta charset> 解码。
 *
 * 中国工厂站大量是 GBK/GB2312，而且经常只在 `<meta http-equiv>` 里声明、响应头不写 charset。
 * 直接 `r.text()` 按 UTF-8 解，整页变成「锟斤拷」—— 正文长度可能刚好过门槛，于是把乱码当正文入库，
 * 后面的评分、写信全部基于垃圾内容。这类站恰恰是外贸最需要抓的那批。
 */
export function decodeHtml(bytes: Buffer, contentType: string, cap = 1_000_000): string {
  const head = bytes.subarray(0, 4096).toString("latin1");
  const label =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ||
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ||
    /<meta[^>]+content\s*=\s*["'][^"']*charset=([\w-]+)/i.exec(head)?.[1] ||
    "utf-8";
  let text: string;
  try {
    text = new TextDecoder(label.toLowerCase()).decode(bytes);
  } catch {
    // 认不出的编码名（比如 gb18030 的旧写法）退回 UTF-8，至少不比以前更差
    text = new TextDecoder("utf-8").decode(bytes);
  }
  return text.slice(0, cap);
}

/**
 * 被限流（429/503）时抛这个，交给 `retryThrottled` 排队重试。
 * 注意：**只有这两个码算限流**。403 多半是真拦（WAF/Cloudflare 挑战页），重试只会加深封禁。
 */
class CrawlThrottled extends Error {
  constructor(public retryAfterMs = 0) {
    super("429");
  }
}

async function getOnce(
  url: string,
  ms: number,
  redirect: RequestRedirect,
): Promise<Fetched> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en,ar;q=0.8,*;q=0.5" },
      redirect,
      signal: ctl.signal,
    });
    // 429 / 503 是「现在别来」而不是「别来」：排队等一会儿再试，别直接把站判给付费平台
    if (r.status === 429 || r.status === 503) throw new CrawlThrottled(parseRetryAfter(r.headers));
    const type = (r.headers.get("content-type") || "").toLowerCase();
    const html = type.includes("html") && r.ok ? decodeHtml(Buffer.from(await r.arrayBuffer()), type) : "";
    return { url: r.url || url, status: r.status, location: r.headers.get("location"), html, contentType: type, error: "", nonHtml: !type.includes("html") };
  } catch (e) {
    if (e instanceof CrawlThrottled) throw e;
    const name = (e as { name?: string } | null)?.name || "";
    return { url, status: 0, location: null, html: "", contentType: "", error: name === "AbortError" ? "timeout" : "network", nonHtml: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 抓一个页面：429/503 自动排队重试（默认最多 3 次、累计 15 秒，见 THROTTLE_CRAWL_*）。
 * 重试到预算用尽仍被限流，就按 429 返回，由 `classifyHome` 归类成 blocked 交回平台用浏览器渲染。
 */
async function get(url: string, ms = Number(process.env.SELF_CRAWL_TIMEOUT_MS || 12_000), redirect: RequestRedirect = "follow"): Promise<Fetched> {
  try {
    return await retryThrottled(() => getOnce(url, ms, redirect), {
      policy: throttlePolicy("crawl"),
      classify: (e) =>
        e instanceof CrawlThrottled
          ? { throttled: true, quota: false, retryAfterMs: e.retryAfterMs }
          : { throttled: false, quota: false },
      onWait: (delay, attempt) => log.warn(`自建抓取被限流，${delay}ms 后第 ${attempt + 1} 次尝试`, { url: url.slice(0, 120) }),
    });
  } catch {
    return { url, status: 429, location: null, html: "", contentType: "", error: "", nonHtml: false };
  }
}

/** robots.txt 用短超时，拿不到就当没有规则。 */
async function getText(url: string, ms = 5_000): Promise<{ status: number; text: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { "user-agent": UA }, redirect: "follow", signal: ctl.signal });
    return { status: r.status, text: (await r.text()).slice(0, 120_000) };
  } catch {
    return { status: 0, text: "" };
  } finally {
    clearTimeout(timer);
  }
}

/** 首页打不开时，把 HTTP 层的结果翻成分类。状态码优先于 content-type：404 没有 content-type，不能算「不是网页」。 */
function classifyHome(home: Fetched): CrawlResult | null {
  if (home.error === "timeout") return fail("timeout", "首页无响应");
  if (home.error === "network") return fail("network", "首页连不上");
  if (home.html) return null;
  const s = home.status;
  if (s === 404 || s === 410) return fail("dead", `首页 ${s}`);
  if (s === 401 || s === 403 || s === 429 || s === 503) return fail("blocked", `首页 ${s}`);
  if (s >= 500) return fail("http_error", `首页 ${s}`);
  if (s >= 400) return fail("dead", `首页 ${s}`);
  if (s >= 200 && s < 300 && home.nonHtml) return fail("non_html", home.contentType || "非 HTML");
  if (s >= 200 && s < 300) return fail("empty", "首页返回空内容");
  return fail("network", `首页 ${s || "连不上"}`);
}

const EMAIL_IN_HTML = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}/gi;

/**
 * 联系方式从原始 HTML 里找（0069）：正文提取会去掉页脚和链接，邮箱常常就在页脚或只在 mailto: 链接里。
 * 只收对方自己域名或 Gmail/Hotmail 这类免费邮箱（小公司常用），不收建站公司、平台的邮箱。
 */
export function contactsFromHtml(html: string, siteHost: string) {
  const site = registrableDomain(siteHost);
  const decoded = html.replace(/&#64;|&commat;|\[at\]|\(at\)/gi, "@").replace(/&#46;|\[dot\]|\(dot\)/gi, ".");
  const raw = [...decoded.matchAll(/mailto:([^"'?>\s]+)/gi)].map((m) => { try { return decodeURIComponent(m[1]!); } catch { return ""; } }).concat(decoded.match(EMAIL_IN_HTML) ?? []);
  const emails = cleanEmails(raw).filter((e) => {
    const d = domainOfEmail(e);
    return (site && (registrableDomain(d) === site || sameBrandDomain(d, siteHost))) || FREE_MAIL.has(d);
  });
  const tel = [...decoded.matchAll(/href=["']tel:([^"']+)["']/gi)].map((m) => m[1]!.replace(/[^\d+]/g, "")).find((p) => p.replace(/\D/g, "").length >= 8) || "";
  const wa = [...decoded.matchAll(/wa\.me\/(\+?\d{8,15})|whatsapp\.com\/send\/?\?phone=(\+?\d{8,15})/gi)].map((m) => m[1] || m[2] || "")[0] || "";
  return { emails, phone: tel || (wa ? `+${wa.replace(/^\+/, "")}` : "") };
}

/**
 * 页面里的图片地址（绝对化、去重、只留 http(s)）。
 *
 * 只做「列出候选」，不下载：要不要真的抓回来识别由调用方决定。
 * 惰性加载的站把真地址放在 data-src / data-original 上，src 往往是一个占位小图，
 * 所以这两个属性优先。data: 内联图和 svg 直接跳过（前者多半是图标，后者不是照片）。
 */
export function imageUrlsFromHtml(html: string, base: string, cap = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const raw = /data-src=["']([^"']+)["']/i.exec(tag)?.[1] || /data-original=["']([^"']+)["']/i.exec(tag)?.[1] || /src=["']([^"']+)["']/i.exec(tag)?.[1] || "";
    const src = raw.trim();
    if (!src || /^data:/i.test(src) || /\.svg(\?|$)/i.test(src)) continue;
    try {
      const abs = new URL(src, base);
      if (!/^https?:$/.test(abs.protocol)) continue;
      const key = abs.href.split("#")[0]!;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
      if (out.length >= cap) break;
    } catch {
      /* 坏地址跳过 */
    }
  }
  return out;
}

/** 查官网公开邮箱时允许同站跳转，页面太短也可作为联系方式证据。 */
export async function websiteContactPage(start: string, robots?: RobotsStore) {
  const host = hostOf(start);
  const origin = originOf(start);
  const rules = origin ? await robotsFor(origin, getText, { store: robots }) : null;
  let url = start;
  for (let hop = 0; hop < 5; hop++) {
    if (publicUrlError(url) || hostOf(url) !== host) break;
    if (!robotsAllows(rules, new URL(url).pathname || "/", CRAWLER_AGENTS)) return { url, emails: [] as string[], retry: false };
    const page = await get(url, 10_000, "manual");
    if (page.status >= 300 && page.status < 400 && page.location) {
      try { url = new URL(page.location, url).href; } catch { break; }
      continue;
    }
    const emails = page.html ? contactsFromHtml(page.html, host).emails : [];
    const retry = !page.status || page.status === 429 || page.status >= 500;
    return { url, emails, retry };
  }
  return { url: start, emails: [] as string[], retry: false };
}

/** 抓一家：首页 + 最多 4 个同站内页。正文够长且不是拦截页才算成功。 */
export async function crawlSite(start: string, robots?: RobotsStore): Promise<CrawlResult> {
  const host = hostOf(start);
  const origin = originOf(start);
  if (!host || !origin) return fail("invalid_url", start.slice(0, 80));
  // 内网 / 示例地址一律不抓：官网字段是用户填的，不挡就是 SSRF（见 urlIsPublic 的注释）
  if (!urlIsPublic(start)) return fail("invalid_url", `不允许抓取内网或示例地址：${host}`);

  // 先问 robots：明确禁止的站，我们既不抓也不交给采集平台去绕
  const rules = await robotsFor(origin, getText, { store: robots });
  if (!robotsAllows(rules, new URL(start).pathname || "/", CRAWLER_AGENTS)) return fail("robots_disallow", host);

  let home = await get(start);
  // 连不上多半是一时网络慢：再试一次，给多点时间
  if (!home.html && home.error === "network") home = await get(start, 20_000);
  const badHome = classifyHome(home);
  if (badHome) return badHome;

  const items: CrawlItem[] = [];
  const homeText = htmlText(home.html);
  if (homeText.length < 1500 && BLOCKED.test(homeText)) return fail("blocked", "首页是拦截页");
  if (!homeText) return fail("empty", "首页没有可读正文");
  const homeContacts = contactsFromHtml(home.html, hostOf(home.url || start));
  items.push({ url: home.url, originalStartUrl: start, text: homeText, metadata: { title: titleOf(home.html) }, ...homeContacts, images: imageUrlsFromHtml(home.html, home.url || start) });

  const base = home.url || start;
  const links = new Set<string>();
  for (const m of home.html.matchAll(/href=["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1]!, base);
      if (hostOf(u.href) === hostOf(base) && PAGE.test(u.pathname) && !/\.(pdf|jpe?g|png|zip)$/i.test(u.pathname)) links.add(u.href.split("?")[0]!);
    } catch {
      /* 坏链接跳过 */
    }
  }
  // 联系页保持第一；在原有四页预算内，为同域商品详情保留一个可用位置，不打开购物车或登录页。
  const ordered = prioritizeBuyerCrawlerLinks(links);
  const picked = ordered.slice(0, 4).filter((u) => robotsAllows(rules, new URL(u).pathname || "/", CRAWLER_AGENTS));
  const subs = await Promise.all(picked.map((u) => get(u)));
  for (const page of subs) {
    if (!page.html) continue;
    const text = htmlText(page.html);
    if (BLOCKED.test(text.slice(0, 400))) continue;
    const found = contactsFromHtml(page.html, hostOf(base));
    // 联系页正文常常很短（一个表单 + 地址），有联系方式就留下
    if (text.length < 200 && !found.emails.length && !found.phone) continue;
    items.push({ url: page.url, originalStartUrl: start, text, metadata: { title: titleOf(page.html) }, ...found, images: imageUrlsFromHtml(page.html, page.url || base) });
  }
  const chars = items.reduce((n, it) => n + it.text.length, 0);
  // 低于这个门槛多半是「壳页面」：HTML 里有导航和版权，正文全靠 JS 渲染 → 交给平台用浏览器抓
  if (chars < MIN_CHARS) return { ok: false, items: [], chars, code: "too_short", reason: `${CRAWL_CODE_LABEL.too_short}：${items.length} 页共 ${chars} 字` };
  return { ok: true, items, chars, code: "", reason: "" };
}

/* ---------------- 域名级缓存（成功 24 小时 / 确定失败 6 小时–7 天） ---------------- */

type CachedCrawl = { items: CrawlItem[]; chars: number; code: "" | CrawlCode };

/**
 * 失败也能缓存，但只缓存「确定的事实」。
 *
 * 死站（404/410）、不是网页（PDF/图片）这类事实短期内不会变，缓存久一点；
 * 被拦、正文太短可能是改版或临时风控，缓存短一点；超时/连不上是瞬时故障，一律不缓存 ——
 * 否则站恢复了还一直被挡着，比不缓存更糟。
 */
const FAILURE_TTL: Partial<Record<CrawlCode, number>> = {
  dead: 7 * 24 * 60 * 60_000,
  non_html: 7 * 24 * 60 * 60_000,
  blocked: 6 * 60 * 60_000,
  too_short: 6 * 60 * 60_000,
  empty: 6 * 60 * 60_000,
  invalid_url: 7 * 24 * 60 * 60_000, // 内网/示例地址，填错了，重试也没意义
  robots_disallow: 6 * 60 * 60_000, // robots 会改，别缓存太久
};

const reasonOf = (e: unknown) => String((e as Error)?.message || e).split("\n")[0]!.slice(0, 160);

/**
 * 缓存读写失败分两种：没有缓存（正常）和表权限缺失（部署问题）。
 * 后者以前和前者一样只 warn 一行「read failed」，很容易被当成噪音忽略 —— 功能静默失效。
 * 现在权限问题用 error 级别并直接给出该补的 SQL。
 */
function logCacheFailure(op: "read" | "write", domain: string, e: unknown) {
  const detail = reasonOf(e);
  if (/permission denied|42501|row-level security/i.test(detail)) {
    log.error(`crawl cache ${op} 失败：crawl_cache 缺少 sohobot_app 的表权限（见 docs/TENANCY.md）`, {
      domain,
      sql: `GRANT SELECT, INSERT, UPDATE, DELETE ON "crawl_cache" TO sohobot_app;`,
      detail,
    });
    return;
  }
  log.warn(`crawl cache ${op} failed`, { domain, err: detail });
}

function cacheDomain(url: string) {
  const host = hostOf(url);
  return host ? registrableDomain(host) : "";
}

async function readCache(userId: string, domain: string): Promise<CachedCrawl | null> {
  if (!domain) return null;
  try {
    const row = await tenant(userId).crawlCache.find(rowOf("crawl", domain));
    if (!row || !row.expiresAt || row.expiresAt.getTime() <= Date.now()) return null;
    const code = (row.code || "") as "" | CrawlCode;
    if (code) return { items: [], chars: 0, code };
    const items = JSON.parse(row.items) as CrawlItem[];
    if (!Array.isArray(items) || !items.length) return null;
    return { items, chars: row.chars, code: "" };
  } catch (e) {
    // 缓存只是省钱手段：读不出来就当没命中，不要影响抓取（日志只留首行，避免把 SQL 参数写进日志）
    logCacheFailure("read", domain, e);
    return null;
  }
}

async function writeCache(userId: string, domain: string, value: { items: CrawlItem[]; chars: number; code: "" | CrawlCode }) {
  if (!domain) return;
  const ttl = value.code ? FAILURE_TTL[value.code] : undefined;
  if (value.code && !ttl) return; // 瞬时故障不缓存
  if (!value.code && !value.items.length) return;
  const now = Date.now();
  const cells = {
    kind: "crawl",
    items: JSON.stringify(value.items.map((it) => ({ ...it, text: it.text.slice(0, 60_000) }))),
    pageCount: value.items.length,
    chars: value.chars,
    code: value.code,
    body: "",
    fetchedAt: new Date(now),
    expiresAt: new Date(now + (ttl ?? CACHE_TTL_MS)),
  };
  try {
    const t = tenant(userId);
    const row = await t.crawlCache.find(rowOf("crawl", domain));
    if (row) await t.crawlCache.update(row.id, cells);
    else await t.crawlCache.insert({ id: crypto.randomUUID(), domain, ...cells });
  } catch (e) {
    logCacheFailure("write", domain, e);
  }
}

/* ---------------- 运行记录 ---------------- */

/**
 * items 直接写进 `actor_runs.raw_sample`。以前放进程内的 Map：多实例部署时 finalizeRun
 * 落到另一个进程、或者请求重试/重启后 Map 已经空了，结果就都丢了（运行还是 SUCCEEDED，看不出来）。
 */
function encodeSnapshot(items: CrawlItem[]) {
  let list = items.map((it) => ({ ...it, text: it.text.slice(0, 60_000) }));
  let truncated = list.some((it, i) => it.text.length < items[i]!.text.length);
  let json = JSON.stringify(list);
  while (json.length > SNAPSHOT_CAP && list.length > 1) {
    list = list.slice(0, Math.ceil(list.length / 2));
    truncated = true;
    json = JSON.stringify(list);
  }
  if (json.length > SNAPSHOT_CAP) {
    list = list.slice(0, 1).map((it) => ({ ...it, text: it.text.slice(0, 20_000) }));
    truncated = true;
    json = JSON.stringify(list);
  }
  return { json, truncated, count: items.length };
}

export type SelfCrawlReport = {
  runId: string;
  /** 自建抓好（含命中 24 小时缓存）的网址 */
  done: string[];
  /** 值得换成浏览器渲染再抓一次的网址（真正的「兜底」对象） */
  failed: string[];
  /** 不用再花钱的网址：站点不存在、不是网页、网址非法 */
  dead: string[];
  /** robots.txt 明确禁止抓取的网址：不抓，也不交给平台绕开 */
  skipped: string[];
  /** 命中缓存的数量（成功结果） */
  cached: number;
  /** 命中「上次已判定失败」的缓存：这些站直接复用结论，没有发请求，也没有再花钱 */
  cachedFailures: number;
  /** 失败原因，给事件流和排查用 */
  reasons: Record<string, CrawlCode>;
};

/**
 * 先自己抓一批官网。抓好的记成一条 $0 的 content 运行并照常导入（评分、补邮箱都认它），
 * 返回没抓好的网址交给采集平台用浏览器渲染重抓。
 */
export async function selfCrawl(userId: string, urls: string[]): Promise<SelfCrawlReport> {
  const list = [...new Set(urls.map((u) => u.trim()).filter(Boolean))];
  const reasons: Record<string, CrawlCode> = {};
  const fromCache = new Set<string>();
  const failedFromCache = new Set<string>();
  // 整个批次共用一个 store：同一轮里出现同一个域时，第二个站直接命中刚写进去的规则
  const robots = robotsStoreFor(userId);

  const results = await mapLimit(list, CONCURRENCY, async (url) => {
    if (!originOf(url) || !hostOf(url) || !urlIsPublic(url)) {
      reasons[url] = "invalid_url";
      return { url, res: null as CrawlResult | null, domain: "", cachedFailure: false };
    }
    const domain = cacheDomain(url);
    const hit = await readCache(userId, domain);
    if (hit?.code) {
      // 上次已经查清是死站 / 不是网页：直接复用结论，不再发请求（也就不会再多花一次平台的钱）
      failedFromCache.add(url);
      return { url, res: fail(hit.code), domain, cachedFailure: true };
    }
    if (hit) {
      fromCache.add(url);
      // 缓存里的 originalStartUrl 可能是同站另一个入口，按本次要抓的网址改回来
      const items = hit.items.map((it) => ({ ...it, originalStartUrl: url }));
      return { url, res: { ok: true, items, chars: hit.chars, code: "", reason: "" } as CrawlResult, domain, cachedFailure: false };
    }
    const res = await crawlSite(url, robots).catch(() => null);
    return { url, res, domain, cachedFailure: false };
  });

  const done: string[] = [];
  const dead: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  const fresh: { domain: string; items: CrawlItem[]; chars: number; code: "" | CrawlCode }[] = [];

  for (const r of results) {
    if (r.res?.ok) {
      done.push(r.url);
      if (!fromCache.has(r.url)) fresh.push({ domain: r.domain, items: r.res.items, chars: r.res.chars, code: "" });
      continue;
    }
    // res 为 null 表示「根本没发请求」（网址非法/内网地址）：要用前面记下的原因，
    // 不能兜底成 network —— 那会把它归到 failed，交给采集平台去抓一个我们自己拒绝抓的地址
    const code: CrawlCode = r.res ? r.res.code : (reasons[r.url] ?? "network");
    reasons[r.url] = code;
    if (!r.cachedFailure) fresh.push({ domain: r.domain, items: [], chars: 0, code });
    if (code === "robots_disallow") skipped.push(r.url);
    else if (code === "dead" || code === "invalid_url" || code === "non_html") dead.push(r.url);
    else failed.push(r.url);
  }

  // 缓存写盘不阻塞返回：抓取已经结束了，缓存失败只是下次多抓一次
  await Promise.all(fresh.map((f) => writeCache(userId, f.domain, f))).catch(() => undefined);

  const report: SelfCrawlReport = {
    runId: "",
    done,
    failed,
    dead,
    skipped,
    cached: fromCache.size,
    cachedFailures: failedFromCache.size,
    reasons,
  };
  if (!done.length && !dead.length && !skipped.length) return report;

  const id = crypto.randomUUID();
  const items = results.flatMap((r) => (r.res?.ok ? r.res.items : []));
  const snap = encodeSnapshot(items);
  // 死站也记进已抓完，评分不再等它。
  // robots 明确不让抓（robots_disallow）同理：我们已经查清了这家抓不到正文，
  // 既不会重抓也不会交给平台绕，那就必须写进「已抓完」，否则这一轮的 backlog 里
  // 永远挂着它，只能靠 30 分钟强制翻篇才往前走（2026-11-22 卡 4 小时就是这么来的）。
  const params = { urls: [...done, ...dead, ...skipped], limit: 3 };
  await tenant(userId).actorRuns.insert({
    id,
    actorId: SELF_CRAWLER,
    channel: "content",
    origin: "autopilot",
    status: "SUCCEEDED",
    input: JSON.stringify({ startUrls: done.map((url) => ({ url })) }),
    params: JSON.stringify(params),
    budgetUsd: 0,
    estimatedUsd: 0,
    actualUsd: 0,
    itemCount: snap.count,
    rawSample: snap.json,
    rawTruncated: snap.truncated,
    createdAt: new Date(),
    finishedAt: new Date(),
  });
  await finalizeRun(userId, id).catch((e: unknown) => log.error("self crawl import failed", e));
  return { ...report, runId: id };
}
