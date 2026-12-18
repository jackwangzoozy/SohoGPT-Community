/**
 * Task5 普通入口隔离：同一个客户在同一品牌下若是 Tavily 专用批次成员，
 * 普通托管（评分/背调/找人/补邮箱/自动写信）必须让路。
 *
 * 只读查询 `batch_memberships`（chain 维护的表），不改批次模块。
 * 品牌范围：同一客户在别的品牌下仍可正常跑。
 */
import { and, eq, inArray } from "drizzle-orm";
import { schema } from "./db";
import { httpError } from "./tenancy";

export const TAVILY_ONLY_MODE = "tavily_only";

type Repos = { batchMemberships: { list: (o: unknown) => Promise<{ customerId: string; companyId: string; mode: string }[]> } };

export async function tavilyOnlyIds(t: Repos, customerIds: string[], companyId: string): Promise<Set<string>> {
  if (!customerIds.length || !companyId) return new Set();
  const rows = await t.batchMemberships.list({
    where: and(inArray(schema.batchMemberships.customerId, customerIds), eq(schema.batchMemberships.companyId, companyId), eq(schema.batchMemberships.mode, TAVILY_ONLY_MODE)),
  });
  return new Set(rows.map((r) => r.customerId));
}

export async function isTavilyOnly(t: Repos, customerId: string, companyId: string): Promise<boolean> {
  return (await tavilyOnlyIds(t, [customerId], companyId)).has(customerId);
}

/** 普通入口的统一拒绝：返回 409 并说明要走专用批次，不静默跳过 */
export function needsBatch(error = "该客户属于 Tavily 专用批次，请用专用批次处理") {
  return httpError(409, error);
}
