import { and, eq, inArray, sql } from "drizzle-orm";
import { schema, asSystem } from "@/lib/tenancy";
import { log } from "@/lib/logger";
import { accountCandidates, reportCandidate, quotaResetDue, type AccountCandidate, type PickOptions } from "./scheduler";
import { getAccountWithKey, listAccounts } from "./accounts";
import { ledgerSpend, todayStart, monthStart, recordUsage, accountQuotaGroup, accountQuotaBalance } from "./quota";
import { withRequestUsage, type RequestUsage } from "./request-usage";
import { apifyPerAccountConcurrency } from "./apify-concurrency";

export type PoolRequest = PickOptions & {
  operation: string;
  units?: number;
  unit?: string;
  usd?: number;
  paid?: boolean;
  ttlMs?: number;
  campaignId?: string;
};
export type AccountLease = { id: string; candidate: AccountCandidate; request: PoolRequest };
export type AccountUsage = { amount?: number; usd?: number; unit?: string };
export class AccountPoolError extends Error { readonly status: number; constructor(public code: string, message: string) { super(message); this.status = code === "invalid_input" ? 400 : 503; } }

export const accountGroup = accountQuotaGroup;

const finite = (n: number | undefined) => Number.isFinite(n) ? Math.max(0, n!) : 0;

/** 供应商行锁把“选账号、检查共享余额/并发、预占”串成一个事务。密钥不落入租约或账本。 */
export async function claimAccount(providerId: string, request: PoolRequest, onBlocked?: (reason: string) => void): Promise<AccountLease | null> {
  const candidates = await accountCandidates(providerId, { ...request, free: request.paid === false });
  for (const candidate of candidates) {
    if (request.exclude?.includes(candidate.accountId)) continue;
    if (!candidate.accountId) return { id: "", candidate, request }; // 旧环境变量兼容，不伪称有官方额度
    const id = crypto.randomUUID();
    const accepted = await asSystem(async (tx) => {
      await tx.execute(sql`select id from ${schema.apiProviders} where id = ${providerId} for update`);
      const rows = await tx.select().from(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.providerId, providerId));
      const account = rows.find((a) => a.id === candidate.accountId);
      if (!account || account.status === "paused" || account.status === "auth_failed") return false;
      const now = new Date();
      if (account.cooldownUntil && account.cooldownUntil > now) return false;
      const paid = request.paid !== false;
      const groupKey = accountGroup(account);
      const group = rows.filter((a) => accountGroup(a) === groupKey);
      const ids = group.map((a) => a.id);
      const resetting = paid && quotaResetDue(account, now.getTime());
      if (paid && group.some((a) => ["quota_exhausted", "insufficient_balance"].includes(a.status) && !quotaResetDue(a, now.getTime()))) return false;
      const operations = JSON.parse(account.allowedOperations) as string[];
      if (operations.length && !operations.includes(request.operation)) { onBlocked?.("forbidden"); return false; }
      const blocks = await tx.select().from(schema.apiAccountBlocks).where(and(eq(schema.apiAccountBlocks.accountId, account.id), eq(schema.apiAccountBlocks.operation, request.operation)));
      if (blocks.some((b) => !b.until || b.until > now)) { onBlocked?.("forbidden"); return false; }
      const leases = await tx.select().from(schema.apiAccountLeases).where(and(eq(schema.apiAccountLeases.providerId, providerId), inArray(schema.apiAccountLeases.accountId, ids), inArray(schema.apiAccountLeases.state, ["reserved", "unknown"])));
      /**
       * 进程崩在请求中途时，那条租约会一直停在 `reserved`：并发名额早已不算它，
       * 但控制台的「未知结果待核对」只列 `unknown`，于是这笔预占没人认领、也没人核销。
       * 这里顺手把过期的 reserved 收成 unknown —— 预占保留（不假装没花钱），
       * 但要出现在待核对列表里。正在跑的请求有续期心跳（见 runAccountRequest），不会被误收。
       */
      const stale = leases.filter((l) => l.state === "reserved" && l.expiresAt <= now);
      if (stale.length) {
        await tx.update(schema.apiAccountLeases).set({ state: "unknown", updatedAt: now })
          .where(inArray(schema.apiAccountLeases.id, stale.map((l) => l.id)));
      }
      const caps = group.map((a) => a.maxConcurrency).filter((n) => n > 0);
      /**
       * 每个账户同时能接几个请求。
       *
       * Apify 要额外受**内存池**约束：早先 `ops/set-apify-concurrency.mjs` 按“平台每账户 5 个并发”
       * 给账户显式写了 5，但免费版每账户只有 16GB 内存、渲染型 run 每个 4GB，
       * 16÷4=4 —— 写 5 的那个账户第 5 个 run 必然被平台 402 `resource_limit`。
       * 所以这里取 `min(人工配置, 内存与并发算出来的真实上限)`：
       * 人工配得更小（比如 2）照样尊重；配成 5 会被压到 4。
       */
      const explicit = caps.length ? Math.min(...caps) : Number.POSITIVE_INFINITY;
      const cap = resetting ? 1 : providerId === "apify" ? Math.min(explicit, apifyPerAccountConcurrency()) : (explicit === Number.POSITIVE_INFINITY ? 3 : explicit);
      /**
       * 并发 = 还活着的租约 + 平台上真在跑的 run（按资源去重）。
       *
       * 去重集合只能用**已经计入 active 的租约**（`live`）：
       * 以前取的是全部 reserved/unknown 租约，于是「租约过期 + run 仍 RUNNING」这一格
       * 两边都不数 —— 租约过期不进 active，run 又因为 resourceId 在集合里被跳过，
       * 同一份占用被数成 0，maxConcurrency=1 还能放行第二个 run（2026-11-29 审查发现）。
       * 反过来也不能把所有租约都算进来：过期租约代表「进程可能已经死了」，
       * 永远占着名额会变成另一种死锁；它对应的 run 只要还在平台上跑，就由 run 侧计数。
       */
      const live = leases.filter((l) => l.expiresAt > now);
      let active = live.length;
      if (providerId === "apify") {
        const runs = await tx.select({ resource: schema.actorRuns.providerRunId }).from(schema.actorRuns).where(and(inArray(schema.actorRuns.apiAccountId, ids), inArray(schema.actorRuns.status, ["STARTING", "READY", "RUNNING"])));
        const counted = new Set(live.map((l) => l.resourceId).filter(Boolean));
        active += runs.filter((r) => !r.resource || !counted.has(r.resource)).length;
      }
      const amount = finite(request.units), unit = request.unit || "request", usd = request.paid === false ? 0 : account.unitCostUsd != null ? finite(account.unitCostUsd) * amount : finite(request.usd);
      if (paid) {
        const balance = await accountQuotaBalance(group, { tx, ...(resetting ? { resetAt: account.quotaResetAt! } : {}), pendingIds: leases.map((l) => l.id) });
        if (balance.remaining !== null) {
          const need = balance.unit === "usd" ? usd : balance.unit === unit ? amount : 0;
          if (balance.remaining <= 0 || balance.remaining + 1e-9 < need) { onBlocked?.("quota"); return false; }
        }
        for (const a of group) {
          for (const [capUsd, since] of [[a.dailyBudgetUsd, todayStart()], [a.monthlyBudgetUsd, monthStart()]] as const) {
            if (capUsd == null) continue;
            const used = await ledgerSpend({ providerId, accountIds: ids, since }, tx);
            if (used.usd + usd > capUsd + 1e-9) { onBlocked?.("budget"); return false; }
          }
        }
      }
      if (active >= cap) { onBlocked?.("rate_limit"); return false; }
      if (resetting) await tx.update(schema.apiProviderAccounts).set({ quotaUsed: 0, quotaSyncedAt: account.quotaResetAt, quotaSource: "estimated", quotaResetAt: null, updatedAt: now }).where(inArray(schema.apiProviderAccounts.id, ids));
      await tx.insert(schema.apiAccountLeases).values({ id, providerId, accountId: account.id, groupKey, operation: request.operation,
        expiresAt: new Date(now.getTime() + Math.max(1000, request.ttlMs || 120_000)), createdAt: now, updatedAt: now });
      await tx.insert(schema.apiUsageLedger).values({ id, providerId, accountId: account.id, tenantId: request.tenantId || "", campaignId: request.campaignId || "", stepId: request.operation,
        requestId: id, kind: "reserve", amount, unit, usd, note: "账号池请求预占", createdAt: now });
      return true;
    });
    if (accepted) {
      const fresh = await getAccountWithKey(candidate.accountId);
      if (fresh?.key) return { id, candidate: { ...candidate, key: fresh.key, unitCostUsd: fresh.account.unitCostUsd }, request };
      await settleAccountLease(id, { amount: 0, usd: 0 });
    }
  }
  return null;
}

/** 只有暂时占满并发才等候；额度/权限不满足时直接返回，不空等。 */
export async function waitForAccount(providerId: string, request: PoolRequest, waitMs = 30_000, onBlocked?: (reason: string) => void): Promise<AccountLease | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let busy = false;
    const lease = await claimAccount(providerId, request, (reason) => { busy ||= reason === "rate_limit"; onBlocked?.(reason); });
    if (lease || !busy || Date.now() >= deadline) return lease;
    await new Promise((resolve) => setTimeout(resolve, Math.min(400, Math.max(1, deadline - Date.now()))));
  }
}

/** 结算只改原预占行；幂等，不再额外追加同笔 consume。未知结果保留占用，不能假装零花费。 */
export async function settleAccountLease(id: string, usage: AccountUsage = {}, state: "settled" | "unknown" = "settled", reviewBasis?: string) {
  if (!id) return;
  await asSystem(async (tx) => {
    const [lease] = await tx.select().from(schema.apiAccountLeases).where(eq(schema.apiAccountLeases.id, id)).for("update");
    if (reviewBasis && (!lease || lease.state !== "unknown")) throw new AccountPoolError("invalid_input", "仅可核对结果未知的请求");
    if (!lease || lease.state === "settled" || lease.state === "released") return;
    await tx.update(schema.apiAccountLeases).set({ state, updatedAt: new Date() }).where(eq(schema.apiAccountLeases.id, id));
    if (state === "unknown") return;
    const [reserved] = await tx.select().from(schema.apiUsageLedger).where(eq(schema.apiUsageLedger.id, id));
    await tx.update(schema.apiUsageLedger).set({ kind: "consume", ...(reviewBasis ? { note: `人工核对：${reviewBasis}` } : {}), ...(usage.amount !== undefined ? { amount: finite(usage.amount) } : {}),
      ...(usage.usd !== undefined ? { usd: finite(usage.usd) } : usage.amount !== undefined && reserved && reserved.amount > 0 ? { usd: reserved.usd * finite(usage.amount) / reserved.amount } : {}), ...(usage.unit ? { unit: usage.unit } : {}) }).where(eq(schema.apiUsageLedger.id, id));
  });
}

export async function resolveUnknownLease(id: string, usage: { amount: number; usd: number }, basis: string) {
  if (basis.trim().length < 8 || basis.length > 300 || !Number.isFinite(usage.amount) || usage.amount < 0 || !Number.isFinite(usage.usd) || usage.usd < 0)
    throw new AccountPoolError("invalid_input", "请填写实际用量、美元花费和至少8字的核对依据");
  await settleAccountLease(id, usage, "settled", basis.trim());
}

export async function bindAccountResource(id: string, resourceId: string) {
  if (id) await asSystem((tx) => tx.update(schema.apiAccountLeases).set({ resourceId }).where(eq(schema.apiAccountLeases.id, id)));
}

/**
 * 续期：请求还在跑就继续占着并发名额。
 *
 * 并发判断只看 `expires_at > now`，而 TTL 是「事后才知道跑了多久」的估值。
 * 长请求（慢搜索、生图、长对话）一旦超过 TTL，名额就被让出去，
 * 同一账户实际并发会超过上限；更糟的是它跑完结算时，账已经算到别人头上。
 * 所以运行期按 TTL 的 1/3 续一次；进程崩了心跳就停，租约自然过期（见 claimAccount 里的回收）。
 */
export async function renewAccountLease(id: string, ttlMs = 120_000) {
  if (!id) return;
  const now = new Date();
  await asSystem((tx) => tx.update(schema.apiAccountLeases)
    .set({ expiresAt: new Date(now.getTime() + Math.max(1000, ttlMs)), updatedAt: now })
    .where(and(eq(schema.apiAccountLeases.id, id), eq(schema.apiAccountLeases.state, "reserved"))));
}
export async function settleAccountResource(providerId: string, resourceId: string, usage: AccountUsage) {
  const rows = await asSystem((tx) => tx.select({ id: schema.apiAccountLeases.id }).from(schema.apiAccountLeases).where(and(eq(schema.apiAccountLeases.providerId, providerId), eq(schema.apiAccountLeases.resourceId, resourceId))));
  for (const row of rows) {
    await settleAccountLease(row.id, usage, usage.usd === undefined ? "unknown" : "settled");
    await asSystem((tx) => tx.update(schema.apiAccountLeases).set({ expiresAt: new Date() }).where(eq(schema.apiAccountLeases.id, row.id)));
  }
  return rows.length > 0;
}

export function poolErrorKind(e: unknown): string {
  const v = e as { kind?: string; code?: string; status?: number; httpStatus?: number; message?: string };
  const code = v.kind || v.code || "";
  if (code === "rate_limited" || code === "resource_limit") return "rate_limit";
  if (code === "insufficient_funds") return "quota";
  if (/^(ECONN|ENET|EPIPE|UND_ERR|ETIMEDOUT)/.test(code)) return "timeout";
  if (code) return code;
  const status = v.status || v.httpStatus || 0;
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 402 || /insufficient.?balance|额度不足|余额不足/.test(v.message || "")) return "quota";
  if (status === 429) return "rate_limit";
  if (status === 400 || status === 422) return "invalid_input";
  return "upstream";
}

export async function failAccountLease(lease: AccountLease, error: unknown, unknown = false) {
  const kind = poolErrorKind(error);
  const e = error as { message?: string; status?: number; httpStatus?: number; retryAfterMs?: number };
  await settleAccountLease(lease.id, { amount: 0, usd: 0 }, unknown ? "unknown" : "settled");
  if (kind === "forbidden" && lease.candidate.accountId) {
    await asSystem((tx) => tx.insert(schema.apiAccountBlocks).values({ id: crypto.randomUUID(), accountId: lease.candidate.accountId,
      operation: lease.request.operation, reason: "该接口权限或订阅不足", until: null, createdAt: new Date() }).onConflictDoNothing());
  } else await reportCandidate(lease.candidate, { ok: false, kind, message: e.message, httpStatus: e.httpStatus || e.status, retryAfterMs: e.retryAfterMs });
}

export async function runAccountRequest<T>(providerId: string, request: PoolRequest, run: (candidate: AccountCandidate) => Promise<T>, opts: {
  usage?: (value: T, usage: RequestUsage, candidate: AccountCandidate) => AccountUsage;
  onAttempt?: (candidate: AccountCandidate, value: T | null, error: unknown, ms: number) => Promise<void>;
  creation?: boolean;
} = {}): Promise<T> {
  const tried = [...(request.exclude || [])];
  let last: unknown;
  for (;;) {
    let blocked = "";
    const lease = await waitForAccount(providerId, { ...request, exclude: tried }, 30_000, (reason) => { blocked = reason; });
    if (!lease) {
      if (last) throw last;
      if (!blocked) {
        const rows = (await listAccounts(providerId)).filter((a) => a.ownerScope === "platform" || a.tenantId === request.tenantId);
        if (rows.length && rows.every((a) => ["quota_exhausted", "insufficient_balance"].includes(a.status))) blocked = "quota";
      }
      throw new AccountPoolError(blocked || "not_configured", "没有满足本次权限、余额、预算和并发条件的可用账号");
    }
    tried.push(lease.candidate.accountId);
    const started = Date.now();
    let completed = false;
    // 长请求续期：TTL 的 1/3 续一次，保证「还在跑」的请求不会把并发名额让出去
    const ttlMs = Math.max(1000, request.ttlMs || 120_000);
    const beat = lease.id
      ? setInterval(() => { void renewAccountLease(lease.id, ttlMs).catch(() => null); }, Math.max(250, Math.floor(ttlMs / 3)))
      : null;
    beat?.unref?.();
    try {
      return await withRequestUsage(async (usage) => {
        const value = await run(lease.candidate);
        completed = true;
        /**
         * 到这一步钱已经花了、结果也拿到了。**记账或监控写失败不能变成「这次调用失败」**：
         * 上层（搜索兜底、换号循环）会把任何异常都当成「这一家没成」，于是换一家重放，
         * 同一份工作付两次钱、还可能拿到两份不一致的结果。
         * 所以只记日志 + 把租约留成 unknown（等人工核对金额），结果照常返回。
         */
        try {
          const actual = opts.usage?.(value, usage, lease.candidate) || (usage.reported !== null ? { amount: usage.reported, unit: usage.unit } : {});
          await settleAccountLease(lease.id, actual);
          if (!lease.id) await recordUsage({ providerId, tenantId: request.tenantId, campaignId: request.campaignId, stepId: request.operation, units: actual.amount ?? request.units ?? 0, usd: actual.usd ?? request.usd ?? 0, unit: actual.unit || request.unit }).catch(() => null);
          await reportCandidate(lease.candidate, { ok: true, free: request.paid === false });
          await opts.onAttempt?.(lease.candidate, value, null, Date.now() - started);
        } catch (bookkeeping) {
          log.warn("[api-center] 请求已成功，但记账/监控写入失败；结果照常返回，不再换号重放", {
            provider: providerId,
            account: lease.candidate.accountName,
            err: String((bookkeeping as Error)?.message ?? bookkeeping).split("\n")[0]!.slice(0, 160),
          });
          await settleAccountLease(lease.id, {}, "unknown").catch(() => null);
        }
        return value;
      });
    } catch (error) {
      // 业务请求已成功后，即使记账/监控写入失败，也不能重放另一份收费请求。
      if (completed) { await settleAccountLease(lease.id, {}, "unknown").catch(() => null); throw error; }
      const kind = poolErrorKind(error);
      const status = Number((error as { status?: number; httpStatus?: number }).status || (error as { httpStatus?: number }).httpStatus || 0);
      const unknown = Boolean(opts.creation && (kind === "timeout" || (kind === "upstream" && !status)));
      await failAccountLease(lease, error, unknown);
      await opts.onAttempt?.(lease.candidate, null, error, Date.now() - started).catch(() => null);
      if (unknown || kind === "invalid_input") throw error;
      last = error;
    } finally {
      if (beat) clearInterval(beat);
    }
  }
}
