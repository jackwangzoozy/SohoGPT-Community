/**
 * 告警中心。
 *
 * 三条硬规则：
 * 1. **同一个问题只留一条**：`dedupe_key` 唯一，重复触发只累加次数并刷新时间，
 *    不会因为每 10 秒一个 tick 就写出成百上千条一样的记录。
 * 2. **级别只升不降**：账户从「额度低」恶化到「额度耗尽」时，同一条告警的级别升到更高档，
 *    恢复后再整条标记 resolved，历史保留。
 * 3. **不同原因分开记**：额度耗尽、鉴权失效、限流、监控读不到，是四种不同的处置方式，
 *    不能合并成一句「服务异常」。
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";

export type AlertLevel = 1 | 2 | 3 | 4 | 5;
export type AlertCode =
  | "quota_low"
  | "quota_critical"
  | "account_exhausted"
  | "provider_exhausted"
  | "auth_failed"
  /** 第 1 次鉴权失败（已冷却 15 分钟，还没隔离）—— 和 auth_failed 分开，避免一次误判就当成密钥坏了 */
  | "auth_suspect"
  | "account_failed"
  | "monitor_unavailable"
  | "budget_exceeded"
  | "concurrency_full"
  | "invalid_input";

export const ALERT_LEVEL_TEXT: Record<number, string> = {
  1: "提醒",
  2: "警告",
  3: "严重",
  4: "紧急",
  5: "故障",
};

export const ALERT_LEVEL_TONE: Record<number, "neutral" | "amber" | "red"> = {
  1: "neutral",
  2: "amber",
  3: "amber",
  4: "red",
  5: "red",
};

/** 账户级告警的稳定键：同一账户同一原因只有一条 */
const accountKey = (code: AlertCode, providerId: string, accountId: string) => `${code}:${providerId}:${accountId}`;
const providerKey = (code: AlertCode, providerId: string) => `${code}:${providerId}`;

export type RaiseInput = {
  code: AlertCode;
  level: AlertLevel;
  title: string;
  detail?: string;
  providerId?: string;
  accountId?: string;
  campaignId?: string;
  /** 自定义去重键（默认按 code + provider + account 生成） */
  dedupeKey?: string;
};

/**
 * 触发（或刷新）一条告警。返回是否是**新**告警——调用方据此决定要不要写一条站内通知，
 * 避免同一问题每轮都通知一次。
 */
export async function raiseAlert(input: RaiseInput): Promise<{ dedupeKey: string; isNew: boolean }> {
  const providerId = input.providerId ?? "";
  const accountId = input.accountId ?? "";
  const dedupeKey =
    input.dedupeKey?.slice(0, 180) ||
    (accountId ? accountKey(input.code, providerId, accountId) : providerId ? providerKey(input.code, providerId) : `${input.code}:global`);
  const now = new Date();
  const existing = await asSystem((tx) =>
    tx.select({ id: schema.apiAlerts.id }).from(schema.apiAlerts).where(eq(schema.apiAlerts.dedupeKey, dedupeKey)).limit(1),
  );
  if (existing.length) {
    await asSystem((tx) =>
      tx
        .update(schema.apiAlerts)
        .set({
          lastSeenAt: now,
          occurrences: sql`${schema.apiAlerts.occurrences} + 1`,
          level: sql`greatest(${schema.apiAlerts.level}, ${input.level})`,
          status: "open",
          resolvedAt: null,
          title: input.title.slice(0, 200),
          detail: (input.detail ?? "").slice(0, 800),
        })
        .where(eq(schema.apiAlerts.dedupeKey, dedupeKey)),
    );
    return { dedupeKey, isNew: false };
  }
  await asSystem((tx) =>
    tx
      .insert(schema.apiAlerts)
      .values({
        id: crypto.randomUUID(),
        dedupeKey,
        providerId,
        accountId,
        level: input.level,
        code: input.code,
        title: input.title.slice(0, 200),
        detail: (input.detail ?? "").slice(0, 800),
        campaignId: input.campaignId ?? "",
        status: "open",
        occurrences: 1,
        firstSeenAt: now,
        lastSeenAt: now,
      })
      .onConflictDoNothing({ target: schema.apiAlerts.dedupeKey }),
  );
  return { dedupeKey, isNew: true };
}

/** 解除一条告警（问题真的恢复了才调，不要因为「这一轮没触发」就解除） */
export async function resolveAlert(dedupeKey: string) {
  const now = new Date();
  const rows = await asSystem((tx) =>
    tx
      .update(schema.apiAlerts)
      .set({ status: "resolved", resolvedAt: now })
      .where(and(eq(schema.apiAlerts.dedupeKey, dedupeKey), eq(schema.apiAlerts.status, "open")))
      .returning({ id: schema.apiAlerts.id }),
  );
  return rows.length > 0;
}

/** 账户恢复后解除它的账户级告警（额度耗尽 / 鉴权失效 / 预算超限） */
export async function resolveAccountAlerts(providerId: string, accountId: string) {
  const codes: AlertCode[] = ["account_exhausted", "account_failed", "auth_failed", "budget_exceeded", "quota_low", "quota_critical"];
  const keys = codes.map((c) => accountKey(c, providerId, accountId));
  const now = new Date();
  await asSystem((tx) =>
    tx
      .update(schema.apiAlerts)
      .set({ status: "resolved", resolvedAt: now })
      .where(and(eq(schema.apiAlerts.status, "open"), inArray(schema.apiAlerts.dedupeKey, keys))),
  );
}

/** 供应商又有可用账户了（例如管理员新加了一个 Key）：解除「全部账户耗尽」 */
export async function resolveProviderAlerts(providerId: string) {
  const keys = [providerKey("provider_exhausted", providerId)];
  const now = new Date();
  await asSystem((tx) =>
    tx
      .update(schema.apiAlerts)
      .set({ status: "resolved", resolvedAt: now })
      .where(and(eq(schema.apiAlerts.status, "open"), inArray(schema.apiAlerts.dedupeKey, keys))),
  );
}

export async function listAlerts(opts: { status?: "open" | "resolved" | "all"; limit?: number } = {}) {
  const status = opts.status ?? "open";
  return asSystem((tx) => {
    const q = tx.select().from(schema.apiAlerts).$dynamic().orderBy(desc(schema.apiAlerts.lastSeenAt)).limit(Math.min(200, opts.limit ?? 50));
    return status === "all" ? q : q.where(eq(schema.apiAlerts.status, status));
  });
}

export async function openAlertCount() {
  const [row] = await asSystem((tx) =>
    tx.select({ n: sql<number>`count(*)::int` }).from(schema.apiAlerts).where(eq(schema.apiAlerts.status, "open")),
  );
  return Number(row?.n ?? 0);
}

/** 导航栏角标：只数「严重及以上」（3–5 级），提醒/警告不打扰 */
export async function severeAlertCount() {
  const [row] = await asSystem((tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.apiAlerts)
      .where(and(eq(schema.apiAlerts.status, "open"), sql`${schema.apiAlerts.level} >= 3`)),
  );
  return Number(row?.n ?? 0);
}
