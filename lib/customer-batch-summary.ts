/** 浏览器和服务端共用的批量起草回执口径；不包含数据库依赖。 */
import type { CustomerResearchReport } from "./customer-research-types";
export type BatchDraftResult = { customerId: string; status: "drafted" | "skipped" | "failed" | "pending"; reason: string; id?: string; research?: CustomerResearchReport };
export function batchDraftSummary(results: BatchDraftResult[]) {
  return results.reduce((n, r) => ({ ...n, [r.status]: n[r.status] + 1 }), { drafted: 0, skipped: 0, failed: 0, pending: 0 });
}
