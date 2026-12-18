import { aiKey } from "@/lib/env";
/**
 * 背调资格的纯规则。报告正文、否定句和英文同义词不在这里把合格分销商打成竞争对手。
 * 模型只在配置了密钥时覆盖这些提示，失败就退回规则。
 */
import { completeChat } from "@/lib/ai";

const REPORT_MARK = "[背调报告]";
const NOTES_MARK = "[我的备注]";

const EXTRA: Record<string, string[]> = {
  酒店布草: ["hotel linen", "bed linen", "bedding"],
  床品: ["bedding", "bed linen", "duvet"],
  布草: ["linen", "bedding"],
  毛巾: ["towel", "towels"],
  酒店: ["hotel"],
  被套: ["duvet"],
  枕芯: ["pillow"],
};

/** 去掉写进备注的背调报告，只留用户自己的备注。 */
export function stripReportText(text: string) {
  const raw = text || "";
  const reportAt = raw.indexOf(REPORT_MARK);
  const notesAt = raw.indexOf(NOTES_MARK);
  if (reportAt < 0 && notesAt < 0) return raw;
  if (notesAt >= 0) return raw.slice(notesAt + NOTES_MARK.length).trim();
  return reportAt > 0 ? raw.slice(0, reportAt).trim() : "";
}

/** 去掉「没有发现竞争对手」这类否定句，避免报告原文反向命中。 */
export function withoutCompetitorNegation(text: string) {
  return (text || "")
    .replace(/没有发现竞争对手[^。\n]*/g, " ")
    .replace(/未发现竞争对手[^。\n]*/g, " ")
    .replace(/不是竞争对手/g, " ")
    .replace(/非竞争对手/g, " ")
    .replace(/no competitors? found[^.]*/gi, " ")
    .replace(/not (?:a )?competitors?[^.]*/gi, " ");
}

const COMPETITOR_HINT = /竞争对手|竞品|同行竞品|\bcompetitor\b|\brival\b|we are (also )?(a )?(manufacturer|factory) of the same|同业竞争|我们是.{0,12}(?:工厂|制造商)|生产厂家|\bour factory\b|\bwe manufacture\b/i;

/** 正则只做提示。分销「来自厂家」的句子不是竞争对手。 */
export function competitorHint(text: string) {
  return COMPETITOR_HINT.test(withoutCompetitorNegation(stripReportText(text)));
}

export function expandTerms(keywords: string[]) {
  const out = [...keywords];
  for (const word of keywords) {
    for (const [key, syns] of Object.entries(EXTRA)) {
      if (word !== key && !word.includes(key)) continue;
      for (const syn of syns) {
        if (!out.some((item) => item.toLowerCase() === syn.toLowerCase())) out.push(syn);
      }
    }
  }
  return out;
}

export function textMatchesProduct(product: string, blob: string) {
  const keywords = (product || "")
    .toLowerCase()
    .split(/[\s,，、;；/|]+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 3 || /[一-龥]{2,}/.test(x));
  const terms = expandTerms(keywords);
  const hay = blob.toLowerCase();
  return !terms.length || terms.some((term) => hay.includes(term.toLowerCase()));
}

/** 404 和只有导航的短页不能当业务证据。 */
export function isJunkPage(text: string) {
  const raw = (text || "").replace(/\s+/g, " ").trim();
  if (!raw) return true;
  if (/404|page not found|找不到页面|页面不存在|not found/i.test(raw) && raw.length < 500) return true;
  const links = raw.match(/\[[^\]]{0,40}\]\([^)]+\)/g) ?? [];
  if (raw.length < 280 && links.length >= 6) return true;
  return false;
}

/** 裁剪后残留的尾部分隔符，例如删掉 "LLC" 留下的逗号。 */
const TRAILING_GLUE = /[\s,;:&·/|-]+$/;
/** 按词截断后不该停在连接词上，否则会写出 "Dear Wabash Feed & team,"。 */
const TRAILING_CONNECTOR = /\s+(?:&|and|of|the|for|at|de|del|la|le|du)$/i;

export function brandName(company: string) {
  /**
   * 2026-11-27：删掉法律后缀和站点标题之后会留下悬空标点 —— "Petique, LLC"
   * 变成 "Petique,"，套进团队称呼就成了 "Dear Petique, team,"；"Wabash Feed &
   * Garden Store" 按 3 个词截断会停在 "&"。裁剪完再清一遍尾部标点和连接词。
   */
  const cleaned = company
    .replace(/\b(hotel|hotels|resort|resorts|llc|ltd|inc|co|company|group|gmbh)\b\.?/gi, " ")
    .replace(/[|·].*$/, " ")
    .replace(/\s+/g, " ")
    .replace(TRAILING_GLUE, "")
    .trim();
  const short = cleaned
    .split(" ")
    .slice(0, 3)
    .join(" ")
    .replace(TRAILING_GLUE, "")
    .replace(TRAILING_CONNECTOR, "")
    .trim();
  return short || company.replace(TRAILING_GLUE, "").trim() || "the";
}

/** 保留酒店物业自己的路径，不把 client040.test/hotels/... 收成集团首页。 */
export function propertyUrl(website: string) {
  const raw = website.trim();
  if (!raw) return "";
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(withProto);
    if (!u.hostname.includes(".")) return "";
    if (u.pathname && u.pathname !== "/") return u.toString();
    return `${u.origin}/`;
  } catch {
    return "";
  }
}

export function transientProspectError(reason: string) {
  return /并发|concurrency|429|too many|timeout|timed out|超时|ETIMEDOUT|ECONNRESET|rate limit|暂时/i.test(reason || "");
}

/** 瞬时失败不记入「已经跑过」。两分钟内的失败先退避，避免同一轮里打满并发。 */
export function shouldRememberFailure(payload: Record<string, unknown>, now = Date.now()) {
  const reason = String(payload.reason || "");
  if (!transientProspectError(reason)) return true;
  const at = Date.parse(String(payload.at || ""));
  if (!Number.isFinite(at)) return false;
  return now - at < 2 * 60 * 1000;
}

export function wrongBuyerForTrade(buyerTypes: string[] | undefined, blob: string) {
  const wantsTrade = (buyerTypes ?? []).some((b) => /进口|分销|批发|importer|distributor|wholesaler/i.test(b));
  if (!wantsTrade) return false;
  return /ihg\.com\/|marriott\.com\/|hilton\.com\/|booking\.com|\/hoteldetail|reservations@|bookings@|预订部/i.test(blob);
}

export function trimEmailWords(body: string, max = 120) {
  const words = body.split(/\s+/).filter(Boolean);
  if (words.length <= max) return body.trim();
  let cut = words.slice(0, max).join(" ");
  const stop = Math.max(cut.lastIndexOf("."), cut.lastIndexOf("?"), cut.lastIndexOf("!"));
  if (stop > 40) cut = cut.slice(0, stop + 1);
  return cut.trim();
}

export type FitTier = "A" | "B" | "C";

export type FitVerdict = {
  competitor: boolean | null;
  categoryFit: boolean | null;
  evidence: string;
  /**
   * 排序分 0–100。分档决定落在哪个分段：A 85–100、B 70–84、C ≤69，
   * 所以默认合格线 70 = A+B 档，合格线设 85 = 只要 A 档。拿不到时为 null，退回规则分。
   */
  score?: number | null;
  /** 和 tier 相同（A/B/C），保留旧字段名给界面用。 */
  grade?: string;
  /** 1–3 条中文理由，展示在线索列表和报告抬头。 */
  reasons?: string[];
  /** 分档：A 有原文证明在卖我方品类；B 做相关品类、合理推测会买；C 判断不了或证据不足。 */
  tier?: FitTier | "";
  /** 原文里证明它卖/采购我方品类的一句话（必须是原文）。A 档没有这句会被降到 B。 */
  productEvidence?: string;
  /** 一句话主营：它主要卖什么、卖给谁。 */
  mainBusiness?: string;
  /** 进口/代理外国品牌/从中国或海外采购的迹象（原文），没有为空。 */
  importSignal?: string;
  /** 公司是否位于目标国家。false 只在原文明确写着在别国时给；拿不准为 null。 */
  inTargetCountry?: boolean | null;
};

/** 把原文片段规整成可比较的词。 */
function words(text: string) {
  return (text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((w) => w.length >= 2);
}

/** 模型引用的原文是否真的出现在资料里：允许标点和少量改写，七成以上的词能在原文里找到才算。 */
export function quoteFound(quote: string, text: string) {
  const q = words(quote);
  if (q.length < 2) return false;
  const hay = new Set(words(text));
  const hit = q.filter((w) => hay.has(w)).length;
  return hit / q.length >= 0.7;
}

/** 分档决定分段，模型分只在段内排序。 */
export function tierScore(tier: FitTier, raw: number | null) {
  const n = raw == null || !Number.isFinite(raw) ? null : Math.round(raw);
  if (tier === "A") return Math.max(85, Math.min(100, n ?? 88));
  if (tier === "B") return Math.max(70, Math.min(84, n ?? 75));
  return Math.max(0, Math.min(69, n ?? 55));
}

/** 按 key 稳定地抽一部分 C 档做试探（默认 10%，LEAD_EXPLORE_PCT 可调，0 关闭）。 */
export function exploreSample(key: string, pct = Number(process.env.LEAD_EXPLORE_PCT ?? 10)) {
  if (!key || !Number.isFinite(pct) || pct <= 0) return false;
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h % 100 < Math.min(100, pct);
}

/** 有模型密钥时让模型看证据下判断；没有密钥或解析失败就交给规则。 */
export async function judgeFit(input: { companyName?: string; business?: string; product?: string; buyerTypes?: string[]; country?: string }): Promise<FitVerdict> {
  const empty: FitVerdict = { competitor: null, categoryFit: null, evidence: "", score: null, grade: "", reasons: [], tier: "", productEvidence: "", mainBusiness: "", importSignal: "", inTargetCountry: null };
  if (!aiKey()) return empty;
  try {
    const raw = await completeChat(
      [
        {
          role: "system",
          content:
            [
            "我方是生产商（见 product）。判断这家公司对我方来说是不是竞争对手，以及我方产品是不是它的核心采购品类。",
            "competitor=true 只限一种情况：原文明确说它自己生产/制造同类产品（own factory、manufacturing facility、we manufacture、mill、production line、本地自产）。",
            "贸易商、进口商、分销商、批发商、酒店用品供应商（hotel supplies / OS&E / HORECA supplier）、零售商，即使名字或业务里有 linen、textile、supplier，也是我方的目标买家，competitor=false。",
            "分销商写 from manufacturers / leading brands 不是竞争对手。否定句「没有发现竞争对手」不是竞争对手。拿不准时 competitor=false。",
            "categoryFit=true：它销售或采购的品类里包含我方产品（例如酒店用品供应商卖布草/毛巾/浴袍/床品）；只卖餐具、家具、设备、化工、制服等与我方产品无关的才是 false。主营是船舶补给、物流、工程承包、设施维护、餐厨设备、电子电器等，布草/毛巾只是众多业务里顺带的一项时，也算 false——补到的资料再多也不改变这一点。",
            "然后分档 tier，只看证据，不看官网写得好不好：",
            "  A：原文明确写着它销售、分销或采购我方品类（productEvidence 必须逐字引用那句原文）；",
            "  B：它做相关品类或渠道（酒店用品/OS&E、家居家纺零售批发、酒店开业采购、酒店集团采购），合理推测会买，但原文没直接写我方品类；",
            "  C：资料太少、主营看不清，或者只是沾边。拿不准就给 C，不要往上抬。",
            "  competitor=true 或 categoryFit=false 时一律 C。",
            "score（0–100）只用于同档内排序：A 档内比谁更大、证据更多，B、C 同理。",
            "mainBusiness：一句中文，它主要卖什么、卖给谁。importSignal：原文里进口、代理外国品牌、从中国或海外采购的句子，没有就空字符串。",
            "inTargetCountry：公司是否在 targetCountry。只有原文明确写着总部或唯一经营地在别国（例如地址、电话区号、域名国家都指向别国）才给 false；在目标国有分公司算 true；拿不准给 null。",
            "reasons：1–3 条中文短句，每条不超过 20 字，说清为什么是这一档。",
            "只输出 JSON：{\"competitor\":true/false,\"categoryFit\":true/false,\"tier\":\"A/B/C\",\"score\":0-100,\"productEvidence\":\"原文\",\"mainBusiness\":\"...\",\"importSignal\":\"原文或空\",\"inTargetCountry\":true/false/null,\"reasons\":[\"...\"],\"evidence\":\"引用原文短句\"}。",
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            company: input.companyName || "",
            targetCountry: input.country || "",
            wantedBuyerTypes: input.buyerTypes ?? [],
            business: (input.business || "").slice(0, 2500),
            product: input.product || "",
          }),
        },
      ],
      AbortSignal.timeout(Number(process.env.AI_JUDGE_TIMEOUT_MS) || 60_000),
      "judge",
    );
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return empty;
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    return normalizeVerdict(parsed, input.business || "");
  } catch {
    return empty;
  }
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** 把模型 JSON 收成 FitVerdict：分档要有原文撑着，分数按分档落段。 */
export function normalizeVerdict(parsed: Record<string, unknown>, business: string): FitVerdict {
  const rawScore = typeof parsed.score === "number" ? parsed.score : typeof parsed.score === "string" ? Number(parsed.score) : Number.NaN;
  const competitor = typeof parsed.competitor === "boolean" ? parsed.competitor : null;
  const categoryFit = typeof parsed.categoryFit === "boolean" ? parsed.categoryFit : null;
  const productEvidence = text(parsed.productEvidence, 240);
  const reasons = Array.isArray(parsed.reasons) ? parsed.reasons.map(String).map((r) => r.trim()).filter(Boolean).slice(0, 3) : [];
  const inTargetCountry = typeof parsed.inTargetCountry === "boolean" ? parsed.inTargetCountry : null;
  const said = typeof parsed.tier === "string" ? parsed.tier.trim().toUpperCase().charAt(0) : "";
  let tier: FitTier | "" = said === "A" || said === "B" || said === "C" ? said : "";
  const raw = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : null;
  // 老格式（只有 score 没有 tier）：按分数换算分档，行为与改版前一致。
  if (!tier && raw != null) tier = raw >= 85 ? "A" : raw >= 70 ? "B" : "C";
  if (tier === "A" && !(productEvidence && quoteFound(productEvidence, business))) {
    tier = "B";
    reasons.push("A 档缺原文证据，降为 B");
  }
  if (competitor === true || categoryFit === false) tier = tier ? "C" : tier;
  const score = tier ? tierScore(tier, raw) : null;
  return {
    competitor,
    categoryFit,
    evidence: text(parsed.evidence, 240) || productEvidence,
    score,
    grade: tier,
    reasons: reasons.slice(0, 3),
    tier,
    productEvidence,
    mainBusiness: text(parsed.mainBusiness, 120),
    importSignal: text(parsed.importSignal, 240),
    inTargetCountry,
  };
}
