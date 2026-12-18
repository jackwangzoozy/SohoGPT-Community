/**
 * 搜索层「花一次钱」的记账入口。
 *
 * 为什么单独一层：`withFallback` 里已经有一份通用记账（按供应商注册表的单价记一笔 request），
 * 但有些供应商的扣费点和 HTTP 调用点不重合，必须显式记账，否则预算判断会失真。
 *
 * 1129：Hunter 的 credit 记账（`chargeHunter`）已随 Hunter 删除 —— 现在只剩
 * Exa / Tavily / Apify 这些「按请求或按实际花费」记账的供应商。
 *
 * 所有写入都 try/catch：账本表没迁移、库短暂不可用都不能把业务主路径带下来。
 * 宁可少记一笔，也不要让一次搜索因为统计失败而整体失败。
 */
import { log } from "@/lib/logger";
import { recordUsage } from "./quota";

export type ChargeContext = { campaignId?: string; tenantId?: string; requestId?: string; accountId?: string };

/** 按请求数计费的供应商（Exa / Tavily / Apify 之外的同步接口）记账 */
export async function chargeRequest(providerId: string, stepId: string, units: number, ctx: ChargeContext = {}, usd = 0, note = "") {
  if (!(units > 0) && !(usd > 0)) return;
  try {
    await recordUsage({
      providerId,
      accountId: ctx.accountId,
      tenantId: ctx.tenantId,
      campaignId: ctx.campaignId,
      stepId,
      requestId: ctx.requestId,
      units,
      usd,
      unit: "request",
      note: note || stepId,
    });
  } catch (e) {
    log.warn("[charge] 请求数记账失败（不影响本次调用）", { providerId, stepId, units, message: String((e as Error)?.message ?? e) });
  }
}
