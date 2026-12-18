/**
 * 公司档案就绪度。
 *
 * 这是「同一个数字只在一个地方算」的那类统计：页面上的百分比、提示语、缺项清单一律从这里出，
 * 别在组件里再写一遍 if 判断。改口径 = 改本文件 + 更新 AGENTS.md 的口径表。
 *
 * 口径（对齐 sohogpt 的 profileReadiness，10 项等权，每项 10 分）：
 * 官网 / 行业 / 公司介绍 / 产品线 / 应用场景 / 客户画像 / 可核实优势 / 差异化卖点 / 目标市场 / 来源证据。
 * 「已填」= 去空格后非空；列表型字段看解析后有没有条目；
 * 来源证据两项算一项：逐字段证据有内容，或填写了「信息来源 / 优势证据」都算。
 */

import { parseProfileList } from "./company-profile";

export type CompanyLike = {
  name?: string | null;
  product?: string | null;
  description?: string | null;
  advantage?: string | null;
  website?: string | null;
  industry?: string | null;
  markets?: unknown;
  buyerPersonas?: unknown;
  applications?: unknown;
  differentiators?: string | null;
  profileSource?: string | null;
  profileEvidence?: unknown;
};

/** 每项 10 分，加起来必须是 100；顺序就是「建议补充」里的排列顺序 */
export const COMPANY_COMPLETENESS_FIELDS = [
  { key: "website", label: "官网", weight: 10 },
  { key: "industry", label: "行业", weight: 10 },
  { key: "description", label: "公司介绍", weight: 10 },
  { key: "product", label: "产品线", weight: 10 },
  { key: "applications", label: "应用场景", weight: 10 },
  { key: "buyerPersonas", label: "客户画像", weight: 10 },
  { key: "advantage", label: "可核实优势", weight: 10 },
  { key: "differentiators", label: "差异化卖点", weight: 10 },
  { key: "markets", label: "目标市场", weight: 10 },
  { key: "profileEvidence", label: "来源证据", weight: 10 },
] as const;

type FieldKey = (typeof COMPANY_COMPLETENESS_FIELDS)[number]["key"];

const LIST_KEYS = new Set<FieldKey>(["markets", "buyerPersonas", "applications", "profileEvidence"]);

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function filled(company: CompanyLike, key: FieldKey) {
  if (LIST_KEYS.has(key)) return parseProfileList(company[key]).length > 0;
  return Boolean(text(company[key]));
}

export type Completeness = {
  percent: number;
  /** 还没填的项，按上面的排列顺序 */
  missing: string[];
  /** 显示在进度条右边的一句结论 */
  note: string;
};

export function companyCompleteness(company: CompanyLike | null | undefined): Completeness {
  if (!company) {
    return { percent: 0, missing: COMPANY_COMPLETENESS_FIELDS.map((field) => field.label), note: "还没有填写公司资料" };
  }

  let score = 0;
  const missing: string[] = [];
  for (const field of COMPANY_COMPLETENESS_FIELDS) {
    // 来源证据是「逐字段证据」或「信息来源」任一有内容就算齐
    const ok =
      field.key === "profileEvidence"
        ? parseProfileList(company.profileEvidence).length > 0 || Boolean(text(company.profileSource))
        : filled(company, field.key);
    if (ok) score += field.weight;
    else missing.push(field.label);
  }

  const percent = Math.max(0, Math.min(100, Math.round(score)));
  const note = missing.length ? `建议补充：${missing.join("、")}` : "核心销售语境与证据已经齐全";

  return { percent, missing, note };
}
