import { commercialPolicyIssues, type CommercialPolicy } from "./commercial-policy";
import { catalogForProduct, productClaimIssues, type ProductFact } from "./product-catalog";
import type { ResearchDraft } from "./research";
import { isDemoFeedBrand, demofeedV7Candidates, demofeedV7Evidence, type DemoFeedV7Card, type DemoFeedV7Corroboration, type DemoFeedBuyerResearch, demofeedBuyerResearch } from "./demofeed-v7";

export const STRATEGY_VERSION = "outreach-strategy-v1";
export type OutreachStrategy = {
  version: string;
  buyerContext: "retail" | "distribution" | "brand" | "unknown";
  productSkus: string[];
  usedProductSkus?: string[];
  evidenceCard?: DemoFeedV7Card;
  buyerResearch?: DemoFeedBuyerResearch;
  corroboration?: DemoFeedV7Corroboration;
  draftBinding?: string;
  catalogReviewSkus?: string[];
  advantage: string;
  ctaId: "shortlist" | "specs" | "pricing";
  cta: string;
  customerEvidence: { excerpt: string; sourceUrl: string } | null;
  opportunity: string;
  reason: string;
};

const words = (s: string) => s.toLowerCase().replace(/feeders?/g, "feeder").replace(/bowls?/g, "bowl").replace(/mats?/g, "mat").match(/[a-z]{3,}|[\u3400-\u9fff]{2,}/g) ?? [];
const stop = new Set(["the", "and", "for", "our", "your", "with", "from", "pet", "product", "products", "supply", "supplier", "can", "are"]);
function overlap(text: string, corpus: string) {
  const hay = new Set(words(corpus));
  return [...new Set(words(text))].filter(w => !stop.has(w) && (hay.has(w) || /[\u3400-\u9fff]/.test(w) && corpus.includes(w))).length;
}

/** 编号标题和正文作为同一项；只解析档案内容，不内置某品牌的销售优势。 */
export function salesAdvantages(raw: string): string[] {
  const chunks = raw.split(/[;；\n]+/).map(s => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    let text = chunks[i];
    if (/^\d+[.)、]\s*/.test(text) && !/[.!。]$/.test(text) && chunks[i + 1] && !/^\d+[.)、]/.test(chunks[i + 1])) text += ": " + chunks[++i];
    text = text.replace(/^\d+[.)、]\s*/, "");
    if (text.length >= 8) out.push(text);
  }
  return [...new Set(out)];
}

export function chooseOutreachStrategy(input: {
  product: string;
  advantage: string;
  differentiators?: string;
  commercialPolicy?: Partial<CommercialPolicy>;
  catalog?: ProductFact[];
  research: ResearchDraft;
  companyIdentity?: { name?: string; website?: string };
  buyerWebsite?: string;
}): { strategy: OutreachStrategy; products: ProductFact[] } {
  const research = input.research;
  const evidence = research.evidence.filter(e => e.channel !== "客户备注" && e.sourceUrl && e.excerpt.trim().length >= 20);
  const corpus = [research.business, ...evidence.map(e => e.excerpt)].join("\n");
  // 这里只做写信策略参考，不写回客户正式评分，也不把买家身份推断当事实引用。
  const buyerContext: OutreachStrategy["buyerContext"] = /\b(?:importer|distributor|wholesaler)\b|\bwe (?:import|distribute|wholesale)\b|进口商|分销商|批发商/i.test(corpus) ? "distribution"
    : /\b(?:our own brand|private.label brand|brand owner)\b|自有品牌|品牌商/i.test(corpus) ? "brand"
      : /\b(?:retailer|online store|online shop|ecommerce|e-commerce)\b|零售商|独立站|电商/i.test(corpus) ? "retail" : "unknown";
  const candidates = catalogForProduct(input.catalog, input.product);
  const demofeed = Boolean(input.companyIdentity && isDemoFeedBrand(input.companyIdentity));
  const buyerResearch = demofeed ? demofeedBuyerResearch(input.product, input.buyerWebsite || "", research.evidence) : undefined;
  const verified = demofeed ? demofeedV7Evidence(input.product, input.buyerWebsite || "", research.evidence) : null;
  const products = demofeed ? verified ? [verified.product] : [] : candidates.map((p, order) => ({ p, order, relevance: overlap(`${p.name} ${p.productLine}`, corpus) * 3 + overlap(p.material, corpus) * 2 + (p.material ? 1 : 0) }))
    .sort((a, b) => b.relevance - a.relevance || a.order - b.order).slice(0, 3).map(x => x.p);
  const possibleAdvantages = salesAdvantages([input.advantage, input.differentiators].filter(Boolean).join("\n"))
    .filter(a => !commercialPolicyIssues(a, input.commercialPolicy).length && !productClaimIssues(a, input.catalog, input.product).length);
  const ranked = possibleAdvantages.map((text, order) => {
    let relevance = overlap(text, corpus + "\n" + input.product);
    if (buyerContext === "retail" && /low.{0,5}MOQ|small[- ](?:batch|wholesale|order)|small orders|小批量|低起订/i.test(text)) relevance += 10;
    if (buyerContext === "brand" && /private.label|OEM|customi[sz]|贴牌|定制/i.test(text)) relevance += 10;
    if (buyerContext === "distribution" && /replenish|logistic|packing|wholesale|supply coordination|补货|批发|物流/i.test(text)) relevance += 8;
    return { text, order, relevance };
  }).sort((a, b) => b.relevance - a.relevance || a.order - b.order);
  const advantage = ranked[0]?.relevance ? ranked[0].text : "";
  const chosenEvidence = evidence.map((e, order) => ({ e, order, relevance: overlap(e.excerpt, products.map(p => `${p.productLine} ${p.name} ${p.material}`).join(" ") || input.product) }))
    .sort((a, b) => b.relevance - a.relevance || a.order - b.order)[0];
  const customerEvidence = demofeed ? verified?.evidence ?? null : chosenEvidence?.relevance ? { excerpt: chosenEvidence.e.excerpt, sourceUrl: chosenEvidence.e.sourceUrl } : null;
  const ctaId = demofeed ? "specs" : buyerContext === "distribution" ? "pricing" : buyerContext === "brand" ? "specs" : "shortlist";
  const cta = demofeed ? "只问对方是否愿意看这一个型号的简短规格对照；不要报价、约会、许诺样品或再次加问" : {
    shortlist: "只问对方是否需要几款相关产品的简短选品清单，不要求开会，不承诺寄样",
    specs: "只问是否需要相关产品的规格或可核实定制选项，不承诺尚未确认的定制条件",
    pricing: "只问是否需要相关型号的批发报价与 MOQ 信息，没有有效报价就不在首封写价格",
  }[ctaId];
  const opportunity = customerEvidence ? "依据已知经营品类，提出可能适合对方的同类或同品类补充选项；未发现某款不等于客户缺货或正在采购。" : "按任务产品提供相关选项；经营证据不足，不声称产品缺口、库存风险或采购计划。";
  const reason = `${customerEvidence ? "使用产品相关的客户原文" : "客户产品证据不足，仅按任务范围推荐"}；${products.length ? `候选型号 ${products.map(p => p.sku).join("、")}` : "没有可引用的型号资料，不写具体采购条件"}；${advantage ? "卖点按经营信息与买家场景匹配" : "没有明显相关的已核实优势，不硬凑卖点"}；请求方式 ${ctaId}`;
  const catalogReviewSkus = demofeed ? demofeedV7Candidates(input.product).filter(p => p.kind === "rfq").slice(0, 8).map(p => p.sku) : undefined;
  const v7Reason = demofeed ? (verified ? `；V7.0 第 ${verified.card.catalogPage} 页，买家官网商品证据已关联` : "；缺少最新客户商品与可确认 V7.0 型号的对应证据，仅留草稿；RFQ 不当作可直接供应") : "";
  return { products, strategy: { version: demofeed ? "outreach-strategy-v2-v7" : STRATEGY_VERSION, buyerContext, productSkus: products.map(p => p.sku), advantage, ctaId, cta, customerEvidence, opportunity, reason: reason + v7Reason, ...(verified ? { evidenceCard: verified.card } : {}), ...(catalogReviewSkus ? { catalogReviewSkus } : {}), ...(buyerResearch ? { buyerResearch } : {}) } };
}
