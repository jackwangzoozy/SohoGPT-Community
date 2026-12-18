/**
 * 事实语料：写信的模型和打分的机器必须看**同一份**「可以当事实引用」的字段。
 *
 * 以前两边各挑一半：`lib/send-gate.ts` 只喂 advantage / description / 线索备注，
 * 连档案里填了 `certifications` 都不认。后果是机器判「编造」判得很硬、依据却很窄：
 * 品牌在档案里写了 "100% inspection before shipment"、信里照写，评分直接一票否决归零；
 * 写了 ISO 9001 更直接判「编造认证」。而模型那边又根本看不到 certifications，认证字段等于白填。
 *
 * 所以这里只做一件事：给出一条**白名单**，把「能当事实引用」的字段拼成一份语料，
 * 写信 prompt 与评分都从它取。故意不收录的字段写在下面，都是有原因的：
 *
 * - `contentExclusions`（禁写表述）：它描述的是「不许说的话」。收进语料等于给禁令开后门 ——
 *   禁写词一旦进了语料，编造检测就会认为「资料里确实有」，反过来放行。它由 `lib/content-rules.ts` 单独硬拦。
 * - `tone`（写信口吻）：软偏好，不是事实；模型不能因为 tone 里提了某个词就当成认证或数据。
 * - `markets` / `buyerPersonas` / `applications`：目标与设想，不是已经做到的事。
 * - `signature` / `sender*` / 签名图：个人与落款信息，不当事实引用。
 */

import { catalogForProduct, type ProductFact } from "./product-catalog";

export type FactCompany = {
  productCatalog?: ProductFact[];
  name?: string | null;
  industry?: string | null;
  product?: string | null;
  mainCategories?: string | null;
  certifications?: string | null;
  advantage?: string | null;
  description?: string | null;
  differentiators?: string | null;
  brandPositioning?: string | null;
  deliveryCapabilities?: string | null;
  profileSource?: string | null;
  profileEvidence?: string | null;
  website?: string | null;
};

export type FactLead = {
  companyName?: string | null;
  country?: string | null;
  notes?: string | null;
  website?: string | null;
};

/** 可以当事实引用的品牌字段（顺序即拼接顺序，便于日志比对）。 */
export const COMPANY_FACT_FIELDS = [
  "name",
  "industry",
  "product",
  "mainCategories",
  "certifications",
  "advantage",
  "description",
  "differentiators",
  "brandPositioning",
  "deliveryCapabilities",
  "profileSource",
  "profileEvidence",
] as const;

const clean = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** 品牌侧事实，按白名单取，空值丢掉。 */
export function companyFacts(company?: FactCompany | null): string[] {
  if (!company) return [];
  return [...COMPANY_FACT_FIELDS.map((field) => clean(company[field])).filter(Boolean),
    ...catalogForProduct(company.productCatalog, company.product || "").map(p => JSON.stringify(p))];
}

/** 客户侧事实：公司名、国家、备注、官网。 */
export function leadFacts(lead?: FactLead | null): string[] {
  if (!lead) return [];
  return [clean(lead.companyName), clean(lead.country), clean(lead.notes), clean(lead.website)].filter(Boolean);
}

/**
 * 评分/校验用的事实语料（数组，便于调用方再拼自己的东西）。
 * `extra` 用来接背调证据摘录这类一次性的原文。
 */
export function factCorpus(company?: FactCompany | null, lead?: FactLead | null, extra: string[] = []): string[] {
  return [...companyFacts(company), ...leadFacts(lead), ...extra.map(clean).filter(Boolean)];
}

/** 需要一段字符串时用这个（小写，便于 includes 比对）。 */
export function factBlob(company?: FactCompany | null, lead?: FactLead | null, extra: string[] = []): string {
  return factCorpus(company, lead, extra).join("\n").toLowerCase();
}
