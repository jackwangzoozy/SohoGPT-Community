/**
 * 开发信结尾与退订句。
 *
 * 退订句是通用合规文案，所有品牌同一套措辞、按语言取。
 *
 * **0114 起不再写进新信**（业主要求删除）。这个模块剩下的价值只有一件事：
 * 历史 86 封已发信里都是这几句，退订意图识别（`stripOptOut` / `hasOptOut` / `optOutIndex`）、
 * 字数统计、去重和签名定位全靠逐字比对。**常量一个都不能删**，删了老邮件的正文会被算进词数、
 * 签名边界也会找不到。
 */
import { normalizeLanguage, type EmailLanguage } from "./mail-language";

/**
 * v2 的退订句原文。**不要删、不要改字**：历史邮件里就是这几句，
 * 识别退订、去重、字数统计、签名定位都靠逐字比对。新信不再用它，但必须永远认得它。
 */
export const OPT_OUT_V2: Record<EmailLanguage, string> = {
  en: `If this isn't relevant, just reply "unsubscribe" and I won't follow up.`,
  es: `Si no es de su interés, responda «baja» y no volveré a escribirle.`,
  de: `Falls das nicht passt, antworten Sie einfach mit „abmelden“, dann melde ich mich nicht mehr.`,
  fr: `Si cela ne vous concerne pas, répondez simplement « désabonnement » et je ne vous relancerai pas.`,
  it: `Se non è di interesse, risponda «cancellami» e non la contatterò più.`,
  zh: `如果不合适，直接回复「退订」，我不会再打扰。`,
};

/**
 * v2.1 的退订句：**位置不动**（仍在 CTA 下方一行、签名之前），只把措辞压短一半。
 *
 * 为什么改措辞：v2 原句 14 个词、以 `If this isn't relevant` 开头，读起来像免责声明；
 * 短句把「不是给你的」放到第一个词，读者一眼就能判断要不要看，模板感也低一档。
 * 合规效力不变：仍然明确给出了「回哪句、我就不再写」的拒收路径。
 */
export const OPT_OUT: Record<EmailLanguage, string> = {
  en: `Not a fit? Reply "stop" and I won't write again.`,
  es: `¿No encaja? Responda «baja» y no volveré a escribir.`,
  de: `Passt es nicht? Antworten Sie „abmelden“, dann schreibe ich nicht mehr.`,
  fr: `Pas concerné ? Répondez « désabonnement » et je n'écrirai plus.`,
  it: `Non fa per lei? Risponda «cancellami» e non scriverò più.`,
  zh: `不合适？回复「退订」，我不会再写。`,
};

/** 英文退订句（v2 原句）。历史数据、测试和签名定位都按这句原文比对。 */
export const LEGACY_OPT_OUT = OPT_OUT_V2.en;

/**
 * 识别表：新旧退订句都认。
 * 少收一句的后果很具体——老邮件的退订句会被算进正文词数，签名边界也会找不到。
 */
const KNOWN_OPT_OUT = [...Object.values(OPT_OUT_V2), ...Object.values(OPT_OUT)];

/** 品牌填了 WhatsApp 时的结尾句：给一个更轻的联系方式，同时留好拒绝台阶。 */
export const WHATSAPP_CLOSING: Record<EmailLanguage, string> = {
  en: "If WhatsApp is easier, message me at the number below. If this isn't a fit, just let me know.",
  es: "Si le resulta más fácil, escríbame por WhatsApp al número de abajo. Si no encaja, dígamelo sin problema.",
  de: "Wenn WhatsApp einfacher ist, schreiben Sie mir an die Nummer unten. Falls es nicht passt, sagen Sie es gern direkt.",
  fr: "Si WhatsApp est plus simple, écrivez-moi au numéro ci-dessous. Si cela ne convient pas, dites-le-moi simplement.",
  it: "Se WhatsApp è più comodo, mi scriva al numero qui sotto. Se non fa per lei, me lo dica senza problemi.",
  zh: "如果 WhatsApp 更方便，可以用下面的号码找我；不合适直接说也没关系。",
};

export function optOutLine(language?: string | null) {
  return OPT_OUT[normalizeLanguage(language)];
}

/** 品牌填了 WhatsApp 时，模板开发信里那句「也可以直接 WhatsApp 我，不合适直说」。 */
export function offlineWhatsAppClosing(language?: string | null) {
  return WHATSAPP_CLOSING[normalizeLanguage(language)];
}

/**
 * 结尾该用哪一句：有 WhatsApp 用 WhatsApp 版（它自带拒绝台阶），
 * 否则用标准退订句。两句话不叠加 —— 叠起来就是「模板味」的来源。
 */
export function closingLine(language?: string | null, opts: { whatsapp?: boolean } = {}) {
  return opts.whatsapp ? offlineWhatsAppClosing(language) : optOutLine(language);
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 空白不敏感、大小写不敏感的单句匹配（模型偶尔会多打一个空格或在句尾换行）。 */
const looseSource = (line: string) => line.trim().split(/\s+/).map(escapeRe).join("\\s+");
/** 剥离用：带 g，配合 String.replace（replace 会自己复位 lastIndex）。 */
const LOOSE_G = KNOWN_OPT_OUT.map((line) => new RegExp(looseSource(line), "gi"));
/**
 * 判断用：不带 g。
 * 带 g 的 RegExp.test 会推进 lastIndex，复用同一个实例会出现「第一次 true、第二次 false」，
 * 这种随机行为比不加检查更糟。
 */
const LOOSE = KNOWN_OPT_OUT.map((line) => new RegExp(looseSource(line), "i"));

/** 去掉正文里的退订句（任意语言、任意位置），用于字数统计与撞车比较。 */
export function stripOptOut(text: string) {
  let out = String(text ?? "");
  for (const re of LOOSE_G) out = out.replace(re, " ");
  return out.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/** 这封信里有没有退订/拒收方式（任一语言）。 */
export function hasOptOut(text: string) {
  const value = String(text ?? "");
  if (LOOSE.some((re) => re.test(value))) return true;
  // 模型偶尔自己写一句同义话，不能因为不是我们的原文就判成"没有退订方式"
  return /unsubscribe|opt[\s-]?out|退订|取消订阅|abmelden|austragen|désabonn|d[ée]sabonn|baja|descadastr|cancellami|disiscriv/i.test(value);
}

const QUOTES = /[“”„«»「」‘’"']/g;
const flat = (text: string) => text.replace(QUOTES, "").replace(/\s+/g, " ").trim().toLowerCase();
const OPT_OUT_FLAT = new Set(KNOWN_OPT_OUT.map(flat));

/**
 * 找到退订句所在位置（按整行比对，引号形态放宽）。
 * 签名定位只认"退订句之前是正文、之后是签名"这个结构，所以要拿到下标而不是布尔值。
 */
export function optOutIndex(body: string): { start: number; end: number } | null {
  const text = String(body ?? "");
  let offset = 0;
  let hit: { start: number; end: number } | null = null;
  for (const line of text.split("\n")) {
    const end = offset + line.length;
    if (OPT_OUT_FLAT.has(flat(line))) hit = { start: offset, end };
    offset = end + 1;
  }
  return hit;
}
