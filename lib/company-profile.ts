/**
 * 公司档案里「列表型字段」怎么存、怎么读。
 *
 * 这四个字段在库里统一存 JSON 字符串（跟 smtp_accounts.company_ids 一样的做法），
 * 但进来的值可能是三种写法：页面上「每行一个」的文本、顿号/逗号分开的一行、
 * 或者 AI 直接传的数组。解析规则只写这一份，页面、接口、工具都调这里。
 */

/** 存成 JSON 数组的字段。加字段时同步 schema.ts 与 app/settings 的表单 */
export const COMPANY_LIST_FIELDS = ["markets", "buyerPersonas", "applications", "profileEvidence"] as const;
export type CompanyListField = (typeof COMPANY_LIST_FIELDS)[number];

/** 手工编辑与对话建档使用相同的字段容量，避免 AI 写入后表单无法再次保存。 */
export const COMPANY_PROFILE_LIMITS = {
  signature: 2000, whatsapp: 60, mainCategories: 200, senderName: 60, senderTitle: 60,
  industry: 100, certifications: 500, profileSource: 500, differentiators: 2000,
  brandPositioning: 500, deliveryCapabilities: 500, contentExclusions: 2000,
} as const;

/**
 * 解析成数组：去空白、去空项、按出现顺序保留。
 * 分隔符认换行、逗号（半角/全角）、顿号、分号 —— 用户从文档里粘过来基本就是这几种。
 */
export function parseProfileList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item.trim() : String(item ?? "").trim())).filter(Boolean);
  }
  if (typeof value !== "string" || !value.trim()) return [];

  const text = value.trim();
  // 库里存的就是 JSON 字符串，先按 JSON 试一次；不是 JSON 就当普通文本切
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parseProfileList(parsed);
    } catch {
      // 落到了这里说明是「[开头但其实是正文」，按普通文本处理，不报错
    }
  }
  return text
    .split(/[\n\r,，、;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 写库前统一编码成 JSON 字符串 */
export function encodeProfileList(value: unknown): string {
  return JSON.stringify(parseProfileList(value));
}

/**
 * 把一行 company 记录里的列表字段还原成数组，其余字段原样带出。
 * GET 接口和工具返回都用它，免得每个出口各写一遍 JSON.parse。
 */
export function withProfileArrays<T extends Record<string, unknown>>(
  row: T,
): Omit<T, CompanyListField> & Record<CompanyListField, string[]> {
  const out = { ...row } as Omit<T, CompanyListField> & Record<CompanyListField, string[]>;
  for (const key of COMPANY_LIST_FIELDS) out[key] = parseProfileList((row as Record<string, unknown>)[key]);
  return out;
}
