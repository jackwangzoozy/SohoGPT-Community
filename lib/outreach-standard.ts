/**
 * 开发信通用标准（0123）—— 两份来源融合后的硬规则。
 *
 * 这里只做「能不能发」的判定；打分仍走 `lib/email-quality.ts`。
 * 长度口径**只认** `lib/mail-language.ts` 的 `lengthRule()` / `countProse()`，
 * 本文件不再自己写第二套（0123 之前 50–90/120 与 20–30/50 各写一份，互相打架）。
 *
 * 关键口径（Codex 2026-11-30 逐条确认）：
 *   · 正文取 `emailParts(...).comparable` —— 称呼、**已保存的真实签名**、各语言退订句都要剥掉；
 *   · 英文按「带重音的拉丁词」计数（café / Müller 不丢词），中文按字；
 *   · 数值/认证主张必须能追到**同一主体的已核实证据**：客户侧（Tavily）证据不能拿来证明
 *     「我们降本 12%」；同数字不同主体直接判不合格；
 *   · 品牌禁止约会议时，只拦**邀约语境**（book a call / 15-minute call / demo / zoom），
 *     不拦 call-off orders 这类业务词。
 */
import { emailParts } from "./email-parts";
import { countProse, isWordLanguage, lengthRule, normalizeLanguage } from "./mail-language";

export const SUBJECT_MAX_WORDS = 6;
export const SUBJECT_MAX_CJK_CHARS = 18;
export type StandardIssue = { code: string; detail: string };

export type StandardInput = {
  subject: string;
  body: string;
  language?: string;
  /** 已保存的签名全文（真实信里传 emails.signatureText） */
  signatureText?: string;
  /** 发信人姓名，用于剔除称呼行与签字 */
  sellerName?: string;
  /** 品牌是否允许约会议；false 时出现会议邀约即不合格 */
  meetingAllowed?: boolean;
  /** 本品牌已核实证据（自己的认证/降本/产能…） */
  brandEvidence?: string;
  /** 客户侧证据（Tavily/官网原文）——只能用来做「观察到的事实」，不能当本品牌主张 */
  customerEvidence?: string;
};

/** 剥掉称呼、签名、退订后的正文 —— 与生成/质检/计数同一处拆分 */
export function proseBody(raw: string, sellerName = "", signatureText = "") {
  return emailParts(String(raw ?? ""), sellerName, signatureText).comparable;
}

export function checkOutreachStandard(input: StandardInput): { ok: boolean; issues: StandardIssue[]; words: number } {
  const language = normalizeLanguage(input.language);
  // 长度只认 lengthRule（20–30/50；中文 40–80/140），本文件不再保留第二套数字
  const rule = lengthRule(language);
  const subject = String(input.subject || "").trim();
  const body = proseBody(input.body, input.sellerName || "", input.signatureText || "");
  const issues: StandardIssue[] = [];

  const subjectLen = countProse(subject, language);
  const subjectMax = isWordLanguage(language) ? SUBJECT_MAX_WORDS : SUBJECT_MAX_CJK_CHARS;
  if (subjectLen > subjectMax) {
    issues.push({ code: "subject_words", detail: `标题 ${subjectLen} ${isWordLanguage(language) ? "词" : "字"}，上限 ${subjectMax}` });
  }

  const words = countProse(body, language);
  if (words > rule.hardMax) {
    issues.push({ code: isWordLanguage(language) ? "body_words" : "body_chars", detail: `正文 ${words} ${rule.unit}，上限 ${rule.hardMax}` });
  }

  if (input.meetingAllowed === false && hasMeetingInvite(body)) {
    issues.push({ code: "cta_meeting", detail: "品牌禁止约会议，CTA 里不能出现会议邀约" });
  }

  issues.push(...claimIssues(body, { brand: input.brandEvidence || "", customer: input.customerEvidence || "" }));
  return { ok: issues.length === 0, issues, words };
}

/**
 * 邀约语境，不是「出现 call 这个词」：
 *   book/schedule/arrange a (quick) call、15-minute call、hop on a zoom/teams、a short demo
 * 反例（必须放过）：call-off orders、call center、we call it…
 */
export function hasMeetingInvite(body: string): boolean {
  const t = String(body || "");
  if (/\b(book|schedule|arrange|set up|hop on|jump on)\b[^.!?\n]{0,40}\b(call|meeting|chat|demo|zoom|teams)\b/i.test(t)) return true;
  if (/\b(?:10|15|20|30)[-\s]?minute\s+(?:call|meeting|chat|demo)\b/i.test(t)) return true;
  if (/\b(?:zoom|google meet|ms teams|teams)\b/i.test(t)) return true;
  return false;
}

/**
 * 数值/认证主张：必须能追到**同一主体 + 同一主张谓词**的已核实证据。
 *
 * 为什么不能只看「证据里出现过同一个数字」：
 *   · 客户 12% 的市场份额，证明不了「我们帮您降本 12%」（主体错）；
 *   · 本品牌 12% 的退货率，也证明不了「降本 12%」（谓词错）。
 * 所以每条主张都要拆成 {主体, 谓词, 数值} 再和证据比；第一人称/子串都不足以“假装”事实校验。
 *
 * 主体判定（看数字所在分句）：
 *   brand    = we/our/us/我们/我司…
 *   customer = you/your/你们/贵司…  （客户观察允许，但只能用客户证据）
 *   unknown  = 没有明确主体 → 按品牌主张处理（保守）
 */
const CERT_RE = /\b(ISO\s?\d{3,5}|CE|FDA|BSCI|SGS|LFGB|OEKO-TEX|RoHS)\b/gi;
/**
 * REACH 是化学法规名，但也是普通动词 reach。只把**合规语义**的搭配当认证：
 *   reach compliant / reach-compliant / REACH certified / meets reach requirements / comply with REACH
 * 单独的 "reach pet stores" 不算；也不靠大小写区分合规承诺。
 */
const REACH_COMPLIANCE_WORDS = "compliant|compliance|certified|certification|certificate|registered|registration|approved|tested|passed|verified";
const REACH_RE = new RegExp(
  [
    // REACH（可带 EC 编号括注） + 合规词
    `\\bREACH\\b(?:\\s*\\([^)]{0,40}\\))?[\\s-]*(?:${REACH_COMPLIANCE_WORDS})\\b`,
    // 合规词/依据短语 + （with/to）REACH
    "\\b(?:compliant|compliance|certified|certification|registered|meets?|conform(?:s|ing)?\\s+to|comply(?:ing)?(?:\\s+with)?|in\\s+accordance\\s+with|according\\s+to)\\b[\\s-]*(?:with\\s+|to\\s+)?\\bREACH\\b",
    // 中文法规语境
    "(?:符合|通过|满足|遵照|依据)\\s*REACH\\s*(?:法规|认证|标准|检测)?|REACH\\s*(?:法规|认证|检测|合规)",
  ].join("|"),
  "gi",
);
const PERCENT_RE = /\b\d{1,3}(?:\.\d+)?\s?%/g;
const CONTAINER_RE = /\b\d{1,4}\s+containers?\b/gi;

const BRAND_SUBJECT = /\b(we|our|us|we've|we’re|ours)\b|我们|我司|本公司/i;
const CUSTOMER_SUBJECT = /\b(you|your|yours|your team)\b|你们|贵司|贵公司/i;

export type ClaimKind = "cost" | "lead_time" | "defect" | "market_share" | "capacity" | "generic";
const CLAIM_WORDS: Array<[ClaimKind, RegExp]> = [
  ["cost", /(cost|price|pricing|saving|cheaper|reduce|reduction|降本|成本|价格|省下|节省)/i],
  ["lead_time", /(lead time|delivery|shipment|交期|交货|发货)/i],
  ["defect", /(defect|return rate|returns|rejects|不良率|退货率|次品率)/i],
  ["market_share", /(market share|share of the market|市场份额|市占率)/i],
  ["capacity", /(capacity|output|production volume|产能|产量)/i],
];
const kindOf = (text: string): ClaimKind | null => {
  for (const [kind, re] of CLAIM_WORDS) if (re.test(text)) return kind;
  return null;
};
const kindsOf = (text: string): Set<ClaimKind> => {
  const out = new Set<ClaimKind>();
  for (const [kind, re] of CLAIM_WORDS) if (re.test(text)) out.add(kind);
  return out;
};

const stripUrls = (text: string) => String(text || "").replace(/https?:\/\/\S+/gi, " ");

/** 分句/分句切分：不把 \n 写进正则字符类，避免转义踩坑 */
const CLAUSE_SPLIT = /[!?。！？;；,，]|(?<!\d)\.(?!\d)/;
const SENTENCE_SPLIT = /[!?。！？;；]+|(?<!\d)\.(?!\d)|\n+/;

/** 数字所在分句（逗号/分号/句号都切开，避免一句话里两个主张互相串味） */
function clauseOf(text: string, index: number) {
  let start = index;
  while (start > 0 && !CLAUSE_SPLIT.test(text[start - 1]!)) start -= 1;
  let end = index;
  while (end < text.length && !CLAUSE_SPLIT.test(text[end]!)) end += 1;
  return text.slice(start, end);
}

function segments(evidence: string) {
  return String(evidence || "")
    .split(SENTENCE_SPLIT)
    .map((x) => x.trim())
    .filter(Boolean);
}

type EvidenceMatch = "brand" | "customer" | "none";

/** 证据里有没有「同数值 + 同谓词」的分句 */
function evidenceHas(evidence: string, token: string, kind: ClaimKind | null): boolean {
  const t = token.toLowerCase();
  return segments(evidence).some((seg) => {
    if (!seg.toLowerCase().includes(t)) return false;
    if (!kind) return true;
    // 同数值还不够：证据分句必须出现同一类主张谓词。
    // 否则「退货率 12%」会给「降本 12%」背书，等于没校验。
    return kindsOf(seg).has(kind);
  });
}

export function claimIssues(
  body: string,
  evidence: { brand?: string; customer?: string } = {},
): StandardIssue[] {
  const text = stripUrls(body);
  const brand = String(evidence.brand || "");
  const customer = String(evidence.customer || "");
  const issues: StandardIssue[] = [];
  const push = (code: string, detail: string) => issues.push({ code, detail });

  const checks: { re: RegExp; cert: boolean; token?: (m: RegExpExecArray) => string }[] = [
    { re: PERCENT_RE, cert: false },
    { re: CONTAINER_RE, cert: false },
    { re: CERT_RE, cert: true },
    { re: REACH_RE, cert: true, token: () => "REACH" },
  ];
  for (const { re, cert, token: normalize } of checks) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const token = normalize ? normalize(m as RegExpExecArray) : m[0].trim();
      const at = m.index ?? 0;
      const clause = clauseOf(text, at);
      const brandSubject = BRAND_SUBJECT.test(clause);
      const customerSubject = CUSTOMER_SUBJECT.test(clause);
      const kind = kindOf(clause);

      if (cert) {
        if (evidenceHas(brand, token, null)) continue;
        if (evidenceHas(customer, token, null) && brandSubject) {
          push("claim_subject_mismatch", `「${token}」只出现在客户证据里，却被写成本品牌的认证`);
          continue;
        }
        push("claim_certification", `「${token}」没有本品牌已核实的来源证据`);
        continue;
      }

      const inBrand = evidenceHas(brand, token, kind);
      const inCustomer = evidenceHas(customer, token, kind);
      const valueInCustomer = evidenceHas(customer, token, null);
      const valueInBrand = evidenceHas(brand, token, null);

      if (customerSubject && !brandSubject) {
        // 客户观察：只认客户证据（同值同谓词）；本品牌证据不能拿来替客户说
        if (inCustomer) continue;
        push("claim_number", `「${token}」是客户侧说法，但客户证据里没有同一数值与主张`);
        continue;
      }
      if (inBrand) continue;
      if (valueInCustomer) {
        push("claim_subject_mismatch", `「${token}」只出现在客户证据里，却被写成本品牌的说法`);
        continue;
      }
      if (valueInBrand) {
        push("claim_number", `「${token}」在本品牌证据里对应的不是这个主张${kind ? `（${kind}）` : ""}`);
        continue;
      }
      push("claim_number", `「${token}」没有本品牌已核实的来源证据${kind ? `（${kind}）` : ""}`);
    }
  }
  return issues;
}

/** 兼容旧名字 */
export const unsourcedClaimIssues = (body: string, evidence = "") => claimIssues(body, { brand: evidence });
