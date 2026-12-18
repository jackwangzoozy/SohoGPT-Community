import { emailParts } from "./email-parts";
import { isSellerFact } from "./seller-facts";
import { actionRequests, isActionRequest } from "./email-cta";
/**
 * 开发信质量评审。满分 100。编造认证、案例、效果数据或价格时一票否决，最终 0 分。
 * 未完成同批比较时不能确认。硬性要求（3 个标题、每个不超过 8 词、正文不超过 120 词、正文 0 个链接）
 * 不满足时也不能确认，即使扣分后的总分仍不低于 80。
 * 按写作标准 v2（0055）：3–5 句短信，一句说对方 + 一句说我们（年限或品类）就算结构完整。
 *
 * v2.1 的四项调整（都对机器可查的那部分下手，不假装能评判文采）：
 *  ① CTA 只数「真正的行动请求」，`let me know …` 这类给台阶的陈述不再算第二个问句；
 *  ② 第③句（对口卖点）从结构项里拆出来单列 8 分：不写不扣分，写了却罗列或跑偏才扣；
 *  ③ 语言项加两条「像人」检查：句子长度几乎等长、连续句子同一句式开头；
 *  ④ 事实项加两条「说过了头」检查：把档案的交期/检验说成更具体的节点、引用对方还没拿到的资料。
 *
 * 所有品牌同一套口径，不按品牌名分支：品牌差异只体现在事实（产品、优势、品类）与内容禁区上。
 */
import { findUnsendable, outboundBody, proseWords, undeliveredRefs } from "@/lib/write-email";
import { countProse, isWordLanguage, lengthRule, normalizeLanguage, wordTokens } from "@/lib/mail-language";
import { exclusionHits } from "@/lib/content-rules";
import { claimIssues } from "@/lib/outreach-standard";
import { commercialPolicyIssues, type CommercialPolicy } from "./commercial-policy";
import { productClaimIssues, type ProductFact } from "./product-catalog";
import { optOutIndex, stripOptOut } from "@/lib/email-closing";

export const QUALITY_PASS = 80;
export const QUALITY_RULE_VERSION = "v3.3";

export type QualityDeduction = { points: number; reason: string };
export type QualityItem = { id: number; name: string; max: number; score: number; deductions: QualityDeduction[] };
export type QualityStatus = "可进入草稿确认" | "不合格" | "待批次评审";

export type QualityPeer = { id: string; company?: string; subjects: string[]; body: string; signatureText?: string };

export type QualityInput = {
  signatureText?: string;
  signatureImageId?: string;
  kind?: "first" | "reply" | "followup";
  styleVersion?: string;
  subjects: string[];
  body: string;
  /** products：主打品类和产品词；foundedYear：成立年份（第②句写了就算我方事实） */
  seller: { name: string; products: string[]; foundedYear?: number | null };
  lead: { company: string; country: string; business: string };
  /** 已核实事实原文。评审只能把这些和卖家/客户字段当成事实。 */
  facts?: string[];
  /** 客户侧证据（Tavily/官网原文）：只支撑“客户观察”，不能当本品牌主张 */
  customerEvidence?: string;
  /** 品牌档案里的内容禁区（`content_exclusions`）。命中即硬性不合格，不看分数。 */
  contentExclusions?: string;
  commercialPolicy?: Partial<CommercialPolicy>;
  productCatalog?: ProductFact[];
  productScope?: string;
  /**
   * 这封信之前，对方**实际已经拿到**的交付物（spec / quote / sample / checklist …）。
   * 只在跟进信用得上：传了空数组表示「对方什么都没收到」，正文再出现 `the spec sheet`、
   * `the quote` 这种确指就是凭空引用。不传等于不检查（首封本来就没有前置交付物）。
   */
  priorDeliverables?: string[];
  peers?: QualityPeer[];
  /** 显式 false 表示这封信还没做同批比较。 */
  batchCompleted?: boolean;
  /**
   * 这封信的目标语言（en/es/de/fr/it/zh）。决定字数口径、标题长度口径和
   * 「正文里有中文」是否算违规。不传按英文处理，老数据行为不变。
   */
  language?: string;
};

export type QualityReview = {
  /** 已明确配置的商业禁令，普通质量覆盖不能绕过。 */
  mandatory_reasons?: string[];
  rule_version: string;
  input_fingerprint?: string;
  final_score: number;
  status: QualityStatus;
  veto: boolean;
  veto_reasons: string[];
  hard_fail: boolean;
  hard_reasons: string[];
  confirmable: boolean;
  word_counts: { subject_lines: number[]; body: number };
  batch_review: { completed: boolean; matched_letter_ids: string[]; similarity_flags: string[] };
  items: QualityItem[];
};

const ITEM_NAMES = [
  "三个邮件标题",
  "正文字数",
  "针对客户业务的第一句",
  "一句说对方、一句说我们、一个问句",
  "第③句对口卖点",
  "事实准确性",
  "同批信件差异化",
  "语言与语气",
  "签名与发送合规性",
];

const CERT = /\b(?:OEKO-TEX|ISO\s?\d{3,5}|BSCI|FDA|SGS|GOTS|SEDEX|GRS)\b|\bCE\b|\bUL\b/i;
const PRICE = /(?:\$|USD|EUR|£|CNY|RMB)\s?\d|\b\d+(?:\.\d+)?\s?(?:USD|EUR|GBP)\b|prices start|start at \$\d|per set/i;
const EFFECT = /\b\d+\s*%|\b\d+\s+(?:hotel )?clients?\b|\bcut\b[^.]{0,40}\bby\b/i;
const CASE_STUDY = /\bhelped\s+\d+\b|\bour clients\b|\bcase study\b/i;
/**
 * 垃圾邮件式表达。**这里不能放 `100%`**：B2B 档案里「100% inspection before shipment」是
 * 最有力的真卖点，把它当垃圾词等于逼写信人绕着自己的优势走。
 * （旧规则写了 `\b100%\b`，`%` 后面不可能有词边界，这条其实从来没命中过——留着比删掉更误导人。）
 */
const SPAM = /\b(?:ACT NOW|BUY NOW|LIMITED TIME|CLICK HERE|risk-free)\b/i;
const GENERIC = /^(?:i hope you(?:'re| are)|hope this (?:email )?finds you|dear buyer|hello there|good (?:morning|day|afternoon))\b/i;
const SELLER_OPEN = /^(?:we are|we're|our company|i am|i'm)\b/i;
/**
 * 真正的行动请求（v2.1）。只认两类：
 *  - 问句（带问号）；
 *  - 明确让收件人做一件事（句首祈使 reply/send/confirm…，或 shall I / would you 这种提议）。
 * `Let me know if the spec format is wrong.` 是给台阶的陈述，不是第二个请求——以前它被算成
 * 「多个问句」扣 3 分，等于惩罚替对方留退路的写法。
 */
/**
 * 把档案事实「说得更具体」：档案写 `inspection before shipment`，信里成了 `before packing`；
 * 档案只写 `samples in 7–10 days`，信里成了「从广州发出」。这类改写比编造更难抓，
 * 也更容易被当真，所以单独查：出现档案里没有的工序节点就扣分。
 */
const STAGE_CLAIM = /\b(?:before|after|during)\s+(?:packing|packaging|production|manufacturing|loading|shipment|dispatch|inspection)\b/gi;
/**
 * 确指的前置交付物检测在 `write-email.ts` 的 `undeliveredRefs`（写信侧拦截同一个信号，
 * 两处用一份正则，避免「评分说没问题、写信侧却丢了这封」）。
 */
const GRAMMAR = /\b(?:bedding are|towels is|we is|datas|informations)\b/i;
const HYPE = /\b(?:the best ever|guaranteed|amazing|incredible|unbelievable)\b/i;
const SOURCE_LEAK =
  /listed as the source|your maps listing|maps listing|google maps|i found (?:you|this) on|scraped from|数据来源|来源链接|according to (?:the|your) (?:listing|maps)|contact details were listed/i;
/** 标题里的营销味：感叹号与自吹词。`manufacturer / professional` 不算 —— 它们是事实性定位，B2B 标题里常见且有用。 */
const TITLE_HYPE = /!|\b(?:best|cheapest|number one|#1|guaranteed|amazing|unbeatable)\b/i;
/** 首句照抄业务标签：「X is a hotel supplies supplier in …」「supplies supplier」。 */
const SUPPLIER_LABEL = /\b(?:is|are|operates as|works as)\s+an?\s+[a-z\s&-]{0,30}(?:supplier|distributor|trading company)\b|\bsupplies\s+supplier\b/i;
const URL_IN_PROSE = /https?:\/\/|www\.[a-z0-9.-]+\.[a-z]{2,}/i;
/** v2：正文里不许有任何链接或邮箱地址 */
const LINK_IN_BODY = /https?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]{2,}|[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
// 签名里的链接：带 http/www 的网址，以及不带前缀的 example.com、linkedin.com/in/x 这种（邮箱地址不算链接）
const LINKS = /https?:\/\/\S+|\b(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|co|io|cn|hk|de|uk|ae|sa|biz|info|shop)\b(?:\/\S*)?/gi;
const EMAILS = /[^\s@]+@[^\s@]+\.[a-z]{2,}/gi;

/** 与生成/标准同一分词：重音与数字/型号不丢词（实现见 lib/mail-language.ts） */
export function englishWords(text: string): string[] {
  return wordTokens(text.replace(/[’]/g, "'"));
}

/** 标题长度：拉丁语系按词，中文按汉字。标题上限两种口径都是「等效 8 个英文词」。 */
function subjectSize(text: string, language: string) {
  return isWordLanguage(language) ? englishWords(text).length : countProse(text, language);
}

function item(id: number, max: number, deductions: QualityDeduction[]): QualityItem {
  const lost = deductions.reduce((n, d) => n + d.points, 0);
  return { id, name: ITEM_NAMES[id - 1]!, max, score: Math.max(0, max - lost), deductions };
}

/** 分句：拉丁语系按 .!? + 空格，中文按 。！？； 直接切（中文句号后不带空格）。 */
function sentences(text: string) {
  return text
    .replace(/\b(?:Co|Ltd|Inc|Corp)\./gi, m => m.slice(0, -1))
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+|(?<=[。！？；])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normWords(text: string): string[] {
  return text.toLowerCase().match(/[\u3400-\u9fff]|[a-zà-öø-ÿ0-9]+(?:'[a-zà-öø-ÿ]+)*/g) ?? [];
}

function trigrams(words: string[]) {
  const out: string[] = [];
  for (let i = 0; i + 2 < words.length; i++) out.push(words.slice(i, i + 3).join(" "));
  return out;
}

function jaccard(a: string[], b: string[]) {
  const A = new Set(a);
  const B = new Set(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  const union = A.size + B.size - inter;
  return union ? inter / union : 0;
}


function sharedExcerpt(a: string[], b: string[], n: number) {
  const theirs = new Set(Array.from({ length: Math.max(0, b.length - n + 1) }, (_, i) => b.slice(i, i + n).join(" ")));
  for (let i = 0; i + n <= a.length; i++) { const text = a.slice(i, i + n).join(" "); if (theirs.has(text)) return text; }
  return "";
}

function related(subject: string, body: string, lead: QualityInput["lead"]) {
  const words = new Set(normWords(`${body} ${lead.company} ${lead.country} ${lead.business}`).filter((w) => w.length >= 4));
  return normWords(subject).some((w) => w.length >= 4 && words.has(w));
}


function factBlob(input: QualityInput) {
  return [input.seller.name, ...input.seller.products, input.lead.company, input.lead.country, input.lead.business, ...(input.facts ?? [])]
    .join("\n")
    .toLowerCase();
}

function supported(pattern: RegExp, email: string, facts: string) {
  const hits = email.match(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g"));
  if (!hits?.length) return true;
  return hits.every((hit) => facts.includes(hit.toLowerCase()));
}

export function reviewOutreachEmail(raw: QualityInput): QualityReview {
  // 语言决定字数口径与标题口径；不传按英文，历史行为和测试口径都不变
  const language = normalizeLanguage(raw.language);
  const rule = lengthRule(language);
  // 标题上限：拉丁语系 6 词；中文 18 个汉字（与生成提示同一口径）
  const titleMax = isWordLanguage(language) ? 6 : 18;
  const bodyIn = outboundBody(raw.body);
  const { prose, signature } = emailParts(bodyIn, raw.seller.name, raw.signatureText);
  const subjects = raw.subjects.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
  const subjectCounts = subjects.map((s) => subjectSize(s, language));
  // v2 口径：不算问候行和退订句
  const bodyCount = proseWords(prose, language);
  // 查链接只看退订句之前的正文：签名认不出来时（签名里没写公司名），官网那行也不能算成正文链接。
  // 退订句可能是任意语言，所以按 optOutIndex 找位置，而不是只搜英文原文。
  const optOutAt = optOutIndex(prose)?.start ?? -1;
  const unsubAt = optOutAt >= 0 ? optOutAt : prose.search(/if this isn't relevant, just reply|not a fit\?/i);
  const letterOnly = unsubAt >= 0 ? prose.slice(0, unsubAt) : prose;
  // v2.1：退订句本身带问号（`Not a fit? …`），切句之前必须剥掉。
  // 不剥的后果很具体：合规那一行会被算成第二个 CTA，写信人因为守法被扣分。
  const proseNoOptOut = stripOptOut(prose);
  const first = sentences(proseNoOptOut)[0] ?? "";
  const facts = factBlob(raw);
  const emailBlob = `${subjects.join("\n")}\n${prose}`;

  const vetoReasons: string[] = [];
  if (!supported(CERT, emailBlob, facts)) vetoReasons.push("编造认证或审核结果");
  if (!supported(PRICE, emailBlob, facts)) vetoReasons.push("编造报价或价格");
  if (!supported(EFFECT, emailBlob, facts)) vetoReasons.push("编造业绩或效果数据");
  if (!supported(CASE_STUDY, emailBlob, facts)) vetoReasons.push("编造客户案例或合作关系");
  const veto = vetoReasons.length > 0;

  const titleDeductions: QualityDeduction[] = [];
  if (subjects.length !== 3) titleDeductions.push({ points: 4, reason: `标题数量是 ${subjects.length}，不是 3` });
  for (const [i, n] of subjectCounts.entries()) {
    if (n > titleMax) titleDeductions.push({ points: 2, reason: `标题 ${i + 1} 有 ${n} ${rule.unit}` });
  }
  const lowered = subjects.map((s) => s.toLowerCase());
  if (new Set(lowered).size < lowered.length) titleDeductions.push({ points: 2, reason: "有标题完全相同" });
  for (const [i, title] of subjects.entries()) {
    if (TITLE_HYPE.test(title)) titleDeductions.push({ points: 2, reason: `标题 ${i + 1} 有感叹号或自吹词` });
  }
  if (subjects.length && subjects.every((s) => !related(s, prose, raw.lead))) {
    titleDeductions.push({ points: 2, reason: "标题与正文和客户都无关" });
  }

  const lengthDeductions: QualityDeduction[] = [];
  // 字数门槛按语言口径（中文是汉字数），不再有品牌专属的写死值
  const hardMax = rule.hardMax;
  const softMax = rule.max;
  if (bodyCount > hardMax) lengthDeductions.push({ points: 10, reason: `正文 ${bodyCount} ${rule.unit}，超过 ${hardMax}，需要重写` });
  else if (bodyCount > softMax) lengthDeductions.push({ points: 4, reason: `正文 ${bodyCount} ${rule.unit}，超过 ${softMax}` });

  const openDeductions: QualityDeduction[] = [];
  const seller = raw.seller.name.trim().toLowerCase();
  if (!first) openDeductions.push({ points: 10, reason: "没有正文首句" });
  else if (GENERIC.test(first)) openDeductions.push({ points: 10, reason: "首句是通用寒暄" });
  else if ((seller && first.toLowerCase().startsWith(seller)) || SELLER_OPEN.test(first)) {
    openDeductions.push({ points: 10, reason: "首句是卖家自我介绍" });
  } else {
    const companyHit = raw.lead.company && first.toLowerCase().includes(raw.lead.company.toLowerCase().slice(0, 12));
    const marketHit = normWords(`${raw.lead.country} ${raw.lead.business}`).some((w) => w.length >= 4 && normWords(first).includes(w));
    if (companyHit && !marketHit) openDeductions.push({ points: 5, reason: "首句只有客户名，没有品类或市场" });
    else if (!companyHit && !marketHit) openDeductions.push({ points: 10, reason: "首句没有联系客户业务" });
    // 把背调里的业务标签原样抄成句子，是最典型的「看起来写了客户、其实什么都没说」
    if (SUPPLIER_LABEL.test(first)) openDeductions.push({ points: 5, reason: "首句照抄供应商/经销标签" });
  }
  const opening = sentences(proseNoOptOut).slice(0, 2).join(" ");
  if (SOURCE_LEAK.test(prose) || URL_IN_PROSE.test(opening)) {
    openDeductions.push({ points: 15, reason: "开场暴露采集来源、类目标签或网址" });
  }

  const parts = sentences(proseNoOptOut);
  const questions = actionRequests(prose);
  // 我方事实：提到我方品类/产品、成立年份或 since 年份（v2 第②句）
  const sellerFacts = parts.filter(s => !isActionRequest(s) && isSellerFact(s, raw.seller));
  const shapeDeductions: QualityDeduction[] = [];
  if (!sellerFacts.length) shapeDeductions.push({ points: 7, reason: "缺少说我们的那句（真实身份及相关品类，年限可选）" });
  if (!questions.length) shapeDeductions.push({ points: 6, reason: "缺少问句" });
  else if (questions.length > 1) shapeDeductions.push({ points: 3, reason: "有多个问句" });
  const meeting = (raw.kind ?? "first") === "first" && /\b(?:\d+[ -]minute (?:call|meeting)|(?:schedule|book|arrange) (?:a |an )?(?:call|meeting)|zoom (?:call|meeting))\b|预约.{0,6}(?:会议|通话)|(?:llamada|réunion|gespräch|riunione).{0,15}\d+/i.test(proseNoOptOut);

  /**
   * 第③句（对口卖点）单列评分。标准里它是可选的，所以**没写不扣分**；
   * 扣分只落在机器真能判的两件事上：把卖点罗列成一份清单、或者一口气堆两句以上。
   * 「这条卖点对客户是否真的对口」机器判不了，留给人工——这里不假装能判。
   */
  const size = (s: string) => (isWordLanguage(language) ? englishWords(s).length : countProse(s, language));
  const customerWords = normWords(`${raw.lead.company} ${raw.lead.country} ${raw.lead.business}`).filter((w) => w.length >= 4);
  const angleParts = parts.filter(
    (s) => !isActionRequest(s) && !sellerFacts.includes(s) && !customerWords.some((w) => normWords(s).includes(w)),
  );
  const angleDeductions: QualityDeduction[] = [];
  if (angleParts.length > 2) angleDeductions.push({ points: 4, reason: `有 ${angleParts.length} 句都在讲卖点，只留一句` });
  for (const s of angleParts) {
    const items = (s.match(/[,;，；]/g) ?? []).length;
    if (items >= 2 && size(s) >= (isWordLanguage(language) ? 12 : 22)) {
      angleDeductions.push({ points: 4, reason: "第③句在罗列整串卖点，应该只主打一条" });
      break;
    }
  }

  const factDeductions: QualityDeduction[] = [];
  if (!veto) {
    const promise = /\b(?:guarantee|lowest price|best quality in the market)\b/i;
    if (promise.test(emailBlob) && !supported(promise, emailBlob, facts)) {
      factDeductions.push({ points: 8, reason: "未经提供的效果或能力承诺" });
    }
  }
  if (SOURCE_LEAK.test(`${subjects.join("\n")}\n${prose}`) || URL_IN_PROSE.test(opening)) {
    factDeductions.push({ points: 20, reason: "正文暴露数据来源或开场贴了网址" });
  } else if (LINK_IN_BODY.test(letterOnly)) {
    factDeductions.push({ points: 20, reason: "正文里有链接或邮箱地址" });
  }
  if (/\[[^\[\]\r\n]{1,80}\]/.test(`${subjects.join("\n")}\n${prose}`)) {
    factDeductions.push({ points: 20, reason: "含方括号占位" });
  }
  // v2.1：把档案事实说得更具体（before shipment → before packing）。
  // 这类改写不影响分数的老漏洞在于：它比编造更细、更像真的，而旧的 veto 只查认证/价格/数字。
  const stages = [...new Set((prose.match(STAGE_CLAIM) ?? []).map((x) => x.toLowerCase()))];
  for (const stage of stages) {
    if (!facts.includes(stage)) {
      factDeductions.push({ points: 6, reason: `把档案说成了更具体的工序节点：${stage}` });
    }
  }
  // v2.1：引用对方还没拿到的资料（跟进信场景；不传 priorDeliverables 就不查，首封本来没有前置交付物）
  if (raw.priorDeliverables) {
    const have = raw.priorDeliverables.map((d) => d.toLowerCase());
    for (const ref of undeliveredRefs(prose)) {
      const kind = ref.replace(/^(?:the|that|this|my|our)\s+/, "");
      const known = have.some((d) => d && (kind.startsWith(d) || d.startsWith(kind.replace(/\s+sheet$/, ""))));
      if (!known) factDeductions.push({ points: 5, reason: `引用了对方还没拿到的资料：${ref}` });
    }
  }

  // 退订句按语言剥掉（以前只认英文那句，非英文信的字数会被退订句撑过软上限）
  const comparable = stripOptOut(prose);
  const batchCompleted = raw.batchCompleted !== false;
  const flags: string[] = [];
  const matched = new Set<string>();
  const diffDeductions: QualityDeduction[] = [];
  if (batchCompleted) {
    const mineSubjects = subjects.map((s) => normWords(s));
    const mineOpen = normWords(first);
    const personalized = (body: string) => sentences(body).filter(s => !isSellerFact(s, raw.seller)).join("\n");
    const mineBody = normWords(personalized(comparable));
    for (const peer of raw.peers ?? []) {
      const peerBodyRaw = emailParts(peer.body, raw.seller.name, peer.signatureText).comparable;
      const peerLabel = peer.company || peer.id;
      const peerOpen = sentences(peerBodyRaw)[0] ?? "";
      let hit = false;
      for (const mine of mineSubjects) {
        for (const other of peer.subjects) {
          const them = normWords(other);
          if (mine.join(" ") && mine.join(" ") === them.join(" ")) {
            flags.push(`${peer.id}:标题相同`);
            hit = true;
          } else if (jaccard(trigrams(mine), trigrams(them)) >= 0.8) {
            flags.push(`${peer.id}:标题相似`);
            hit = true;
          }
        }
      }
      if (hit) diffDeductions.push({ points: 4, reason: `与 ${peerLabel} 的标题重复` });
      if (jaccard(trigrams(mineOpen), trigrams(normWords(peerOpen))) >= 0.75) {
        flags.push(`${peer.id}:首句相似`);
        diffDeductions.push({ points: 5, reason: `与 ${peerLabel} 的首句重复` });
        hit = true;
      }
      const peerBody = normWords(personalized(peerBodyRaw));
      if (mineBody.length >= 20 && peerBody.length >= 20 && jaccard(trigrams(mineBody), trigrams(peerBody)) >= 0.7) {
        flags.push(`${peer.id}:正文相似`);
        diffDeductions.push({ points: 6, reason: `与 ${peerLabel} 的正文重复` });
        hit = true;
      }
      const excerpt = sentences(comparable).filter(s => !isSellerFact(s, raw.seller))
        .flatMap(s => sentences(peerBodyRaw).filter(p => !isSellerFact(p, raw.seller)).map(p => sharedExcerpt(normWords(s), normWords(p), 8))).find(Boolean);
      if (excerpt) {
        flags.push(`${peerLabel}:连续片段：${excerpt}`);
        diffDeductions.push({ points: 2, reason: `与 ${peerLabel} 有连续片段相同：“${excerpt}”（建议检查）` });
        hit = true;
      }
      if (hit) matched.add(peer.id);
    }
  }

  const toneDeductions: QualityDeduction[] = [];
  if (GRAMMAR.test(prose)) toneDeductions.push({ points: 2, reason: "明显语法错误" });
  if (HYPE.test(prose)) toneDeductions.push({ points: 2, reason: "夸张表达" });
  if (SPAM.test(prose)) toneDeductions.push({ points: 1, reason: "垃圾邮件式表达" });
  /**
   * v2.1「像人」检验。AI 味最明显的两个来源，恰好都是词表查不出来的：
   * 每句都差不多长（读起来像填模板）、连续三句同一个词开头（Your… / We… / Our…）。
   * 阈值故意放宽：人写的信本来就有长短，只有「几乎等长」才判。
   */
  const sizes = parts.map(size).filter((n) => n > 0);
  if (sizes.length >= 3) {
    const mean = sizes.reduce((a, b) => a + b, 0) / sizes.length;
    const sd = Math.sqrt(sizes.reduce((a, b) => a + (b - mean) ** 2, 0) / sizes.length);
    if (mean >= 12 && sd < 2) toneDeductions.push({ points: 2, reason: "句子长度几乎一样，读起来像模板" });
  }
  const openers = parts.map((s) => normWords(s)[0] ?? "");
  for (let i = 0; i + 2 < openers.length; i++) {
    if (openers[i] && openers[i] === openers[i + 1] && openers[i] === openers[i + 2]) {
      toneDeductions.push({ points: 2, reason: `连续三句都用 ${openers[i]} 开头` });
      break;
    }
  }

  const signDeductions: QualityDeduction[] = [];
  if (!signature && !raw.signatureImageId) signDeductions.push({ points: 3, reason: "没有签名块" });
  else if (seller && !signature.toLowerCase().includes(seller)) signDeductions.push({ points: 1, reason: "签名没有公司名称" });
  if ((signature.replace(EMAILS, " ").match(LINKS) ?? []).length > 1) signDeductions.push({ points: 2, reason: "签名里超过 1 个链接（只放官网）" });

  // 0114：原先这里有一条「requireUnsubscribe && !hasOptOut → 扣 2 分」，但从来没有调用方传过
  // requireUnsubscribe，等于死代码。退订句按业主要求删除后，这条规则只会误伤新信，一并移除。

  // 权重：结构 20 拆成「结构 12 + ③对口 8」，总分仍是 100。
  const items = [
    item(1, 10, titleDeductions),
    item(2, 10, lengthDeductions),
    item(3, 15, openDeductions),
    item(4, 12, shapeDeductions),
    item(5, 8, angleDeductions),
    item(6, 20, factDeductions),
    item(7, 15, diffDeductions),
    item(8, 5, toneDeductions),
    item(9, 5, signDeductions),
  ];
  const rawScore = items.reduce((n, it) => n + it.score, 0);
  const hardReasons: string[] = [];
  const mandatory = [...commercialPolicyIssues(`${subjects.join("\n")}\n${bodyIn}`, raw.commercialPolicy),
    ...productClaimIssues(`${subjects.join("\n")}\n${bodyIn}`, raw.productCatalog, raw.productScope)];
  hardReasons.push(...mandatory);
  if (meeting) hardReasons.push("首封开发信直接邀约会议，请改成一个轻量请求");
  if (subjects.length !== 3) hardReasons.push(`标题 ${subjects.length} 个`);
  subjectCounts.forEach((n, i) => {
    if (n > titleMax) hardReasons.push(`标题 ${i + 1} 为 ${n} ${rule.unit}`);
  });
  if (new Set(lowered).size < lowered.length) hardReasons.push("标题重复");
  for (const [i, title] of subjects.entries()) {
    if (TITLE_HYPE.test(title)) hardReasons.push(`标题 ${i + 1} 有感叹号或自吹词`);
  }
  if (bodyCount > hardMax) hardReasons.push(`正文 ${bodyCount} ${rule.unit}`);
  if (LINK_IN_BODY.test(letterOnly)) hardReasons.push("正文里有链接或邮箱地址");
  if (SOURCE_LEAK.test(prose) || URL_IN_PROSE.test(sentences(prose).slice(0, 2).join(" "))) hardReasons.push("暴露数据来源或网址");
  if (flags.some((f) => f.includes("正文相似"))) hardReasons.push("与同批信件正文重复");
  const leak = findUnsendable(subjects.join("\n"), prose, language);
  if (leak) hardReasons.push(leak);
  /**
   * 数字/认证主张：同主体 + 同谓词 + 同数值才放行。
   * 之前只比「证据里有没有同一个数字」，客户 12% 市场份额能给“我们降本 12%”背书，
   * 本品牌 12% 退货率也能被当成降本证据。这里复用标准模块的判定，不另写一套。
   */
  const factsAll = (raw.facts ?? []).map((f) => String(f)).join("\n");
  const brandEvidence = [raw.seller.name, ...raw.seller.products, factsAll].join("\n");
  const customerEvidence = [raw.lead.company, raw.lead.country, raw.lead.business, raw.customerEvidence || "", factsAll].join("\n");
  for (const issue of claimIssues(emailBlob, { brand: brandEvidence, customer: customerEvidence })) {
    hardReasons.push(issue.detail);
  }
  // 品牌禁区：档案里明写不许说的话，命中就不能自动确认。以前这里什么都不查，写了也照样满分。
  for (const hit of exclusionHits(`${subjects.join("\n")}\n${bodyIn}`, raw.contentExclusions)) {
    hardReasons.push(`使用了档案禁止的表述：${hit}`);
  }
  const hardFail = hardReasons.length > 0;
  if (raw.kind === "reply") {
    // 已有往来的回复保留事实、禁区、语言、签名检查，不套首封的三标题、90词和陌生客户结构。
    const replyFacts = factDeductions.filter(d => d.reason !== "正文里有链接或邮箱地址");
    const replyItems = [item(6, 20, replyFacts), item(8, 5, toneDeductions), item(9, 5, signDeductions)];
    const replyHard = hardReasons.filter(r => mandatory.includes(r) || r.startsWith("使用了档案禁止") || r === leak || r === "暴露数据来源或网址");
    if (!subjects.length) replyHard.push("回复缺少标题");
    const score = veto ? 0 : Math.round(replyItems.reduce((sum, i) => sum + i.score, 0) / 30 * 100);
    const confirmable = !veto && !replyHard.length && score >= QUALITY_PASS;
    return { mandatory_reasons: mandatory, rule_version: QUALITY_RULE_VERSION, final_score: score, status: confirmable ? "可进入草稿确认" : "不合格",
      veto, veto_reasons: vetoReasons, hard_fail: replyHard.length > 0, hard_reasons: replyHard, confirmable,
      word_counts: { subject_lines: subjectCounts, body: bodyCount }, items: replyItems,
      batch_review: { completed: true, matched_letter_ids: [], similarity_flags: [] } };
  }
  const finalScore = veto ? 0 : rawScore;
  let status: QualityStatus;
  if (!batchCompleted) status = "待批次评审";
  else if (veto || hardFail || finalScore < QUALITY_PASS) status = "不合格";
  else status = "可进入草稿确认";
  return {
    mandatory_reasons: mandatory,
    rule_version: QUALITY_RULE_VERSION,
    final_score: finalScore,
    status,
    veto,
    veto_reasons: vetoReasons,
    hard_fail: hardFail,
    hard_reasons: hardReasons,
    confirmable: status === "可进入草稿确认",
    word_counts: { subject_lines: subjectCounts, body: bodyCount },
    batch_review: { completed: batchCompleted, matched_letter_ids: [...matched], similarity_flags: flags },
    items,
  };
}

export function canConfirmDraft(review: Pick<QualityReview, "confirmable">) {
  return review.confirmable;
}
