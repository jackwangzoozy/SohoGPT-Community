/**
 * API管理中心的运行时桥（业务代码只跟这个文件打交道）。
 *
 * 提供三件事：
 * 1. `refreshAvailability()`：把「哪些供应商现在有可用账户」刷进进程内快照（engine 每 tick 一次）；
 * 2. `resolveProviderKey()`：给模型 / 采集这类「必须同步拿一把 Key」的调用点取可用账户；
 * 3. `providerReadySync()`：给同步的 readiness 判断用（有快照用快照，没有就用环境变量）。
 */
import { inArray, sql } from "drizzle-orm";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";
import { log } from "@/lib/logger";
import { PROVIDERS } from "./providers";
import { envKeyForProvider } from "./env-keys";
import { cachedReady, replaceAvailability } from "./availability";
import { accountCandidates, type AccountCandidate } from "./scheduler";
import { ensureProviders } from "./providers";

/**
 * 刷新可用性快照。
 * 「可用」= 至少有一个 active 或待验证账户（Exa/Tavily 无法免费验证，只能靠第一次调用确认），
 * 或者数据库里根本没有这个供应商的账户、但环境变量配了 Key（兼容旧部署）。
 */
export async function refreshAvailability(): Promise<Record<string, boolean>> {
  const next: Record<string, boolean> = {};
  try {
    await ensureProviders();
    for (const p of PROVIDERS) next[p.id] = p.id === "self_crawl" || (await accountCandidates(p.id)).length > 0;
  } catch (e) {
    log.warn("api availability refresh skipped", { err: String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160) });
    return Object.fromEntries(PROVIDERS.map((p) => [p.id, providerReadySync(p.id)]));
  }
  replaceAvailability(next);
  return next;
}

/** 同步判断：有快照用快照，没快照看环境变量（测试与脚本走这条） */
export function providerReadySync(providerId: string): boolean {
  const snap = cachedReady(providerId);
  if (snap !== undefined) return snap;
  if (providerId === "self_crawl") return true;
  return Boolean(envKeyForProvider(providerId));
}

/** 账户增删改之后立即刷新，让「无需重启」成立 */
export async function markProviderChanged() {
  await refreshAvailability().catch(() => null);
}

/**
 * 取一把可用的密钥（模型 / 采集这类同步调用）。
 * 返回 null 表示这个供应商现在没有可用账户，调用方应按「未配置」处理，不要硬发请求。
 */
export async function resolveProviderKey(providerId: string, opts: { tenantId?: string; exclude?: string[] } = {}): Promise<AccountCandidate | null> {
  const list = await accountCandidates(providerId, { tenantId: opts.tenantId, exclude: opts.exclude });
  return list[0] ?? null;
}

/** 供应商当前有几个可用账户（管理后台与预检用） */
export async function providerAccountCounts(providerIds?: string[]) {
  const ids = providerIds ?? PROVIDERS.map((p) => p.id);
  const rows = await asSystem((tx) =>
    tx
      .select({ providerId: schema.apiProviderAccounts.providerId, status: schema.apiProviderAccounts.status, n: sql<number>`count(*)::int` })
      .from(schema.apiProviderAccounts)
      .where(inArray(schema.apiProviderAccounts.providerId, ids))
      .groupBy(schema.apiProviderAccounts.providerId, schema.apiProviderAccounts.status),
  );
  const out: Record<string, { total: number; active: number; unverified: number; bad: number }> = {};
  for (const id of ids) out[id] = { total: 0, active: 0, unverified: 0, bad: 0 };
  for (const r of rows) {
    const bucket = out[r.providerId] ?? (out[r.providerId] = { total: 0, active: 0, unverified: 0, bad: 0 });
    const n = Number(r.n);
    bucket.total += n;
    if (r.status === "active") bucket.active += n;
    else if (r.status === "unverified") bucket.unverified += n;
    else bucket.bad += n;
  }
  return out;
}
