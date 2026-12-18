/** 活动流筛选。和托管事件 type 对齐。 */
export const FEED_FILTERS = ["全部", "发现", "背调", "写信", "发送", "异常"] as const;
export type FeedFilter = (typeof FEED_FILTERS)[number];

export const FEED_GROUPS: Record<Exclude<FeedFilter, "全部">, string[]> = {
  发现: ["market_plan_applied", "prospect_started", "prospect_skipped", "duplicate_skipped", "discovered", "email_fallback_ok"],
  背调: ["researched", "unqualified", "round_summary"],
  写信: ["lead_drafted", "generation_failed", "draft_rewritten", "needs_info"],
  发送: ["email_queued", "daily_cap"],
  异常: ["prospect_failed", "contact_lookup_failed", "generation_failed", "failure_streak", "email_primary_failed", "email_fallback_failed", "email_degraded", "email_recovered"],
};

export function eventInFeed(type: string, filter: string) {
  if (!filter || filter === "全部") return true;
  const group = FEED_GROUPS[filter as Exclude<FeedFilter, "全部">];
  return group ? group.includes(type) : true;
}

/**
 * 动态流排序：最新的在最上面。
 *
 * 事件是按 seq 递增发过来的（历史一次拉全、之后 SSE 往尾巴上追加），直接 `map` 就成了
 * 「越往下越新」，看最新的那条要一直往下翻（2026-11-21 业主提的）。
 * 这里统一倒序，并留下一条兼容：极少数事件没有 seq（手动补的、旧的），退回按时间比。
 */
export function newestFirst<T extends { seq?: number | null; at?: string | Date }>(events: T[]): T[] {
  const time = (e: T) => {
    if (!e.at) return 0;
    const t = e.at instanceof Date ? e.at.getTime() : new Date(e.at).getTime();
    return Number.isFinite(t) ? t : 0;
  };
  return [...events].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0) || time(b) - time(a));
}
