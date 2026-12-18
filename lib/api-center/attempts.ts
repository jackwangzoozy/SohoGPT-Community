/**
 * 请求状态持久化（api_request_attempts）。
 *
 * 为什么单独一张表：原来「没查到结果」「额度用完」「参数写错」在业务侧都表现为「这一轮没进展」，
 * 于是下一 tick 又把整条付费链路重放一遍（审计结论 #3）。把每次尝试的状态落库之后：
 * - 有幂等键的请求不会重复计费；
 * - 业务侧能区分「真的没有」和「服务坏了」；
 * - 监控页能回答「今天失败了几次、失败在哪一类」。
 */
import { and, eq, gte, sql } from "drizzle-orm";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";

export type AttemptStatus =
  | "pending"
  | "running"
  | "success"
  | "empty"
  | "retry_wait"
  | "quota_exhausted"
  | "auth_failed"
  | "invalid_input"
  | "terminal_error"
  | "unknown";

/**
 * 「请求通了、拿到了结果」的状态。
 *
 * 运行期真正写进库的是 `success`（见 `statusForKind`）。`ok` 是早期读侧代码自己发明的字面量：
 * 表上有 CHECK 约束 `api_attempt_status`（`drizzle/0051_api_center.sql:135`），`ok` 根本写不进去，
 * 所以库里从来没有过 `ok` 行。保留它只是为了让读取侧对任何历史/外部导入数据都不至于误判成失败。
 *
 * 改这里 = 改口径，必须同步 `AGENTS.md` 的口径表，并且只改这一处 —— 历史上正是
 * `console.ts` 自己写了一套 `new Set(["ok","empty"])`，才把 172 次成功全算成失败。
 */
export const OK_ATTEMPT_STATUSES = ["success", "ok"] as const;
/** 请求通了但没有结果：单列展示，不并进成功也不并进失败 */
export const EMPTY_ATTEMPT_STATUSES = ["empty"] as const;
/** 全部算「成功」的状态（成功率的分母里算成功） */
export const SUCCESS_ATTEMPT_STATUSES = [...OK_ATTEMPT_STATUSES, ...EMPTY_ATTEMPT_STATUSES] as const;

export function isSuccessfulAttempt(status: string): boolean {
  return (SUCCESS_ATTEMPT_STATUSES as readonly string[]).includes(status);
}
/** 「成功且有结果」（页面上的「成功」那一格） */
export function isOkAttempt(status: string): boolean {
  return (OK_ATTEMPT_STATUSES as readonly string[]).includes(status);
}
export function isEmptyAttempt(status: string): boolean {
  return (EMPTY_ATTEMPT_STATUSES as readonly string[]).includes(status);
}
export function isFailedAttempt(status: string): boolean {
  return !isSuccessfulAttempt(status);
}


export type AttemptInput = {
  providerId: string;
  accountId?: string;
  tenantId?: string;
  campaignId?: string;
  stepId?: string;
  status: AttemptStatus;
  errorKind?: string;
  httpStatus?: number;
  units?: number;
  costUsd?: number;
  resultCount?: number;
  ms?: number;
  /** 幂等键：同一次业务动作只应产生一次付费调用（如 `lookup|hunter|<leadId>|<date>`） */
  idempotencyKey?: string;
};

/** 把供应商错误类型翻成持久化状态（额度/鉴权/参数/服务故障不混在一起） */
export function statusForKind(kind: string, resultCount: number): AttemptStatus {
  if (resultCount > 0) return "success";
  switch (kind) {
    case "quota":
      return "quota_exhausted";
    case "auth":
      return "auth_failed";
    case "invalid_input":
      return "invalid_input";
    case "rate_limit":
      return "retry_wait";
    case "timeout":
    case "upstream":
      return "terminal_error";
    case "":
      return "empty";
    default:
      return "unknown";
  }
}

export async function recordAttempt(input: AttemptInput) {
  const now = new Date();
  await asSystem((tx) =>
    tx
      .insert(schema.apiRequestAttempts)
      .values({
        id: crypto.randomUUID(),
        idempotencyKey: (input.idempotencyKey ?? "").slice(0, 200),
        providerId: input.providerId,
        accountId: input.accountId ?? "",
        tenantId: input.tenantId ?? "",
        campaignId: input.campaignId ?? "",
        stepId: input.stepId ?? "",
        status: input.status,
        errorKind: (input.errorKind ?? "").slice(0, 40),
        httpStatus: input.httpStatus ?? 0,
        units: input.units ?? 0,
        costUsd: input.costUsd ?? 0,
        resultCount: input.resultCount ?? 0,
        ms: input.ms ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      /**
       * 这里**不能**写 `onConflictDoNothing({ target: idempotencyKey })`：
       * 表上没有 idempotency_key 的唯一索引，PG 会直接报 42P10
       * （"there is no unique or exclusion constraint matching the ON CONFLICT specification"），
       * 结果是每一笔调用记录都插入失败、监控表永远是空的（2026-11-29 实测）。
       * 无目标写法对没有任何唯一约束的表同样合法；真正的去重由 `alreadySucceeded()` 读取时判断。
       */
      .onConflictDoNothing(),
  );
}

/**
 * 这个幂等键在窗口内是否已经成功过。
 * 业务侧用它挡住「同一家公司同一天被重复扣费」——失败（含无结果）不算成功，仍允许按冷却重试。
 */
export async function alreadySucceeded(idempotencyKey: string, withinMs: number, now = new Date()) {
  if (!idempotencyKey) return false;
  const since = new Date(now.getTime() - Math.max(0, withinMs));
  const [row] = await asSystem((tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.apiRequestAttempts)
      .where(
        and(
          eq(schema.apiRequestAttempts.idempotencyKey, idempotencyKey),
          eq(schema.apiRequestAttempts.status, "success"),
          gte(schema.apiRequestAttempts.createdAt, since),
        ),
      ),
  );
  return Number(row?.n ?? 0) > 0;
}

/** 监控页：按供应商/状态统计最近窗口 */
export async function attemptStats(since: Date) {
  const rows = await asSystem((tx) =>
    tx
      .select({
        providerId: schema.apiRequestAttempts.providerId,
        status: schema.apiRequestAttempts.status,
        n: sql<number>`count(*)::int`,
        avgMs: sql<number>`coalesce(avg(${schema.apiRequestAttempts.ms}), 0)`,
        units: sql<number>`coalesce(sum(${schema.apiRequestAttempts.units}), 0)`,
        usd: sql<number>`coalesce(sum(${schema.apiRequestAttempts.costUsd}), 0)`,
      })
      .from(schema.apiRequestAttempts)
      .where(gte(schema.apiRequestAttempts.createdAt, since))
      .groupBy(schema.apiRequestAttempts.providerId, schema.apiRequestAttempts.status),
  );
  return rows.map((r) => ({ ...r, n: Number(r.n), avgMs: Number(r.avgMs), units: Number(r.units), usd: Number(r.usd) }));
}

export async function recentAttempts(limit = 50) {
  return asSystem((tx) => tx.select().from(schema.apiRequestAttempts).orderBy(sql`${schema.apiRequestAttempts.createdAt} desc`).limit(Math.min(200, limit)));
}
