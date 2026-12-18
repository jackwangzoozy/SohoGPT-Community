/**
 * 「导入公司资料」：把一段公司资料（PDF/Word/报价单正文，或者直接粘贴的文字）
 * 识别成公司档案字段，只补空白项。
 *
 * 三条硬规则（都是用户明确的）：
 *   1. 只填空白字段 —— 已填的内容一个字都不动，改成「跳过」列出来给人看。
 *   2. 除「禁止使用 / 待核实表述」用中文，其余字段一律英文。
 *   3. 智能匹配目标公司：档案基本为空就补进当前公司；正常在用的档案遇到另一家公司名，
 *      就新建一家，而不是把现有档案覆盖成别人的资料。
 *
 * 模型不可用或输出不合格时返回 null，调用方如实报错，不猜。
 */
import { completeChat } from "./ai";
import { aiConfigResolved } from "./ai";
import { companyCompleteness } from "./company-completeness";
import { parseProfileList } from "./company-profile";

export type IntakeTextKey =
  | "name" | "website" | "industry" | "description" | "product" | "advantage"
  | "certifications" | "profileSource" | "differentiators" | "brandPositioning"
  | "deliveryCapabilities" | "contentExclusions";
export type IntakeListKey = "markets" | "buyerPersonas" | "applications" | "profileEvidence";

/** 纯文本字段：顺序就是「已填入」提示里的顺序 */
export const INTAKE_TEXT_FIELDS: { key: IntakeTextKey; label: string; max: number }[] = [
  { key: "name", label: "公司名称", max: 160 },
  { key: "website", label: "网址", max: 300 },
  { key: "industry", label: "所属行业", max: 100 },
  { key: "description", label: "公司介绍", max: 2000 },
  { key: "product", label: "产品信息", max: 2000 },
  { key: "advantage", label: "核心优势", max: 1000 },
  { key: "certifications", label: "资质认证", max: 500 },
  { key: "profileSource", label: "信息来源", max: 500 },
  { key: "differentiators", label: "差异化卖点", max: 2000 },
  { key: "brandPositioning", label: "品牌定位", max: 500 },
  { key: "deliveryCapabilities", label: "交付能力", max: 500 },
  { key: "contentExclusions", label: "禁止使用 / 待核实表述", max: 2000 },
];

/** 列表字段：页面上是「每行一个」 */
export const INTAKE_LIST_FIELDS: { key: IntakeListKey; label: string; maxItems: number }[] = [
  { key: "markets", label: "目标市场", maxItems: 12 },
  { key: "buyerPersonas", label: "理想客户画像", maxItems: 12 },
  { key: "applications", label: "产品应用场景", maxItems: 12 },
  { key: "profileEvidence", label: "逐字段证据", maxItems: 20 },
];

export type Extracted = Partial<Record<IntakeTextKey, string> & Record<IntakeListKey, string[]>>;

const SYSTEM = [
  "你在帮中国外贸企业整理「我方公司档案」。给你一段公司资料（官网介绍、产品手册、报价单或公司简介的正文），",
  "请只抽取资料里明确写到的信息，输出一个 JSON 对象。资料里没提到的一律留空字符串或空数组，绝对不要推测、不要编造。",
  "",
  "语言要求（最重要）：",
  "- 除了 contentExclusions 用中文，其余字段一律输出英文。",
  "- 资料是中文的就翻成地道的商务英文；人名、品牌名、认证代号（ISO9001、CE、RoHS）照原样保留。",
  "- 产品名用外贸习惯说法，例如「宠物刷」→ pet grooming brush。",
  "",
  "字段：",
  "name 公司英文名（资料里只有中文名就译成英文；品牌名保留原拼写）",
  "website 官网，带 https://",
  "industry 所属行业，一个英文短语",
  "markets 目标市场，英文国家/地区数组",
  "description 公司介绍，2–4 句英文",
  "product 产品信息：资料里只要提到产品就必须填。**一个字符串**，多个产品线用 \\n 换行，英文。这是最关键的字段之一，不要漏",
  "advantage 核心优势，一句英文",
  "certifications 资质认证，英文逗号分隔",
  "profileSource 这段资料的来源，例如 company profile PDF",
  "buyerPersonas 理想客户画像，每行一种，英文",
  "applications 产品应用场景，每行一个，英文",
  "differentiators 差异化卖点，一句英文",
  "brandPositioning 品牌定位，一句英文",
  "deliveryCapabilities 交付能力（产能、MOQ、交期），英文",
  "contentExclusions 禁止使用 / 待核实表述：资料里明确说不能对外宣称、或需要核实的内容，用中文",
  "profileEvidence 逐字段证据：只写资料里**真实出现过**的字段，每行「字段｜来源｜原文摘录」；",
  "  资料没提到的字段直接不要写这一行，绝对不要写「（未提及）」这类占位内容",
  "",
  "格式要求：",
  "- 数组字段必须是 JSON 数组，一个元素一个条目，不要用换行或逗号把多条塞进一个字符串。",
  "- 所有字段都要出现（没有内容就空字符串或空数组），但只有真实内容才算数。",
  "",
  '只输出 JSON，不要代码块包裹，不要任何解释。',
].join("\n");

function jsonOf<T>(raw: string): T | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");
/** 纯文本字段也容忍数组：模型有时会把「每行一个」的产品线直接给成数组，拼回去就好 */
const asText = (value: unknown) =>
  Array.isArray(value)
    ? value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean).join("\n")
    : str(value);

/** 模型输出可能带多余空白、超长、或者不是数组，这里统一收口 */
export function normalizeExtracted(raw: unknown): Extracted {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: Extracted = {};
  for (const field of INTAKE_TEXT_FIELDS) {
    const value = asText(src[field.key]).replace(/\r\n/g, "\n").slice(0, field.max);
    if (value) out[field.key] = value;
  }
  for (const field of INTAKE_LIST_FIELDS) {
    const list = parseProfileList(src[field.key])
      .map((item) => item.slice(0, 300))
      .slice(0, field.maxItems);
    if (list.length) out[field.key] = list;
  }
  return out;
}

/** 公司名比对：去掉 Co., Ltd / Inc / 空格 这类噪声，只要有一方包含另一方就算同一家 */
export function sameCompanyName(a: string, b: string) {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[（(].*?[)）]/g, " ")
      .replace(/\b(co\.?,?\s*ltd\.?|limited|inc\.?|llc|corp\.?|company|group|trading|industrial)\b/g, " ")
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

export type IntakeTarget = {
  mode: "create" | "update";
  /** 给用户看的一句话，说明为什么这么选 */
  reason: string;
};

/**
 * 智能匹配：这段资料是填当前公司，还是另起一家。
 *
 *  - 没有当前公司 → 新建
 *  - 当前档案基本是空的（就绪度 ≤ 30 且没有产品/介绍）→ 补当前公司
 *  - 资料里的公司名和当前公司不是一家 → 新建（不覆盖别人的档案）
 *  - 其余 → 补当前公司
 */
export function decideIntakeTarget(input: {
  existing: { name: string; product?: string; description?: string } | null;
  extractedName: string;
  readinessPercent: number;
}): IntakeTarget {
  const { existing, extractedName, readinessPercent } = input;
  if (!existing) return { mode: "create", reason: "还没有公司，先建一家" };
  const blank = readinessPercent <= 30 && !str(existing.product) && !str(existing.description);
  if (blank) return { mode: "update", reason: "当前档案基本为空，直接补进这家公司" };
  if (extractedName && !sameCompanyName(extractedName, existing.name)) {
    return { mode: "create", reason: "资料里的公司名与当前公司不同，另建一家，不动现有档案" };
  }
  return { mode: "update", reason: "资料属于当前公司，只补空白字段" };
}

export type IntakePlan = {
  patch: Record<string, string>;
  filled: string[];
  skipped: string[];
};

type ExistingCompany = Record<string, unknown> & { name?: string; product?: string; description?: string };

/** 只把空白字段写进 patch；已有内容的列进 skipped，绝不覆盖 */
export function buildIntakePatch(existing: ExistingCompany | null, extracted: Extracted): IntakePlan {
  const patch: Record<string, string> = {};
  const filled: string[] = [];
  const skipped: string[] = [];

  for (const field of INTAKE_TEXT_FIELDS) {
    const value = extracted[field.key];
    if (!value) continue;
    const current = str(existing?.[field.key]);
    if (current) {
      skipped.push(field.label);
      continue;
    }
    patch[field.key] = value;
    filled.push(field.label);
  }

  for (const field of INTAKE_LIST_FIELDS) {
    const value = extracted[field.key];
    if (!value?.length) continue;
    const current = parseProfileList(existing?.[field.key]);
    if (current.length) {
      skipped.push(field.label);
      continue;
    }
    patch[field.key] = JSON.stringify(value);
    filled.push(field.label);
  }

  return { patch, filled, skipped };
}

/** 调模型做结构化识别；没配 AI 或输出不合格都返回 null */
export async function extractProfile(text: string): Promise<Extracted | null> {
  if (!(await aiConfigResolved()).key) return null;
  const raw = await completeChat(
    [
      { role: "system", content: SYSTEM },
      { role: "user", content: text.slice(0, 60000) },
    ],
    AbortSignal.timeout(Number(process.env.AI_INTAKE_TIMEOUT_MS) || 90_000),
    "judge",
  );
  const parsed = jsonOf<Record<string, unknown>>(raw);
  if (!parsed) return null;
  const out = normalizeExtracted(parsed);
  return Object.keys(out).length ? out : null;
}

/* ------------------------------ 官网：从资料里认出来 ------------------------------ */

/**
 * 这些域名是「资料里提到但不属于这家公司」的：社交平台、B2B 平台、邮箱与图床。
 * 把 linkedin.com/company/xxx 当成官网填进档案，后面的背调、写信全部会跑偏。
 */
const NOT_OWN_SITE =
  /(?:^|\.)(?:linkedin|facebook|fb|twitter|x|instagram|youtube|youtu|tiktok|pinterest|tumblr|reddit|medium|blogspot|wordpress|wixsite|weebly|shopify|alibaba|aliexpress|made-in-china|globalsources|hktdc|1688|taobao|tmall|amazon|ebay|walmart|etsy|wikipedia|google|bing|baidu|qq|163|126|gmail|outlook|hotmail|yahoo|yandex|mail|wa|t)\.(?:com|net|org|cn|me|co|io|ly|be|ai)$/i;
/** 指向图片/文档的链接不是官网 */
const ASSET_LINK = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|pdf|docx?|xlsx?|pptx?|zip|rar|7z|mp4|mov|avi|css|js)(?:$|[?#])/i;
/** 链接尾巴上常跟着句号、逗号、右括号，切开再解析 */
const TRAILING = /[.,;:!?、。；：！？）)\]}"'》]+$/;

/**
 * 从一段资料文本里认出公司官网。宁可返回空串，也不要猜错 ——
 * 猜错的代价是后面「遍历官网」抓的是别人的站，档案里填的是别人的介绍。
 *
 * 只认两种写法：带协议的完整 URL，以及 `www.` 开头的。裸域名（`acme.com`）
 * 一律不认：公司资料里到处是 `ISO9001:2015`、`e.g.`、`No.12` 这类点号组合，
 * 正则凑上去只会制造假阳性。
 */
export function websiteFromText(text: string): string {
  const candidates: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`()[\]{}，。；、）】]+/gi)) candidates.push(m[0]);
  for (const m of text.matchAll(/(?:^|[\s（("'：:，,、])(www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#][^\s<>"'`()[\]{}，。；、）】]*)?)/gi)) {
    candidates.push(`https://${m[1]}`);
  }

  for (const raw of candidates) {
    const cleaned = raw.replace(TRAILING, "");
    let url: URL;
    try {
      url = new URL(cleaned);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    const host = url.hostname.toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,24}$/.test(host)) continue;
    if (ASSET_LINK.test(url.pathname)) continue;
    if (NOT_OWN_SITE.test(host)) continue;
    return `https://${host.replace(/^www\./, "")}`;
  }
  return "";
}

/** 正文预算：资料给 42k、官网给 18k，合起来不超过 extractProfile 的 60k 上限 */
const DOC_BUDGET = 42_000;
const SITE_BUDGET = 18_000;
/** 官网图片识别结果从官网预算里切一块，不额外抬总预算 */
const SITE_IMAGE_BUDGET = 2_500;

/**
 * 把「文件正文」和「官网正文」拼成一段给模型的资料。
 *
 * 为什么要带小标题：模型看到两段不同来源的文字，需要知道哪段是公司自己的产品文档、
 * 哪段是官网页面，才能把 profileEvidence 的来源写准（「报价单 PDF」还是「官网 About 页」）。
 * 为什么要分别限额：官网往往比资料长，先拼资料再截 60k 的话，
 * 一份 3 页的公司简介会被官网首页的导航文字挤掉。
 */
export function composeIntakeText(input: {
  docText?: string;
  docName?: string;
  pastedText?: string;
  site?: { url: string; pages: { url?: string; title?: string; text: string }[]; images?: string };
}): string {
  const parts: string[] = [];
  const pasted = (input.pastedText ?? "").trim();
  // 为粘贴补充单独留空间，长手册不能把用户给的网址和更正挤掉。
  const pasteChunk = pasted.slice(0, 12_000);
  const doc = (input.docText ?? "").trim();
  if (doc) parts.push(`【来源：上传的资料${input.docName ? `「${input.docName}」` : ""}】\n${doc.slice(0, DOC_BUDGET - pasteChunk.length)}`);
  if (pasteChunk) parts.push(`【来源：用户粘贴的资料文字】\n${pasteChunk}`);

  const site = input.site;
  // 官网图片（多半是资质证书、荣誉墙、产品实拍）放在页面正文之前：
  // 首页正文一半是导航和版权，而证书识别结果字字都是可用的资质证据。
  const siteImages = (site?.images ?? "").trim();
  const imgChunk = siteImages ? siteImages.slice(0, SITE_IMAGE_BUDGET) : "";
  if (imgChunk) parts.push(`【来源：官网 ${site?.url ?? ""} 的图片（视觉识别）】\n${imgChunk}`);

  if (site?.pages?.length) {
    const pages: string[] = [];
    let used = imgChunk.length;
    for (const page of site.pages) {
      if (used >= SITE_BUDGET) break;
      const body = (page.text ?? "").trim();
      if (!body) continue;
      const room = SITE_BUDGET - used;
      const chunk = body.slice(0, room);
      used += chunk.length;
      pages.push(`（页面：${page.title || page.url || site.url}）\n${chunk}`);
    }
    if (pages.length) parts.push(`【来源：官网 ${site.url}（自动遍历）】\n${pages.join("\n\n")}`);
  }

  return parts.join("\n\n").slice(0, DOC_BUDGET + SITE_BUDGET);
}

/** 给「当前公司」算就绪度用的薄封装，路由里读一次就够 */
export function readinessOf(company: ExistingCompany | null) {
  return companyCompleteness(company ?? null).percent;
}
