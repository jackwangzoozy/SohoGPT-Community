/**
 * 从“被退回的信”里学写法：用户退回时选一个原因（可加一句备注），
 * 之后同一品牌写信时把这些原因变成写作要求放进提示词，并在托管详情里显示“AI 已记住的偏好”。
 *
 * 退回原因存在 emails.error 里，格式：“分类：备注” 或只有 “分类”。不需要新表。
 */
import { and, desc, eq } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";

import { REJECT_REASONS, type RejectReason } from "@/lib/reject-reasons";
export { REJECT_REASONS, formatRejectReason, type RejectReason } from "@/lib/reject-reasons";

/** 每个分类对写信的固定要求。“不是目标客户”是选客户的问题，不改写法。 */
const RULES: Partial<Record<RejectReason, string>> = {
  语气不对: "语气要像同行之间简短、克制的商务邮件：不夸张、不推销腔、不堆形容词，不用 leading / premium / world-class 这类自夸词。",
  信息不准: "只写公司档案和背调证据里明确写着的事实。不要承诺档案里没有的东西，例如报价时效（within 48 hours）、交期、样品政策、生产排期、价格；不确定的就不写。",
  太长: "正文控制在 90 到 110 个词，只讲一个卖点和一个问句，删掉次要的产品清单。",
};

export function parseRejectReason(raw: string): { category: RejectReason; note: string } {
  const s = (raw || "").trim();
  for (const c of REJECT_REASONS) {
    if (s === c) return { category: c, note: "" };
    if (s.startsWith(`${c}：`) || s.startsWith(`${c}:`)) return { category: c, note: s.slice(c.length + 1).trim() };
  }
  // 旧数据：自由文本，当作“其他”的备注
  return { category: "其他", note: s === "已退回" || s === "已驳回" ? "" : s };
}

export type LessonSummary = { category: RejectReason; count: number; notes: string[] };

export function summarizeRejections(reasons: string[]): LessonSummary[] {
  const map = new Map<RejectReason, LessonSummary>();
  for (const raw of reasons) {
    const { category, note } = parseRejectReason(raw);
    const row = map.get(category) ?? { category, count: 0, notes: [] };
    row.count++;
    if (note && !row.notes.includes(note) && row.notes.length < 5) row.notes.push(note);
    map.set(category, row);
  }
  return [...map.values()].filter((r) => r.count > 0 && (r.category !== "其他" || r.notes.length)).sort((a, b) => b.count - a.count);
}

/** 变成提示词里的几行写作要求。 */
export function lessonPrompt(summary: LessonSummary[]): string[] {
  const out: string[] = [];
  for (const s of summary) {
    const rule = RULES[s.category];
    if (rule) out.push(rule);
    for (const n of s.notes) {
      if (s.category === "不是目标客户") continue;
      out.push(`用户退回过一封信，说：“${n}”。这封信别犯同样的问题。`);
    }
  }
  return out.slice(0, 8);
}

/** 这个品牌最近被退回的信（最多 30 封）。companyId 为空时看全部。 */
export async function writingLessons(t: TenantRepos, companyId = ""): Promise<LessonSummary[]> {
  const rows = await t.emails.list({
    where: companyId
      ? and(eq(schema.emails.status, "rejected"), eq(schema.emails.companyId, companyId))!
      : eq(schema.emails.status, "rejected"),
    orderBy: desc(schema.emails.createdAt),
    limit: 30,
  });
  return summarizeRejections(rows.map((r) => r.error));
}
