/**
 * 开发信语言：按客户国家自动选。
 *
 * 为什么要做：2.0 之前只写英文，西班牙、德国、法国、意大利的批发商拿到英文冷邮件
 * 的回复率明显低于母语；中国采购商更直接——英文信基本不回。
 *
 * 口径统一放在这里，别处不要各自维护一份语言表：
 *  - 选语言只看客户国家（`languageForCountry`），不看用户界面语言；
 *  - 长度口径按语言区分（`lengthRule`）：拉丁语系按词，中文按汉字数；
 *  - 判断「正文里有没有中文」这类规则也依赖语言，所以 `isWordLanguage` 必须和这里同源。
 */

export const EMAIL_LANGUAGES = ["en", "es", "de", "fr", "it", "zh"] as const;
export type EmailLanguage = (typeof EMAIL_LANGUAGES)[number];

export const EMAIL_LANGUAGE_LABELS: Record<EmailLanguage, string> = {
  en: "英语",
  es: "西班牙语",
  de: "德语",
  fr: "法语",
  it: "意大利语",
  zh: "中文",
};

/** 提示词里用的英文名，方便模型在 JSON 里对齐。 */
export const EMAIL_LANGUAGE_EN: Record<EmailLanguage, string> = {
  en: "English",
  es: "Spanish",
  de: "German",
  fr: "French",
  it: "Italian",
  zh: "Chinese",
};

const ES = [
  "spain", "españa", "espana", "西班牙",
  "mexico", "méxico", "墨西哥",
  "colombia", "哥伦比亚",
  "peru", "perú", "秘鲁",
  "chile", "智利",
  "argentina", "阿根廷",
  "ecuador", "厄瓜多尔",
  "guatemala", "危地马拉",
  "bolivia", "玻利维亚",
  "venezuela", "委内瑞拉",
  "uruguay", "乌拉圭",
  "paraguay", "巴拉圭",
  "costa rica", "哥斯达黎加",
  "panama", "panamá", "巴拿马",
  "dominican republic", "多米尼加",
  "honduras", "洪都拉斯",
  "nicaragua", "尼加拉瓜",
  "el salvador", "萨尔瓦多",
  "cuba", "古巴",
  "puerto rico", "波多黎各",
  "es", "mx", "co", "pe", "cl", "ar", "ec", "gt", "bo", "ve", "uy", "py", "cr", "pa", "do", "hn", "ni", "sv", "cu", "pr",
];

const DE = [
  "germany", "deutschland", "德国",
  "austria", "österreich", "osterreich", "奥地利",
  "switzerland", "schweiz", "suisse", "瑞士",
  "liechtenstein", "列支敦士登",
  "de", "at", "ch", "li",
];

const FR = [
  "france", "法国",
  "belgium", "belgique", "belgië", "比利时",
  "luxembourg", "卢森堡",
  "monaco", "摩纳哥",
  "morocco", "maroc", "摩洛哥",
  "algeria", "algérie", "阿尔及利亚",
  "tunisia", "tunisie", "突尼斯",
  "senegal", "sénégal", "塞内加尔",
  "ivory coast", "côte d'ivoire", "cote d'ivoire", "科特迪瓦",
  "cameroon", "cameroun", "喀麦隆",
  "fr", "be", "lu", "mc", "ma", "dz", "tn", "sn", "ci", "cm",
];

const IT = ["italy", "italia", "意大利", "san marino", "圣马力诺", "vatican", "梵蒂冈", "it", "sm", "va"];

const ZH = ["china", "中国", "中国大陆", "mainland china", "p.r. china", "prc", "台湾", "中国台湾", "taiwan", "香港", "中国香港", "hong kong", "澳门", "中国澳门", "macao", "macau", "cn", "tw", "hk", "mo"];

const TABLE: [EmailLanguage, string[]][] = [
  ["zh", ZH],
  ["es", ES],
  ["de", DE],
  ["fr", FR],
  ["it", IT],
];

/** 国家名（英文全称/中文/ISO-2）→ 语言。认不出来一律英文。 */
export function languageForCountry(country?: string | null): EmailLanguage {
  const raw = String(country ?? "").trim().toLowerCase();
  if (!raw) return "en";
  // 去掉常见后缀，避免 "Germany (DE)" 这种写法认不出来
  const key = raw.replace(/[()（）]/g, " ").replace(/\s+/g, " ").trim();
  for (const [lang, names] of TABLE) if (names.includes(key)) return lang;
  // 长名包含短名："riyadh, saudi arabia" / "south germany"
  for (const [lang, names] of TABLE) {
    if (names.some((name) => name.length > 3 && key.includes(name))) return lang;
  }
  return "en";
}

export function normalizeLanguage(value?: string | null): EmailLanguage {
  const v = String(value ?? "").trim().toLowerCase();
  return (EMAIL_LANGUAGES as readonly string[]).includes(v) ? (v as EmailLanguage) : "en";
}

/**
 * 这条线索用哪种语言写信：**线索上指定的优先，没填才按国家推断**。
 *
 * 为什么需要覆盖：国家只是概率。客户在马德里、网站全英文、联系人叫 Peter，
 * 按国家推西语就写错了；反过来中国采购商在德国分公司也可能用中文。
 * 所有写信入口都从这里取语言，别各自调 `languageForCountry` —— 否则覆盖在某个入口会失效。
 */
export function languageOfLead(lead: { country?: string | null; language?: string | null }): EmailLanguage {
  const explicit = String(lead.language ?? "").trim().toLowerCase();
  // 认不出的值（导入的脏数据、以后删掉的语言）不能强行当英语 —— 那就等于把按国家的推断废了，退回推断更安全
  if ((EMAIL_LANGUAGES as readonly string[]).includes(explicit)) return explicit as EmailLanguage;
  return languageForCountry(lead.country);
}

/** 拉丁语系按词算，中文按汉字算。 */
export function isWordLanguage(language?: string | null): boolean {
  return normalizeLanguage(language) !== "zh";
}

export type LengthRule = { min: number; max: number; hardMax: number; unit: "词" | "汉字"; label: string };

/**
 * 长度口径（**唯一来源**，0123 起换成两份写作标准融合后的新口径）。
 *
 * 旧口径 50–90 / 硬上限 120 与新的「首封 20–30 词、硬上限 50」冲突，
 * 这里只保留一份：生成提示、质检、批量起草都读它，不再各自写一遍。
 * 中文不套空格分词：按字计，40–80 字、硬上限 140 字（≈ 20–30 英文词的信息量）。
 */
export function lengthRule(language?: string | null): LengthRule {
  const lang = normalizeLanguage(language);
  if (lang === "zh") return { min: 40, max: 80, hardMax: 140, unit: "汉字", label: "40–80 个汉字（硬上限 140）" };
  return { min: 20, max: 30, hardMax: 50, unit: "词", label: "20–30 个词（硬上限 50）" };
}

/**
 * **唯一分词口径**：重音字母、数字、型号（PF-40）、连字符词都算一个词。
 * 生成提示的“词数”、质检的正文/标题计数、标准模块的判定全部走这里，
 * 不再各写一套（0123 之前三处正则不一致：一处丢数字、一处丢重音）。
 */
export function wordTokens(text: string): string[] {
  return String(text ?? "").match(/[A-Za-zÀ-ÿĀ-ſ0-9]+(?:[-'’-][A-Za-zÀ-ÿĀ-ſ0-9]+)*/g) ?? [];
}

/** 拉丁/带重音字母都算一个词；中文不适用（走 countProse 的汉字分支）。 */
export function latinWords(text: string): string[] {
  return wordTokens(text);
}

/** 正文计数：去掉问候行与退订句之后按语言口径数。 */
export function countProse(text: string, language?: string | null): number {
  const lang = normalizeLanguage(language);
  if (lang === "zh") return (String(text ?? "").match(/[\u4e00-\u9fff]/g) ?? []).length;
  return latinWords(text).length;
}

/** 给提示词用的语言要求那一段。 */
export function languageInstruction(language?: string | null): string {
  const lang = normalizeLanguage(language);
  const rule = lengthRule(lang);
  if (lang === "en") {
    return `正文用英语写，长度 ${rule.label}（问候、退订句不算）。`;
  }
  if (lang === "zh") {
    return [
      `正文用中文写，长度 ${rule.label}（问候、退订句不算）。中文信不要中英混排：除公司名、型号、单位、认证缩写外，不要整句英文。`,
      `问候用「您好，」或「尊敬的 X 团队，」，不要写 Hi/Dear + 英文公司名。标题也用中文，不超过 18 个汉字。`,
    ].join("");
  }
  return [
    `正文用${EMAIL_LANGUAGE_LABELS[lang]}（${EMAIL_LANGUAGE_EN[lang]}）写，长度 ${rule.label}（问候、退订句不算）。`,
    `公司名、产品型号、认证缩写保留原文；其余句子不要退回英语。标题也用${EMAIL_LANGUAGE_LABELS[lang]}。`,
  ].join("");
}

/** 各语言的称呼示例，给模型看的，不要机械复制。 */
export const GREETING_EXAMPLES: Record<EmailLanguage, string> = {
  en: "Hi Nora, / Dear ACME team,",
  es: "Hola Nora, / Estimado equipo de ACME,",
  de: "Hallo Nora, / Sehr geehrtes Team von ACME,",
  fr: "Bonjour Nora, / Bonjour l'équipe ACME,",
  it: "Gentile Nora, / Gentile team ACME,",
  zh: "您好，Nora / 尊敬的 ACME 团队，",
};

/** 有姓名时的单人称谓开头（后面接名字）。 */
const SALUTATION: Record<EmailLanguage, string> = {
  en: "Hi",
  es: "Hola",
  de: "Hallo",
  fr: "Bonjour",
  it: "Gentile",
  zh: "您好",
};

export function salutationOf(language?: string | null): string {
  return SALUTATION[normalizeLanguage(language)];
}

/** 没有联系人姓名时的默认问候行（含收尾标点）。 */
export function defaultGreeting(language: string | null | undefined, company: string): string {
  const lang = normalizeLanguage(language);
  const name = company.trim();
  if (lang === "zh") return `尊敬的${name}团队，`;
  if (lang === "es") return `Estimado equipo de ${name},`;
  if (lang === "de") return `Sehr geehrtes Team von ${name},`;
  if (lang === "fr") return `Bonjour l'équipe ${name},`;
  if (lang === "it") return `Gentile team ${name},`;
  return `Dear ${name} team,`;
}

/**
 * 识别正文开头的问候行（多语言）。命中的整行（含逗号）会被替换成规范称呼。
 * 行内长度限制 160，避免把正常句子当问候。
 * 拉丁语系的词要求有词边界（免得 Hi 命中 Hilton）；中文不能加 \b——汉字不是 \w，加了就永远不匹配。
 */
export const GREETING_LINE_RE =
  /^(?:(?:Dear|Hi|Hello|Greetings|Hola|Estimad[oa]|Apreciad[oa]|Sehr geehrte[sr]?|Sehr geehrtes|Guten Tag|Hallo|Bonjour|Salut|Gentile|Gentili|Spettabile)\b|(?:您好|尊敬的|敬爱的))[^\n]{0,160}?[,，]/i;

/**
 * 正文第一行问候里点名的那个人；问候是「公司/团队/先生女士」时返回空。
 *
 * 待确认页用它标出「点名发公共信箱」（0106）：改称呼的闸门只管新写的信，
 * 已经躺在待确认里的老草稿（以及邮箱后来从个人信箱换成公共信箱的）需要人看一眼 ——
 * 有这个标记，一眼就能看出这封信会以某个人的名义发给公司前台。
 */
export function greetedPerson(body: string): string {
  const first = String(body ?? "").replace(/^\s+/, "").split("\n")[0]?.trim() || "";
  if (!GREETING_LINE_RE.test(first)) return "";
  if (/(?:\bteam\b|团队|équipe|equipo)/i.test(first)) return "";
  const m =
    /^(?:Dear|Hi|Hello|Greetings|Hola|Estimad[oa]|Apreciad[oa]|Sehr geehrte[rs]?|Sehr geehrtes|Guten Tag|Hallo|Bonjour|Salut|Gentile|Gentili|Spettabile)\s+(.{1,60}?)\s*[,，]$/i.exec(first);
  const who = m ? m[1]!.trim() : "";
  // 「致 先生/女士/全体」不是某个人的名字
  return /^(?:sir|sirs|madam|sir\/madam|all|team)$/i.test(who) ? "" : who;
}

/**
 * 去掉正文开头那一行问候，返回剩下的内容。
 *
 * 为什么必须共用一份：词数口径（`proseWords`）和「开头撞车」检测（`openingOf`）都要先剥掉问候行，
 * 否则西班牙语信的 `Estimado equipo de ACME,` 会被当成正文第一句 —— 词数虚高 4 个词、
 * 开头相似度恒为 1（所有信的开头都是这句问候），检测直接失效。
 * 以前两处各写了一个只认 Hi/Dear 和「您好/尊敬的」的正则，语言扩到 6 种后就不够用了。
 */
export function stripGreetingLine(text: string): string {
  return String(text ?? "")
    .replace(/^\s+/, "")
    .replace(GREETING_LINE_RE, "")
    .replace(/^[ \t]*\n/, "")
    .trimStart();
}
