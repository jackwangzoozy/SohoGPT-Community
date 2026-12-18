/**
 * 写作标准 v4 的资料提示。年份可选，单一产品足够；完整自定义签名与签名图均受支持。
 */
export type BrandProfile = { name: string; website: string; foundedYear: number | null; mainCategories: string; senderName: string; product?: string; signature?: string; signatureImageId?: string };

export function brandProfileGaps(c: BrandProfile | null | undefined): string[] {
  if (!c) return [];
  const who = c.name || "这个品牌";
  const gaps: string[] = [];
  if (!(c.product || c.mainCategories).trim()) gaps.push(`${who}没填产品：请在「公司管理」补充实际产品，本次开发信只介绍任务指定的产品。`);
  if (!c.website.trim()) gaps.push(`${who}没填官网：买家会靠官网反查你，签名里需要它。到「公司管理」补上。`);
  if (!c.senderName.trim() && !c.signature?.trim() && !c.signatureImageId) gaps.push(`${who}还没有可用署名：请在「公司管理」填写签名人或完整邮件签名，也可以上传签名图片。`);
  return gaps;
}
