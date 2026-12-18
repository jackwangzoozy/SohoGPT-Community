/**
 * 把 SohoGPT2.0 测试线索送进现有评分和去重。
 * 卖家产品按酒店纺织品：床品、被芯、枕头、毛巾、浴袍、床垫保护垫。
 * 同一官网域名（忽略 www）只保留先出现的一条，后出现的记为重复。
 */
import { hostOf } from "@/lib/actors/leads";
import { scoreLead, type LeadScore } from "@/lib/lead-score";

export const DOUHE_PRODUCT = "bed linens, duvet inserts, pillows, towels, bathrobes, mattress protectors, hotel";
export const DOUHE_BUYERS = ["importer/distributor", "wholesaler", "brand", "e-commerce seller"];
export const DOUHE_MARKETS = ["Saudi Arabia", "UAE", "Germany", "UK", "USA", "沙特", "阿联酋", "德国", "英国", "美国"];

export type DouheLead = {
  id: string;
  company: string;
  website: string;
  country: string;
  buyerType: string;
  businessSummary: string;
  contactName: string;
  email: string;
  phone: string;
  sourceEvidence: string;
  expectedQualified: boolean;
};

export function douheHost(website: string) {
  return hostOf(website);
}

export function scoreDouheLead(lead: DouheLead, opts: { duplicate?: boolean } = {}): LeadScore {
  return scoreLead({
    companyName: lead.company,
    business: lead.businessSummary,
    notes: lead.sourceEvidence,
    tags: lead.buyerType,
    product: DOUHE_PRODUCT,
    buyerTypes: DOUHE_BUYERS,
    email: lead.email,
    evidenceExcerpts: lead.sourceEvidence ? 1 : 0,
    duplicate: opts.duplicate,
  });
}

/** 按文件顺序去重后评分。重复线索不合格，即使单看资料能过线。 */
export function qualifyDouheBatch(leads: DouheLead[]) {
  const seen = new Set<string>();
  return leads.map((lead) => {
    const host = douheHost(lead.website);
    const duplicate = Boolean(host) && seen.has(host);
    if (host) seen.add(host);
    const score = scoreDouheLead(lead, { duplicate });
    const marketOk = DOUHE_MARKETS.some((m) => m.toLowerCase() === lead.country.trim().toLowerCase());
    const buyerKnown = DOUHE_BUYERS.some((b) => b.toLowerCase() === lead.buyerType.trim().toLowerCase());
    return { lead, host, duplicate, score, marketOk, buyerKnown };
  });
}
