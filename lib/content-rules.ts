/**
 * 品牌内容禁区（`companies.content_exclusions`）的机器校验。
 *
 * 这个字段以前的地位很尴尬：写进了 prompt，让模型「别这么说」，但评分一个字都不查 ——
 * 档案里明写「不许声称行业第一」，信里照写，照样 100 分、照样自动排队。
 * 品牌专属禁写清单本来是需要机器拦的东西，靠提示词自觉等于没有。
 *
 * 三条边界，避免把这个功能用歪：
 * - **只放「这个品牌确实不能说」的话**。真实认证（ISO 9001 / OEKO-TEX / GOTS）能不能写，
 *   取决于 `certifications` 有没有填：填了是合法宣称，没填而写了由 veto 判编造。
 *   把它们塞进禁区，会让正常品牌连自己的认证都不能提。
 * - **填的是要拦的表述本身**（`patented`），不是描述句（「不许声称有专利」）——
 *   后者永远匹配不到正文。
 * - **与行业无关**：本模块不认识任何行业词，只按档案里的字符串办事。
 *
 * 设计取舍：
 * - **硬拦，不扣分**。命中进 `hard_fail`（不能自动确认），不是 `veto`：veto 的语义是「编造」，这里是「违反品牌禁令」，两者在报告里要能分开看。
 * - **档案驱动**，不是代码里写死品牌：换品牌只改档案，不动代码。
 * - 一行一条，支持 `正则: ` 前缀写结构化规则（如 `正则: \b\d+\s*years?\b`）。
 * - 拉丁文按词边界匹配（`capacity` 不该命中 `capability`）；中文按子串匹配。
 * - 无效正则会退回成按字面匹配 —— 宁可多拦一点，也不要因为写错一个正则就悄悄失效。
 */

export type ExclusionRule = {
  /** 档案里的原文，命中时直接展示给用户 */
  source: string;
  kind: "literal" | "regex";
  test: (text: string) => boolean;
};

const REGEX_PREFIX = /^\s*(?:正则|regex|re)\s*[:：]\s*/i;
const BULLET = /^\s*(?:[-*•·]|\d+[.、)])\s*/;
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 拉丁/数字两侧要求不是同类字符；中文与空格天然满足，所以一套边界规则通吃。 */
const boundary = (text: string) => `(?<![\\w])${escapeRe(text)}(?![\\w])`;

/** 只保留有意义的条目：太短的词（"a"、"的"）会造成大面积误伤。 */
const usable = (text: string) => text.replace(/[。；;，,]+$/, "").trim().length >= 2;

function literalRule(source: string): ExclusionRule {
  const re = new RegExp(boundary(source), "i");
  return { source, kind: "literal", test: (text) => re.test(text) };
}

function regexRule(source: string, pattern: string): ExclusionRule {
  try {
    const re = new RegExp(pattern, "i");
    return { source, kind: "regex", test: (text) => re.test(text) };
  } catch {
    // 正则写错时退回字面匹配：失效的规则比没有规则更危险
    return literalRule(source);
  }
}

/**
 * 把档案里的自由文本拆成规则。
 * 分隔：换行、中英文分号、中文顿号；列表符号与序号前缀会去掉。
 * 不按中文逗号拆 —— 逗号多半是句子中间的停顿，拆开会把整句拆成会误伤的碎片。
 */
export function parseExclusions(raw?: string | null): ExclusionRule[] {
  const text = typeof raw === "string" ? raw : "";
  if (!text.trim()) return [];
  const rules: ExclusionRule[] = [];
  const seen = new Set<string>();
  for (const piece of text.split(/[\n;；、]+/)) {
    const line = piece.replace(BULLET, "").trim();
    if (!line || !usable(line)) continue;
    const hasRegex = REGEX_PREFIX.test(line);
    const body = hasRegex ? line.replace(REGEX_PREFIX, "").trim() : line;
    if (!body || !usable(body)) continue;
    const key = `${hasRegex ? "re" : "lit"}:${body.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(hasRegex ? regexRule(body, body) : literalRule(body));
  }
  return rules;
}

/** 命中哪些禁区（返回值是档案原文，供报告直接展示）。 */
export function exclusionHits(text: string, raw?: string | null): string[] {
  const value = typeof text === "string" ? text : "";
  if (!value.trim()) return [];
  return parseExclusions(raw)
    .filter((rule) => rule.test(value))
    .map((rule) => rule.source);
}
