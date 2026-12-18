/**
 * 额度与预算（QuotaManager）。
 *
 * 口径：
 * - **账本只追加**：`reserve`（请求前预留）→ `consume`（成功结算）/ `refund`（明确未扣费时冲正）。
 *   预留行本身就算「已占用」，所以并发请求不会因为「还没结算」而穿透预算。
 * - **检查与预留是一个事务**：先 `select ... for update` 锁住供应商那一行，再算当天/本任务已用，
 *   再插入预留。多实例、多 Campaign、多 tick 同时进来也只有一条能通过。
 * - **单位不混算**：Tavily 记 credit、Apify 记 USD、Exa 记请求数，各自独立统计；
 *   只有账本里带了 `usd` 的才进费用分析。
 *
 * 这里不管「哪家便宜、该切谁」——那是 scheduler 的事；这里只管「准不准花钱、花了多少」。
 */
import { and, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { AccountRow } from "./accounts";
import { asSystem } from "@/lib/tenancy";
import { schema, type Tx } from "@/lib/db";
import { startOfZonedDay } from "@/lib/autopilot/send-time";

export type LedgerKind = "reserve" | "consume" | "refund" | "adjust";

/** 预算检查失败：不是「服务故障」，是「这次不能花钱」 */
export class BudgetError extends Error {
  constructor(
    public code: "daily_quota" | "campaign_quota" | "account_budget" | "monthly_budget",
    message: string,
    public detail: Record<string, number> = {},
  ) {
    super(message);
    this.name = "BudgetError";
  }
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** 当天起点（按用户时区；平台预算是全平台口径，默认上海） */
export const todayStart = (now = new Date(), timezone = "Asia/Shanghai") => startOfZonedDay(now, timezone);
/** 本月起点：当月 1 日 00:00（同一时区）。月度预算用，允许 DST 地区有 1 小时误差 */
export function monthStart(now = new Date(), timezone = "Asia/Shanghai") {
  const day = todayStart(now, timezone);
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, day: "2-digit" }).formatToParts(day);
  const dom = Number(parts.find((p) => p.type === "day")?.value ?? 1);
  return new Date(day.getTime() - Math.max(0, dom - 1) * 86_400_000);
}

export type SpendFilter = {
  providerId: string;
  since?: Date;
  campaignId?: string;
  accountId?: string;
  accountIds?: string[];
  unit?: string;
  includeIds?: string[];
};

/** 已占用（含预留、已冲正的负数）——这就是预算判断用的「花了多少」 */
export async function ledgerSpend(filter: SpendFilter, ex?: Tx) {
  const since = filter.since ?? todayStart();
  const where = [eq(schema.apiUsageLedger.providerId, filter.providerId), filter.includeIds?.length
    ? or(gte(schema.apiUsageLedger.createdAt, since), inArray(schema.apiUsageLedger.id, filter.includeIds))!
    : gte(schema.apiUsageLedger.createdAt, since)];
  if (filter.campaignId) where.push(eq(schema.apiUsageLedger.campaignId, filter.campaignId));
  if (filter.accountId) where.push(eq(schema.apiUsageLedger.accountId, filter.accountId));
  if (filter.accountIds) where.push(inArray(schema.apiUsageLedger.accountId, filter.accountIds));
  const read = (tx: Tx) =>
    tx
      .select({
        units: filter.unit ? sql<number>`coalesce(sum(case when ${schema.apiUsageLedger.unit} = ${filter.unit} then ${schema.apiUsageLedger.amount} else 0 end), 0)` : sql<number>`coalesce(sum(${schema.apiUsageLedger.amount}), 0)`,
        usd: sql<number>`coalesce(sum(${schema.apiUsageLedger.usd}), 0)`,
        calls: sql<number>`count(*)::int`,
      })
      .from(schema.apiUsageLedger)
      .where(and(...where));
  const [row] = ex ? await read(ex) : await asSystem(read);
  return { units: num(row?.units), usd: num(row?.usd), calls: Number(row?.calls ?? 0) };
}

export const accountQuotaGroup = (a: { id: string; quotaGroup: string; externalAccountId: string }) => a.quotaGroup.trim()
  ? `manual:${a.quotaGroup.trim()}` : a.externalAccountId.trim() ? `official:${a.externalAccountId.trim()}` : `account:${a.id}`;

/** 官方/人工余额基线减去基线后的本地账本及尚未结清预占；排序和发前检查共用。 */
export async function accountQuotaBalance(group: AccountRow[], opts: { tx?: Tx; resetAt?: Date; pendingIds?: string[] } = {}) {
  const known = group.filter((a) => a.quotaTotal !== null).sort((a, b) =>
    Number(b.quotaSource === "official") - Number(a.quotaSource === "official") || (b.quotaSyncedAt?.getTime() || 0) - (a.quotaSyncedAt?.getTime() || 0));
  const baseline = known[0];
  if (!baseline) return { remaining: null, unit: "" };
  const ids = group.map((a) => a.id);
  const readPending = (tx: Tx) => tx.select({ id: schema.apiAccountLeases.id }).from(schema.apiAccountLeases)
    .where(and(inArray(schema.apiAccountLeases.accountId, ids), inArray(schema.apiAccountLeases.state, ["reserved", "unknown"])));
  const pendingIds = opts.pendingIds || (await (opts.tx ? readPending(opts.tx) : asSystem(readPending))).map((r) => r.id);
  const spent = await ledgerSpend({ providerId: baseline.providerId, accountIds: ids, since: opts.resetAt || baseline.quotaSyncedAt || baseline.createdAt,
    unit: baseline.quotaUnit, includeIds: pendingIds }, opts.tx);
  return { remaining: baseline.quotaTotal! - (opts.resetAt ? 0 : baseline.quotaUsed) - (baseline.quotaUnit === "usd" ? spent.usd : spent.units), unit: baseline.quotaUnit };
}

export type ReserveInput = {
  providerId: string;
  accountId?: string;
  tenantId?: string;
  campaignId?: string;
  stepId?: string;
  requestId?: string;
  amount: number;
  unit?: string;
  usd?: number;
  note?: string;
  /** 当天上限（单位同 amount）；0/undefined = 不限 */
  dailyCap?: number;
  /** 本任务当天上限；0/undefined = 不限 */
  campaignCap?: number;
};

export type Reservation = { id: string; providerId: string; amount: number; usd: number };

/**
 * 检查预算并原子预留。超限抛 BudgetError（调用方按「这次不能花」处理，不要去重试）。
 *
 * `for update` 锁供应商行：同一供应商的预算检查串行化，多个 tick / 多个实例同时进来也不会各算各的。
 */
export async function reserveSpend(input: ReserveInput): Promise<Reservation> {
  const amount = num(input.amount);
  if (amount <= 0 && num(input.usd) <= 0) return { id: "", providerId: input.providerId, amount: 0, usd: 0 };
  const id = crypto.randomUUID();
  const now = new Date();

  return asSystem(async (tx) => {
    await tx.execute(sql`select id from ${schema.apiProviders} where id = ${input.providerId} for update`);
    const day = todayStart(now);
    const sums = async (extra?: string) => {
      const where = [eq(schema.apiUsageLedger.providerId, input.providerId), gte(schema.apiUsageLedger.createdAt, day)];
      if (extra) where.push(eq(schema.apiUsageLedger.campaignId, extra));
      const [row] = await tx
        .select({
          units: sql<number>`coalesce(sum(${schema.apiUsageLedger.amount}), 0)`,
          usd: sql<number>`coalesce(sum(${schema.apiUsageLedger.usd}), 0)`,
        })
        .from(schema.apiUsageLedger)
        .where(and(...where));
      return { units: num(row?.units), usd: num(row?.usd) };
    };

    const all = await sums();
    if (input.dailyCap && all.units + amount > input.dailyCap + 1e-9) {
      throw new BudgetError("daily_quota", `今天 ${input.providerId} 的额度已用到 ${all.units.toFixed(1)} / 上限 ${input.dailyCap}，本次不再发起付费请求`, {
        used: all.units,
        cap: input.dailyCap,
      });
    }
    if (input.campaignId && input.campaignCap) {
      const mine = await sums(input.campaignId);
      if (mine.units + amount > input.campaignCap + 1e-9) {
        throw new BudgetError(
          "campaign_quota",
          `本任务今天 ${input.providerId} 已用 ${mine.units.toFixed(1)} / 上限 ${input.campaignCap}，先停下，明天继续`,
          { used: mine.units, cap: input.campaignCap },
        );
      }
    }

    await tx.insert(schema.apiUsageLedger).values({
      id,
      accountId: input.accountId ?? "",
      providerId: input.providerId,
      tenantId: input.tenantId ?? "",
      campaignId: input.campaignId ?? "",
      stepId: input.stepId ?? "",
      requestId: input.requestId ?? "",
      kind: "reserve",
      unit: input.unit ?? "credit",
      amount,
      usd: num(input.usd),
      note: (input.note ?? "").slice(0, 300),
      createdAt: now,
    });
    return { id, providerId: input.providerId, amount, usd: num(input.usd) };
  });
}

/** 请求成功：把预留转成实际消耗，并按真实费用修正 USD（Apify 平台回报的 usageTotalUsd） */
export async function settleReservation(id: string, actual: { usd?: number; amount?: number } = {}) {
  if (!id) return;
  const set: Record<string, unknown> = { kind: "consume" };
  if (typeof actual.usd === "number" && Number.isFinite(actual.usd)) set.usd = Math.max(0, actual.usd);
  if (typeof actual.amount === "number" && Number.isFinite(actual.amount)) set.amount = Math.max(0, actual.amount);
  await asSystem((tx) => tx.update(schema.apiUsageLedger).set(set).where(eq(schema.apiUsageLedger.id, id)));
}

/** 明确没扣费（鉴权失败、参数被拒、启动前就被拒）：冲正成 0，并留一行负数便于对账 */
export async function refundReservation(id: string, reason = "") {
  if (!id) return;
  await asSystem(async (tx) => {
    const [row] = await tx.select().from(schema.apiUsageLedger).where(eq(schema.apiUsageLedger.id, id)).limit(1);
    if (!row || row.kind === "refund") return;
    if (row.kind === "consume") return; // 已结算的不回滚，避免把真实花费抹掉
    await tx.insert(schema.apiUsageLedger).values({
      id: crypto.randomUUID(),
      accountId: row.accountId,
      providerId: row.providerId,
      tenantId: row.tenantId,
      campaignId: row.campaignId,
      stepId: row.stepId,
      requestId: row.requestId,
      kind: "refund",
      unit: row.unit,
      amount: -row.amount,
      usd: -row.usd,
      note: reason.slice(0, 300),
      createdAt: new Date(),
    });
    await tx.update(schema.apiUsageLedger).set({ kind: "refund", note: `已冲正：${reason}`.slice(0, 300) }).where(eq(schema.apiUsageLedger.id, id));
  });
}

/** 手工调整（管理员对账用）：正数补记、负数冲减 */
export async function adjustSpend(input: { providerId: string; amount: number; usd?: number; note: string; accountId?: string }) {
  await asSystem((tx) =>
    tx.insert(schema.apiUsageLedger).values({
      id: crypto.randomUUID(),
      accountId: input.accountId ?? "",
      providerId: input.providerId,
      kind: "adjust",
      unit: "usd",
      amount: num(input.amount),
      usd: num(input.usd ?? input.amount),
      note: input.note.slice(0, 300),
      createdAt: new Date(),
    }),
  );
}

/**
 * 直接记一笔已发生的消耗（搜索层同步调用用）。
 *
 * 与 reserve/settle 的区别：搜索层是「一次调用就知道花多少」，不需要预占；
 * 需要先预留预算的调用（如按批次的付费查询）会传 `skipLedger`，避免同一笔钱记两次。
 */
export async function recordUsage(input: {
  providerId: string;
  accountId?: string;
  tenantId?: string;
  campaignId?: string;
  stepId?: string;
  requestId?: string;
  units: number;
  usd?: number;
  unit?: string;
  note?: string;
}) {
  const units = num(input.units);
  const usd = num(input.usd);
  if (units === 0 && usd === 0) return;
  await asSystem((tx) =>
    tx.insert(schema.apiUsageLedger).values({
      id: crypto.randomUUID(),
      accountId: input.accountId ?? "",
      providerId: input.providerId,
      tenantId: input.tenantId ?? "",
      campaignId: input.campaignId ?? "",
      stepId: input.stepId ?? "",
      requestId: input.requestId ?? "",
      kind: "consume",
      unit: input.unit ?? "request",
      amount: units,
      usd,
      note: (input.note ?? "").slice(0, 300),
      createdAt: new Date(),
    }),
  );
}

/** 批量冲正（鉴权失败、整批没真正扣费时） */
export async function refundReservations(list: Reservation[], reason: string) {
  for (const r of list) await refundReservation(r.id, reason);
}

/** 把预留按成功条数结算：成功一次就 consume，其余冲正 */
export async function settleReservations(list: Reservation[], used: number, reason = "未实际发起") {
  const n = Math.max(0, Math.min(list.length, Math.floor(used)));
  for (let i = 0; i < list.length; i++) {
    if (i < n) await settleReservation(list[i]!.id);
    else await refundReservation(list[i]!.id, reason);
  }
}

/* ---------------- 账户级预算（Apify / Exa 这类按 USD 计费的） ---------------- */

export type AccountBudgetState = { dayUsed: number; monthUsed: number; dayLeft: number; monthLeft: number; ok: boolean };

/** 账户当天/本月花费与剩余预算。预算为 null 表示不限。 */
export async function accountBudget(account: {
  id: string;
  providerId: string;
  monthlyBudgetUsd: number | null;
  dailyBudgetUsd: number | null;
}): Promise<AccountBudgetState> {
  const now = new Date();
  const [day, month] = await Promise.all([
    ledgerSpend({ providerId: account.providerId, since: todayStart(now), accountId: account.id }),
    ledgerSpend({ providerId: account.providerId, since: monthStart(now), accountId: account.id }),
  ]);
  const dayLeft = account.dailyBudgetUsd == null ? Infinity : Math.max(0, account.dailyBudgetUsd - day.usd);
  const monthLeft = account.monthlyBudgetUsd == null ? Infinity : Math.max(0, account.monthlyBudgetUsd - month.usd);
  return {
    dayUsed: day.usd,
    monthUsed: month.usd,
    dayLeft,
    monthLeft,
    ok: dayLeft > 0 && monthLeft > 0,
  };
}
