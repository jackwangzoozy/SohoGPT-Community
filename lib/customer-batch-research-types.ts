/**
 * 人工“批量背调”公共类型与**唯一** summary 计算（r52）。
 *
 * 规则：
 *   · 分类互斥，合计 = total（total = 选中并落库的 item 数）；
 *   · completed 只含 succeeded + reused；insufficient / unknown / failed / held / skipped / cancelled 都不算完成；
 *   · 对外 DTO 只有业务事实，无 provider/账号/密钥。
 */

export const RESEARCH_ITEM_STATUSES = [
  "pending", "running", "waiting", "researched", "drafting", "drafted", "succeeded", "reused", "insufficient", "failed", "held", "skipped", "unknown", "cancelled",
] as const;
export type ResearchItemStatus = (typeof RESEARCH_ITEM_STATUSES)[number];

export const RESEARCH_JOB_STATUSES = ["running", "stopping", "stopped", "done"] as const;
export type ResearchJobStatus = (typeof RESEARCH_JOB_STATUSES)[number];

export type ResearchSummary = Record<ResearchItemStatus, number> & { total: number; completed: number; runnable: number };

export function summarizeResearchItems(items: { status: ResearchItemStatus }[]): ResearchSummary {
  const s = {
    total: items.length, pending: 0, running: 0, waiting: 0, researched: 0, drafting: 0, drafted: 0, succeeded: 0, reused: 0, insufficient: 0,
    failed: 0, held: 0, skipped: 0, unknown: 0, cancelled: 0, completed: 0, runnable: 0,
  } as ResearchSummary;
  for (const it of items) s[it.status] += 1;
  s.completed = s.succeeded + s.reused + s.drafted;
  s.runnable = s.pending;
  return s;
}

/** 可执行的状态（stop 只动 pending） */
export const isRunnableStatus = (s: ResearchItemStatus) => s === "pending";
