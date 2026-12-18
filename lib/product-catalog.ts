import { z } from "zod";
import { currentMessage } from "./commercial-policy";
import { productLines } from "./product-lines";

export const ProductFactSchema = z.object({
  sku: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  productLine: z.string().trim().min(1).max(160),
  aliases: z.array(z.string().trim().min(1).max(100)).max(24).default([]),
  material: z.string().trim().max(300).default(""),
  wholesaleMoq: z.number().int().positive().max(10000000).nullable().default(null),
  customMoq: z.number().int().positive().max(10000000).nullable().default(null),
  leadTimeDays: z.number().int().positive().max(1000).nullable().default(null),
  price: z.object({ amount: z.number().positive(), currency: z.enum(["USD", "EUR", "GBP", "CNY"]), validUntil: z.iso.date() }).nullable().default(null),
  certifications: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  sourceDocument: z.string().trim().min(1).max(300),
  sourcePage: z.number().int().positive().max(100000),
  sourceQuote: z.string().trim().min(1).max(2000),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  productUrl: z.union([z.literal(""), z.url().refine(s => /^https?:\/\//i.test(s), "产品链接须为网页地址")]).default(""),
  linkStatus: z.enum(["mapped_unverified", "unresolved", "verified"]).default("unresolved"),
  status: z.enum(["verified", "needs_review"]).default("needs_review"),
}).strict();
export type ProductFact = z.infer<typeof ProductFactSchema>;
export const ProductCatalogSchema = z.array(ProductFactSchema).max(500).superRefine((rows, ctx) => {
  const seen = new Set<string>();
  rows.forEach((p, index) => {
    const key = p.sku.toLowerCase();
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: [index, "sku"], message: "SKU 不能重复" });
    seen.add(key);
  });
});

const normalize = (s: string) => s.toLowerCase().replace(/feeders?/g, "feeder").replace(/bowls?/g, "bowl").replace(/mats?/g, "mat").replace(/[^a-z0-9\u3400-\u9fff]+/g, " ").trim();
const tokens = (s: string) => normalize(s).split(/\s+/).filter(w => w.length > 2 && !["pet", "products", "product", "supplies", "and", "for", "the"].includes(w));

/** 产品范围由任务决定；没有明确匹配就不借用其他产品线的条件。 */
export function inProductScope(p: ProductFact, scope: string) {
  const names = [p.productLine, ...p.aliases].map(normalize);
  return productLines(scope).some(line => {
    const key = normalize(line);
    if (names.includes(key)) return true;
    const wanted = tokens(line);
    return wanted.length >= 2 && names.some(name => wanted.every(word => tokens(name).includes(word)));
  });
}

export function catalogForProduct(catalog: ProductFact[] | null | undefined, scope: string) {
  return (catalog ?? []).filter(p => p.status === "verified" && inProductScope(p, scope));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function mentionsSku(text: string, sku: string) {
  return [sku, sku.split("-").at(-1)!].filter(s => s.length >= 4)
    .some(s => new RegExp(`(?<![a-z0-9])${escape(s)}(?![a-z0-9])`, "i").test(text));
}

function moqs(text: string): number[] {
  // 语义只认「起订量」，不把所有数字都当承诺（pack contains 30 pieces / ship 4 cartons 不算）。
  const patterns = [
    /\b(?:MOQ|minimum order(?: quantity)?)\s*(?:(?:is|of|:|=|starts? at)\s*)?(\d+)\b/i,
    /\bstart(?:s|ing)?\s+(?:at|from)\s+(\d+)\s*(?:units?|pieces?|pcs)\b/i,
    // 「from 30 pcs」：英文常见起订写法（r47 补）
    /\b(?:from|starting at|starting from)\s+(\d+)\s*(?:units?|pieces?|pcs)\b/i,
    /\b(\d+)\s*[- ]?(?:units?|pieces?|pcs)\s*(?:MOQ|minimum)\b/i,
    // 德语：wir starten bei 4 Einheiten pro SKU / ab 4 Stück / Mindestbestellung 4 Stück
    /\bstarten\s+(?:bei|ab|mit)\s+(\d+)\s*(?:einheiten?|st(?:ü|ue)ck|stk)\b/i,
    /\bab\s+(\d+)\s*(?:einheiten?|st(?:ü|ue)ck|stk)\b/i,
    /\bmindestbestell(?:menge|ung)\s*(?:von|ab|:)?\s*(\d+)\s*(?:einheiten?|st(?:ü|ue)ck|stk)?\b/i,
    /(\d+)\s*(?:件|个|只)\s*起订/i,
    /起订量\s*(?:为|是|[:：])?\s*(\d+)/i,
  ];
  const out: number[] = [];
  for (const re of patterns) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}
const CERT = /\b(?:CE|FDA|SGS|RoHS|REACH|BSCI|SEDEX|ISO\s?\d{3,5})\b/gi;
const MATERIAL = /\b(?:304|316|stainless steel|silicone|ABS|TPR|nylon|natural rubber|cotton)\b|不锈钢|硅胶|尼龙/gi;
const PRICE = /(?:\$|USD|EUR|GBP|CNY|£|€)\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*(USD|EUR|GBP|CNY)\b/gi;
function measurements(text: string) {
  return [...text.matchAll(/((?:\d+(?:\.\d+)?\s*[x×]\s*){0,2}\d+(?:\.\d+)?)\s*(cm|mm|kg|g|ml|l|mp)\b/gi)].flatMap(m => {
    const unit = m[2].toLowerCase();
    const [base, scale] = ({ cm: ["mm", 10], mm: ["mm", 1], kg: ["g", 1000], g: ["g", 1], l: ["ml", 1000], ml: ["ml", 1], mp: ["mp", 1] } as Record<string, [string, number]>)[unit];
    return m[1].split(/[x×]/).map(v => `${Math.round(Number(v.trim()) * scale * 1000) / 1000}:${base}`);
  });
}

/** 可明确核对的采购条件检查；不把关键词共现冒充全部语义校验。 */
export function productClaimIssues(text: string, catalog: ProductFact[] | null | undefined, scope?: string, now = new Date()): string[] {
  if (!catalog?.length) return [];
  const issues = new Set<string>();
  const all = catalog;
  const allowed = scope ? catalogForProduct(catalog, scope) : all.filter(p => p.status === "verified");
  const clauses = currentMessage(text).split(/\n|;|；|(?<=[.!?。！？])\s+/).map(s => s.trim()).filter(Boolean);
  for (const line of clauses) {
    // 否定承诺不被当成有效报价；但后半句重新承诺仍须核对。
    const parts = line.split(/\bbut\b|但是/iu);
    for (const part of parts) {
      if (/\b(?:cannot|can't|do not|don't|will not|won't)\s+(?:confirm|offer|promise|guarantee)\b|不能承诺|无法确认/i.test(part)) continue;
      const matched = all.filter(p => mentionsSku(part, p.sku));
      const quantities = moqs(part);
      const prices = [...part.matchAll(PRICE)];
      const leadTime = /\b(?:lead time|delivery time)\s*(?:is|of|:)?\s*(\d+)\s*days?|交期\s*(?:为|是|[:：])?\s*(\d+)\s*天/i.exec(part);
      if ((quantities.length || prices.length || leadTime) && !matched.length) {
        issues.add("具体 MOQ、价格或交期须写明对应 SKU，不能泛化为整条产品线");
        continue;
      }
      for (const p of matched) {
        if (!allowed.some(a => a.sku === p.sku)) { issues.add(`${p.sku} 尚未核实或不在本次任务产品范围`); continue; }
        const custom = /\bcustom(?:ization|i[sz]ed)?\b|\blogo\b|\bOEM\b|private[- ]label|定制|贴牌/i.test(part);
        const expectedMoq = custom ? p.customMoq : p.wholesaleMoq;
        if (quantities.some(n => expectedMoq == null || n !== expectedMoq)) issues.add(`${p.sku} 的${custom ? "定制" : "批发"} MOQ 与产品资料不一致或尚未核实`);
        if (leadTime && (p.leadTimeDays == null || Number(leadTime[1] || leadTime[2]) !== p.leadTimeDays)) issues.add(`${p.sku} 的交期尚未核实或与资料不一致`);
        for (const material of part.match(MATERIAL) ?? []) {
          const translated = ({ "不锈钢": "stainless steel", "硅胶": "silicone", "尼龙": "nylon" } as Record<string, string>)[material] ?? material;
          if (!p.material.toLowerCase().includes(translated.toLowerCase())) issues.add(`${p.sku} 的材质 ${material} 不在该 SKU 已核实资料中`);
        }
        const approved = `${p.name} ${p.material} ${p.sourceQuote}`.toLowerCase().replace(/[-–]/g, " ");
        const knownMeasurements = new Set(measurements(approved));
        if (measurements(part).some(m => !knownMeasurements.has(m))) issues.add(`${p.sku} 的尺寸、容量、重量或像素与已核实资料不一致`);
        for (const feature of part.match(/\b(?:dual[- ](?:lens|camera)|wi[- ]?fi|camera|motion[- ]sensor)\b/gi) ?? []) {
          const key = feature.toLowerCase().replace(/[-–]/g, " ");
          if (!approved.includes(key)) issues.add(`${p.sku} 的功能 ${feature} 没有型号级证据`);
        }
        for (const cert of part.match(CERT) ?? []) if (!p.certifications.some(c => c.toLowerCase() === cert.toLowerCase())) issues.add(`${p.sku} 的认证 ${cert} 没有型号级证据`);
        for (const price of prices) {
          const amount = Number(price[1] || price[2]);
          const currency = price[3] || (/€|EUR/i.test(price[0]) ? "EUR" : /£|GBP/i.test(price[0]) ? "GBP" : /CNY/i.test(price[0]) ? "CNY" : "USD");
          if (!p.price || p.price.amount !== amount || p.price.currency !== currency || p.price.validUntil < now.toISOString().slice(0, 10)) issues.add(`${p.sku} 的报价未核实、已过期或与资料不一致`);
        }
      }
      if (!matched.length && /\b(?:all|our|these)\s+(?:products?|models?)\b|所有产品|全系列/i.test(part) && CERT.test(part)) issues.add("产品认证必须绑定已核实 SKU，不能以公司或供应商证书覆盖全系列");
      CERT.lastIndex = 0;
    }
  }
  return [...issues];
}
