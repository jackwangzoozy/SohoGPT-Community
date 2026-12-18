import { z } from "zod";

const term = z.enum(["unspecified", "forbid"]).default("unspecified");
export const CommercialPolicySchema = z.object({
  freeSamples: term,
  freeShipping: term,
  sampleCredit: term,
  discounts: term,
  exclusivity: term,
  sellerRole: z.enum(["unspecified", "platform", "trading_company", "manufacturer"]).default("unspecified"),
}).strict();
export type CommercialPolicy = z.infer<typeof CommercialPolicySchema>;
export const emptyCommercialPolicy = (): CommercialPolicy => CommercialPolicySchema.parse({});

/** 资料导入只补未设置项；不得清空现有禁令或悄悄改变企业身份。 */
export function mergeCommercialPolicy(current: Partial<CommercialPolicy>, incoming: Partial<CommercialPolicy>): CommercialPolicy {
  const result = CommercialPolicySchema.parse(current);
  const next = CommercialPolicySchema.parse(incoming);
  if (result.sellerRole !== "unspecified" && next.sellerRole !== "unspecified" && result.sellerRole !== next.sellerRole) throw new Error("资料中的企业身份与现有档案不同，请先核对企业身份");
  for (const key of ["freeSamples", "freeShipping", "sampleCredit", "discounts", "exclusivity", "sellerRole"] as const) {
    if (result[key] === "unspecified") Object.assign(result, { [key]: next[key] });
  }
  return result;
}

/** 只检查本封新写的内容，引用的客户要求和历史邮件不是我方的新承诺。 */
export function currentMessage(text: string) {
  return text.split(/\r?\n/).reduce<string[]>((out, line) => {
    if (out.at(-1) === "\0") return out;
    if (/^\s*(?:On .+ wrote:|[- ]*Original Message[- ]*|From:\s)/i.test(line)) return [...out, "\0"];
    if (!/^\s*>/.test(line)) out.push(line);
    return out;
  }, []).filter(line => line !== "\0").join("\n");
}

const FREE_SAMPLE = /\b(?:free|complimentary|no[- ]cost)\s+(?:trial\s+)?(?:samples?|products?)\b|\bsamples?\b[^.!?;\n]{0,45}\b(?:for free|at no cost|free of charge|are free|is free)\b|\b(?:no charge for|won['’]?t charge (?:you )?for|do not charge for)\s+(?:the )?samples?\b|免费(?:提供|寄送|寄|的)?样品|免费寄样|样品免费|免费试用|\bmuestras?\s+gratuit[ao]s?\b|(?<!\p{L})[ée]chantillons?\s+gratuits?\b|\bkostenlose[nrms]?\s+(?:muster|proben)\b|\bcampioni?\s+gratuiti?\b/iu;
const NEGATIVE = /\b(?:we\s+)?(?:do not|don['’]t|cannot|can['’]t|will not|won['’]t|never)\s+(?:offer|provide|send|supply|include|promise)\b|\bno\s+(?:free|complimentary)\s+samples?\b|\b(?:free|complimentary)\s+samples?\s+(?:are|is)\s+not\b|不(?:提供|支持|承诺|寄送|寄|赠送).{0,6}(?:免费|样品)|没有免费样品|\b(?:no ofrecemos|no enviamos|ne proposons pas|keine kostenlosen|non offriamo)\b/iu;

export function commercialPolicyIssues(text: string, raw?: Partial<CommercialPolicy> | null): string[] {
  const p = CommercialPolicySchema.parse(raw ?? {});
  const clauses = currentMessage(text).split(/\n|[.!?。！？；;]|\bbut\b|但是|但我们/iu).map(s => s.trim()).filter(Boolean);
  const issues = new Set<string>();
  for (const clause of clauses) {
    if (NEGATIVE.test(clause)) continue;
    if (p.freeSamples === "forbid" && FREE_SAMPLE.test(clause)) issues.add("品牌商业政策禁止承诺免费样品");
    if (p.freeShipping === "forbid" && /\b(?:free|complimentary)\s+(?:shipping|freight|delivery)\b|免运费|免费运输|免费配送/i.test(clause)) issues.add("品牌商业政策禁止承诺免运费");
    if (p.sampleCredit === "forbid" && /\bsample\s+(?:cost|fee|charge)s?\b.{0,40}\b(?:deduct|credit|refund)|样品费.{0,15}(?:抵扣|退还)/i.test(clause)) issues.add("品牌商业政策禁止承诺样品费抵扣或退还");
    if (p.discounts === "forbid" && /\b(?:we offer|we can offer|you get|we provide)\b.{0,35}\bdiscount|给.{0,10}折扣|提供.{0,10}折扣/i.test(clause)) issues.add("品牌商业政策禁止承诺特殊折扣");
    if (p.exclusivity === "forbid" && /\b(?:we offer|we can offer|you get|we grant)\b.{0,35}\bexclusiv|授予.{0,10}独家|提供.{0,10}独家代理/i.test(clause)) issues.add("品牌商业政策禁止承诺独家权利");
    if (["platform", "trading_company"].includes(p.sellerRole) && /\bour\s+(?:own\s+)?factor(?:y|ies)\b|\bwe\s+(?:manufacture|are\s+(?:a\s+)?manufacturer|own\s+(?:a\s+)?factory)\b|自有工厂|我们(?:生产|制造|是制造商)|unsere eigene fabrik|notre propre usine|nuestra propia f[aá]brica|nostra fabbrica/i.test(clause)) issues.add("品牌身份为平台或贸易商，不能声称自有工厂或自行制造");
  }
  return [...issues];
}
