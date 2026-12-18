import { AsyncLocalStorage } from "node:async_hooks";

export type RequestUsage = { reported: number | null; unit: string; successfulCalls: number };
const context = new AsyncLocalStorage<RequestUsage>();
const business = new AsyncLocalStorage<{ tenantId?: string; campaignId?: string; stepId?: string }>();
export const currentAccountContext = () => business.getStore() || {};
export const withAccountContext = <T>(value: { tenantId?: string; campaignId?: string; stepId?: string }, run: () => Promise<T>) => business.run(value, run);
export function withRequestUsage<T>(run: (usage: RequestUsage) => Promise<T>) {
  const usage: RequestUsage = { reported: null, unit: "", successfulCalls: 0 };
  return context.run(usage, () => run(usage));
}
/** 只记录供应商响应元数据，不保存 URL、body 或密钥。 */
export function noteRequestUsage(response: Response) {
  const usage = context.getStore();
  if (!usage || !response.ok) return;
  usage.successfulCalls++;
  const raw = response.headers.get("X-Credits-Used");
  const n = raw === null ? NaN : Number(raw);
  if (Number.isFinite(n) && n >= 0) {
    usage.reported = (usage.reported || 0) + n;
    usage.unit = response.headers.get("X-Credits-Unit") === "verification" ? "verification" : "credit";
  }
}
