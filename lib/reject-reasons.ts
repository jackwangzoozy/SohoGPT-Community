/** 退回开发信的原因分类。前后端共用，所以单独一个不依赖数据库的文件。 */
export const REJECT_REASONS = ["语气不对", "信息不准", "不是目标客户", "太长", "其他"] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export function formatRejectReason(category: string, note = "") {
  const c = (REJECT_REASONS as readonly string[]).includes(category) ? category : "其他";
  const n = (note || "").trim().replace(/\s+/g, " ").slice(0, 200);
  return n ? `${c}：${n}` : c;
}
