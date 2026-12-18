/**
 * 账户管理（AccountManager）。
 *
 * 核心规则（PRD 第三章）：
 * - 一个 API Key = 一个独立账户，一个账户只配一个当前有效 Key；
 * - 同供应商下两个 Key 指纹相同 → 视为同一账户，拒绝重复添加（不重复计算额度）；
 * - 密钥加密保存，接口只返回末四位；
 * - 新增 / 暂停 / 恢复 / 删除**立即生效**，不重启服务，不影响正在跑的 Campaign；
 * - 删除凭据不删账本与调用记录。
 */
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";
import { log } from "@/lib/logger";
import { ensureProviders, needsKey, providerLabel, providerOf } from "./providers";
import { keyFingerprint, openApiKey, sealApiKey } from "./vault";
import { verifyCredential, type VerifyResult } from "./verify";
import { raiseAlert, resolveAccountAlerts, resolveProviderAlerts } from "./alerts";

export type AccountRow = typeof schema.apiProviderAccounts.$inferSelect;
/** 第一次鉴权失败只冷却这么久（不给账户判死刑）；到点自动回到候选，再失败才隔离 */
const AUTH_COOLDOWN_MS = 15 * 60_000;
export type AccountStatus = "active" | "paused" | "quota_exhausted" | "insufficient_balance" | "auth_failed" | "cooldown" | "unverified";

export const ACCOUNT_STATUS_TEXT: Record<string, string> = {
  active: "可用",
  paused: "已暂停",
  quota_exhausted: "额度耗尽",
  insufficient_balance: "余额不足",
  auth_failed: "密钥失效",
  cooldown: "限流冷却",
  unverified: "待验证",
};

export const ACCOUNT_STATUS_TONE: Record<string, "green" | "amber" | "red" | "neutral"> = {
  active: "green",
  paused: "neutral",
  unverified: "amber",
  cooldown: "amber",
  quota_exhausted: "red",
  insufficient_balance: "red",
  auth_failed: "red",
};

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

export type AccountInput = {
  providerId: string;
  name: string;
  apiKey?: string;
  externalAccountId?: string;
  quotaGroup?: string;
  unitCostUsd?: number | null;
  allowedOperations?: string[];
  priority?: number;
  plan?: string;
  monthlyBudgetUsd?: number | null;
  dailyBudgetUsd?: number | null;
  notes?: string;
  ownerScope?: "platform" | "tenant";
  tenantId?: string;
  maxConcurrency?: number;
  memoryMb?: number;
  quotaTotal?: number | null;
  quotaUsed?: number;
  quotaUnit?: string;
  /** false = 不立即验证（只保存） */
  verifyNow?: boolean;
};

/** 列表：带密钥末四位提示，绝不返回密文或原文 */
export async function listAccounts(providerId?: string) {
  const rows = await asSystem((tx) =>
    tx
      .select({
        account: schema.apiProviderAccounts,
        hint: schema.apiCredentials.hint,
        hasKey: schema.apiCredentials.id,
      })
      .from(schema.apiProviderAccounts)
      .leftJoin(schema.apiCredentials, eq(schema.apiCredentials.accountId, schema.apiProviderAccounts.id))
      .where(providerId ? eq(schema.apiProviderAccounts.providerId, providerId) : undefined)
      .orderBy(asc(schema.apiProviderAccounts.providerId), asc(schema.apiProviderAccounts.priority)),
  );
  return rows.map(({ account, hint, hasKey }) => ({ ...account, keyHint: hint ?? "", hasKey: Boolean(hasKey) }));
}

export async function getAccount(id: string) {
  const [row] = await asSystem((tx) => tx.select().from(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.id, id)).limit(1));
  return row;
}

/** 调度用：账户 + 解密后的密钥。只在服务端调用，调用方不得把 key 透出到响应或日志 */
export async function getAccountWithKey(id: string): Promise<{ account: AccountRow; key: string } | null> {
  const rows = await asSystem((tx) =>
    tx
      .select({ account: schema.apiProviderAccounts, cipher: schema.apiCredentials.cipher })
      .from(schema.apiProviderAccounts)
      .leftJoin(schema.apiCredentials, eq(schema.apiCredentials.accountId, schema.apiProviderAccounts.id))
      .where(eq(schema.apiProviderAccounts.id, id))
      .limit(1),
  );
  const row = rows[0];
  if (!row) return null;
  return { account: row.account, key: openApiKey(row.cipher ?? "") };
}

/**
 * 新增账户。
 * 顺序：校验字段 → 查重（指纹）→ 验证（可跳过）→ 加密保存 → 初始化额度 → 解除“全部耗尽”告警。
 */
export async function createAccount(input: AccountInput): Promise<{ id: string; verify: VerifyResult | null }> {
  const providerId = String(input.providerId || "").trim();
  // 账户表对 api_providers 有外键：老库刚升级、还没人访问过管理中心时这七行可能还不存在。
  // 不做这一步，「添加第一个 Key」会直接 500（外键约束），而不是给出可读的错误。
  await ensureProviders();
  const def = providerOf(providerId);
  if (!def) throw fail(400, `未知的供应商：${providerId || "(空)"}`);
  const name = String(input.name || "").trim();
  if (!name) throw fail(400, "账户名称必填，例如 Exa-A");
  if (name.length > 60) throw fail(400, "账户名称不超过 60 个字");
  const key = String(input.apiKey ?? "").trim();
  if (needsKey(providerId) && !key) throw fail(400, `${def.label} 需要填写 API Key`);
  if (!needsKey(providerId) && key) throw fail(400, `${def.label} 不需要密钥；实例/配置请在该供应商页面维护`);

  const ownerScope = input.ownerScope === "tenant" ? "tenant" : "platform";
  const tenantId = ownerScope === "tenant" ? String(input.tenantId || "").trim() : "";
  if (ownerScope === "tenant" && !tenantId) throw fail(400, "租户私有账户必须指定租户");

  const fingerprint = key ? keyFingerprint(key) : "";
  if (fingerprint) {
    const dup = await asSystem((tx) =>
      tx
        .select({ id: schema.apiProviderAccounts.id, name: schema.apiProviderAccounts.name })
        .from(schema.apiProviderAccounts)
        .where(and(eq(schema.apiProviderAccounts.providerId, providerId), eq(schema.apiProviderAccounts.accountFingerprint, fingerprint)))
        .limit(1),
    );
    if (dup.length) {
      throw fail(409, `这把 Key 与已接入的「${dup[0]!.name}」是同一个 ${def.label} 账户，不能作为第二个独立账户重复添加（额度会算重）`);
    }
  }

  const verifyNow = input.verifyNow !== false;
  const verify = verifyNow && key ? await verifyCredential({ providerId, key, externalAccountId: input.externalAccountId }) : null;
  const status: AccountStatus = verify
    ? verify.ok
      ? verify.confirmed
        ? (verify.quota?.total != null && verify.quota.total <= (verify.quota.used ?? 0) ? "quota_exhausted" : "active")
        : "unverified"
      : verify.confirmed
        ? "auth_failed"
        : "unverified"
    : "unverified";

  const id = crypto.randomUUID();
  const now = new Date();
  const quotaTotal = verify?.quota?.total ?? input.quotaTotal ?? null;
  const quotaUsed = verify?.quota?.used ?? input.quotaUsed ?? undefined;

  await asSystem(async (tx) => {
    await tx.insert(schema.apiProviderAccounts).values({
      id,
      providerId,
      ownerScope,
      tenantId,
      name,
      externalAccountId: String(verify?.externalAccountId || input.externalAccountId || "").slice(0, 120),
      quotaGroup: String(input.quotaGroup || "").trim().slice(0, 120),
      unitCostUsd: numberOrNull(input.unitCostUsd),
      allowedOperations: JSON.stringify(input.allowedOperations || []),
      accountFingerprint: fingerprint,
      priority: Number.isFinite(Number(input.priority)) ? Math.max(0, Math.floor(Number(input.priority))) : 100,
      status,
      health: status === "active" ? "healthy" : "degraded",
      plan: String(verify?.plan || input.plan || "").slice(0, 40),
      monthlyBudgetUsd: numberOrNull(input.monthlyBudgetUsd),
      dailyBudgetUsd: numberOrNull(input.dailyBudgetUsd),
      quotaTotal,
      quotaUsed: quotaUsed ?? 0,
      quotaUnit: input.quotaUnit || verify?.quota?.unit || def.unit,
      quotaSource: verify?.quota?.source ?? (input.quotaTotal != null ? "manual" : "unknown"),
      quotaPeriodStart: now,
      quotaResetAt: verify?.resetAt ?? null,
      quotaSyncedAt: verify?.confirmed ? now : null,
      maxConcurrency: Math.max(0, Math.floor(Number(input.maxConcurrency) || 0)),
      memoryMb: Math.max(0, Math.floor(Number(input.memoryMb) || 0)),
      lastSuccessAt: verify?.confirmed ? now : null,
      lastFailureAt: verify && !verify.ok && verify.confirmed ? now : null,
      lastError: verify && !verify.ok ? verify.detail.slice(0, 300) : "",
      notes: String(input.notes || "").slice(0, 500),
      createdAt: now,
      updatedAt: now,
    });
    if (key) {
      const sealed = sealApiKey(key);
      await tx.insert(schema.apiCredentials).values({
        id: crypto.randomUUID(),
        accountId: id,
        cipher: sealed.cipher,
        hint: sealed.hint,
        createdAt: now,
      });
    }
    if (quotaTotal != null || quotaUsed != null) {
      await tx.insert(schema.apiQuotaSnapshots).values({
        id: crypto.randomUUID(),
        accountId: id,
        source: verify?.quota?.source ?? "manual",
        quotaTotal,
        quotaUsed: quotaUsed ?? 0,
        quotaUnit: input.quotaUnit || def.unit,
        resetAt: verify?.resetAt ?? null,
        createdAt: now,
      });
    }
  });

  // 新账户可用 → 解除「该供应商全部账户耗尽」，等待中的任务下一轮自动恢复
  if (status === "active" || status === "unverified") await resolveProviderAlerts(providerId);
  await resolveAccountAlerts(providerId, id).catch(() => 0);
  log.info("api account added", { provider: providerId, name, status, confirmed: verify?.confirmed ?? false });
  return { id, verify };
}

function numberOrNull(v: number | null | undefined) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export async function updateAccount(
  id: string,
  patch: {
    name?: string;
    priority?: number;
    plan?: string;
    monthlyBudgetUsd?: number | null;
    dailyBudgetUsd?: number | null;
    notes?: string;
    externalAccountId?: string;
    quotaGroup?: string;
    unitCostUsd?: number | null;
    allowedOperations?: string[];
    maxConcurrency?: number;
    memoryMb?: number;
    quotaTotal?: number | null;
    quotaResetAt?: Date | null;
    status?: AccountStatus;
  },
) {
  const account = await getAccount(id);
  if (!account) throw fail(404, "账户不存在或已删除");
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (typeof patch.name === "string" && patch.name.trim()) set.name = patch.name.trim().slice(0, 60);
  if (patch.priority != null && Number.isFinite(Number(patch.priority))) set.priority = Math.max(0, Math.floor(Number(patch.priority)));
  if (typeof patch.plan === "string") set.plan = patch.plan.slice(0, 40);
  if (patch.monthlyBudgetUsd !== undefined) set.monthlyBudgetUsd = numberOrNull(patch.monthlyBudgetUsd);
  if (patch.dailyBudgetUsd !== undefined) set.dailyBudgetUsd = numberOrNull(patch.dailyBudgetUsd);
  if (typeof patch.notes === "string") set.notes = patch.notes.slice(0, 500);
  if (typeof patch.externalAccountId === "string") set.externalAccountId = patch.externalAccountId.slice(0, 120);
  if (typeof patch.quotaGroup === "string") set.quotaGroup = patch.quotaGroup.trim().slice(0, 120);
  if (patch.unitCostUsd !== undefined) set.unitCostUsd = numberOrNull(patch.unitCostUsd);
  if (patch.allowedOperations !== undefined) set.allowedOperations = JSON.stringify(patch.allowedOperations);
  if (patch.maxConcurrency != null) set.maxConcurrency = Math.max(0, Math.floor(Number(patch.maxConcurrency) || 0));
  if (patch.memoryMb != null) set.memoryMb = Math.max(0, Math.floor(Number(patch.memoryMb) || 0));
  if (patch.quotaTotal !== undefined) set.quotaTotal = numberOrNull(patch.quotaTotal);
  if (patch.quotaResetAt !== undefined) set.quotaResetAt = patch.quotaResetAt;
  if (patch.status) set.status = patch.status;
  // 管理员手动恢复：清掉上次失败原因，健康度回到正常；真正是否可用由下一次调用证明
  if (patch.status === "active") {
    set.health = "healthy";
    set.lastError = "";
    set.cooldownUntil = null;
  }
  await asSystem(async (tx) => {
    await tx.update(schema.apiProviderAccounts).set(set).where(eq(schema.apiProviderAccounts.id, id));
    if (patch.status === "active") await tx.delete(schema.apiAccountBlocks).where(eq(schema.apiAccountBlocks.accountId, id));
  });
  if (patch.status === "active") {
    await resolveAccountAlerts(account.providerId, id);
    await resolveProviderAlerts(account.providerId);
  }
}

/** 暂停 / 恢复：只影响新请求，已经发出的请求不强制中断 */
export async function setAccountStatus(id: string, status: "active" | "paused") {
  await updateAccount(id, { status });
}

/** 更换密钥：重新验指纹、重新加密；旧密钥立即不再参与调度 */
export async function rotateKey(id: string, rawKey: string, opts: { verifyNow?: boolean } = {}) {
  const account = await getAccount(id);
  if (!account) throw fail(404, "账户不存在或已删除");
  const key = String(rawKey || "").trim();
  if (!key) throw fail(400, "新 API Key 不能为空");
  const fingerprint = keyFingerprint(key);
  const dup = await asSystem((tx) =>
    tx
      .select({ id: schema.apiProviderAccounts.id, name: schema.apiProviderAccounts.name })
      .from(schema.apiProviderAccounts)
      .where(
        and(
          eq(schema.apiProviderAccounts.providerId, account.providerId),
          eq(schema.apiProviderAccounts.accountFingerprint, fingerprint),
          ne(schema.apiProviderAccounts.id, id),
        ),
      )
      .limit(1),
  );
  if (dup.length) throw fail(409, `这把 Key 与「${dup[0]!.name}」是同一个 ${providerLabel(account.providerId)} 账户，不能重复接入`);

  const verify = opts.verifyNow === false ? null : await verifyCredential({ providerId: account.providerId, key, externalAccountId: account.externalAccountId });
  const sealed = sealApiKey(key);
  const now = new Date();
  await asSystem(async (tx) => {
    await tx
      .update(schema.apiCredentials)
      .set({ cipher: sealed.cipher, hint: sealed.hint, rotatedAt: now })
      .where(eq(schema.apiCredentials.accountId, id));
    await tx
      .update(schema.apiProviderAccounts)
      .set({
        accountFingerprint: fingerprint,
        status: verify ? (verify.ok ? (verify.confirmed ? (verify.quota?.total != null && verify.quota.total <= (verify.quota.used ?? 0) ? "quota_exhausted" : "active") : "unverified") : verify.confirmed ? "auth_failed" : "unverified") : "unverified",
        ...(verify?.quota?.total != null ? { quotaTotal: verify.quota.total, quotaUsed: verify.quota.used ?? 0, quotaUnit: verify.quota.unit, quotaSource: verify.quota.source, quotaSyncedAt: now } : {}),
        ...(verify?.externalAccountId ? { externalAccountId: verify.externalAccountId } : {}),
        health: "healthy",
        lastError: verify && !verify.ok ? verify.detail.slice(0, 300) : "",
        updatedAt: now,
      })
      .where(eq(schema.apiProviderAccounts.id, id));
    await tx.delete(schema.apiAccountBlocks).where(eq(schema.apiAccountBlocks.accountId, id));
  });
  return verify;
}

/** 删除账户：凭据级联删除，账本/调用记录保留（引用的是账户 id 字符串，不带密钥） */
export async function deleteAccount(id: string) {
  const account = await getAccount(id);
  if (!account) throw fail(404, "账户不存在或已删除");
  await asSystem((tx) => tx.delete(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.id, id)));
  log.info("api account deleted", { provider: account.providerId, name: account.name });
}

/** 手动验证（不产生计费请求；只在供应商提供免费接口时能确认） */
export async function verifyAccount(id: string) {
  const row = await getAccountWithKey(id);
  if (!row) throw fail(404, "账户不存在或已删除");
  if (!needsKey(row.account.providerId)) return { ok: true, confirmed: true, detail: "自建爬虫不需要密钥" } satisfies VerifyResult;
  if (!row.key) throw fail(400, "这个账户没有可用的密钥（可能已被删除），请先更换 Key");
  const result = await verifyCredential({
    providerId: row.account.providerId,
    key: row.key,
    externalAccountId: row.account.externalAccountId,
  });
  const now = new Date();
  const before = row.account;
  const knownQuota = result.quota?.total != null;
  const enough = knownQuota && result.quota!.total! > (result.quota!.used ?? 0);
  const wasExhausted = ["quota_exhausted", "insufficient_balance"].includes(before.status);
  const status = before.status === "paused" ? "paused" : !result.confirmed ? before.status
    : !result.ok ? "auth_failed" : knownQuota ? (enough ? "active" : "quota_exhausted")
    : wasExhausted ? before.status : "active";
  const changed = await asSystem(async (tx) => {
    const updated = await tx.update(schema.apiProviderAccounts).set({
      status, health: status === "active" ? "healthy" : status === "quota_exhausted" ? "down" : before.health,
      quotaTotal: result.quota?.total ?? before.quotaTotal,
      quotaUsed: knownQuota ? result.quota?.used ?? 0 : before.quotaUsed,
      quotaUnit: result.quota?.unit || before.quotaUnit,
      quotaSource: knownQuota ? result.quota!.source : before.quotaSource,
      quotaSyncedAt: knownQuota ? now : before.quotaSyncedAt,
      quotaResetAt: result.resetAt ?? before.quotaResetAt,
      externalAccountId: result.externalAccountId || before.externalAccountId,
      lastSuccessAt: result.confirmed && result.ok ? now : before.lastSuccessAt,
      lastFailureAt: result.confirmed && !result.ok ? now : before.lastFailureAt,
      lastError: result.ok && status === "active" ? "" : !result.ok ? result.detail.slice(0, 300) : before.lastError,
      cooldownUntil: status === "active" ? null : before.cooldownUntil,
      updatedAt: now,
    }).where(and(eq(schema.apiProviderAccounts.id, id), eq(schema.apiProviderAccounts.updatedAt, before.updatedAt),
      eq(schema.apiProviderAccounts.accountFingerprint, before.accountFingerprint))).returning({ id: schema.apiProviderAccounts.id });
    if (!updated.length) return false; // 校验期间换 Key、暂停或有较新的结果：旧结果不覆盖。
    if (knownQuota) await tx.insert(schema.apiQuotaSnapshots).values({
      id: crypto.randomUUID(), accountId: id, source: result.quota!.source,
      quotaTotal: result.quota!.total!, quotaUsed: result.quota!.used ?? 0,
      quotaUnit: result.quota!.unit, resetAt: result.resetAt ?? null, createdAt: now,
    });
    return true;
  });
  if (changed && status === "active") {
    await resolveAccountAlerts(before.providerId, id);
    await resolveProviderAlerts(before.providerId);
  }
  return result;
}

/**
 * 记录一次调用的结果，并按结果推进账户状态。
 * 这里只做「账户视角」的判断；是否切换、是否兜底由 scheduler 决定。
 */
export async function reportAccountOutcome(
  account: { id: string; providerId: string; name: string; fingerprint?: string },
  outcome: { ok: boolean; kind?: string; httpStatus?: number; message?: string; retryAfterMs?: number; resultCount?: number; free?: boolean },
) {
  const guard = and(eq(schema.apiProviderAccounts.id, account.id), ne(schema.apiProviderAccounts.status, "paused"),
    ...(account.fingerprint ? [eq(schema.apiProviderAccounts.accountFingerprint, account.fingerprint)] : []));
  const now = new Date();
  const kind = outcome.kind ?? "";
  const base = { updatedAt: now };

  if (outcome.ok) {
    if (outcome.free) {
      await asSystem((tx) => tx.update(schema.apiProviderAccounts).set({ updatedAt: now, lastSuccessAt: now })
        .where(guard));
      return; // 免费接口成功不能证明收费额度已恢复。
    }
    await asSystem((tx) =>
      tx
        .update(schema.apiProviderAccounts)
        .set({ ...base, status: "active", health: "healthy", lastSuccessAt: now, lastError: "", cooldownUntil: null })
        .where(guard),
    );
    await resolveAccountAlerts(account.providerId, account.id);
    await resolveProviderAlerts(account.providerId);
    return;
  }

  // 明确未扣费 / 账户本身的问题：改状态 + 告警
  if (kind === "quota" || kind === "insufficient_funds") {
    await asSystem((tx) =>
      tx
        .update(schema.apiProviderAccounts)
        .set({ ...base, status: kind === "quota" ? "quota_exhausted" : "insufficient_balance", health: "down", lastFailureAt: now, lastError: (outcome.message ?? "").slice(0, 300) })
        .where(guard),
    );
    await raiseAlert({
      code: "account_exhausted",
      level: 3,
      providerId: account.providerId,
      accountId: account.id,
      title: `${providerLabel(account.providerId)} 账户「${account.name}」额度已耗尽`,
      detail: `${outcome.message ?? "供应商返回额度不足"}。系统已停止向该账户发起新的收费请求，正在尝试同供应商其它账户。`,
    });
    return;
  }
  if (kind === "auth") {
    /**
     * 一次 401/403 就永久隔离的代价太大：`auth_failed` 不参与调度，而 auto-verify 又故意不碰它
     * （注释写的「要人换 Key」）—— 于是一次误判 = 这个账户直到有人手动点「验证」都回不来。
     * 2026-11-22 实际发生过：备用号因为一次「跨账户读 run」的 403 被标成 auth_failed，Key 一直是好的，
     * 躺了一整天，主账号顶不住时想切也切不过去。
     *
     * 所以分两步：第一次只冷却 15 分钟（`cooldown`，到点自动回到候选），同一账户**连续**第二次
     * 鉴权失败才隔离。中间只要成功一次（成功分支会清空 lastError），计数自然归零。
     */
    const [prior] = await asSystem((tx) =>
      tx
        .select({ lastError: schema.apiProviderAccounts.lastError })
        .from(schema.apiProviderAccounts)
        .where(guard)
        .limit(1),
    );
    const secondStrike = /^鉴权失败第1次/.test(prior?.lastError ?? "");
    const detail = (outcome.message ?? "鉴权失败").slice(0, 220);

    if (!secondStrike) {
      const until = new Date(now.getTime() + AUTH_COOLDOWN_MS);
      await asSystem((tx) =>
        tx
          .update(schema.apiProviderAccounts)
          .set({
            ...base,
            status: "cooldown",
            health: "degraded",
            lastFailureAt: now,
            cooldownUntil: until,
            lastError: `鉴权失败第1次（${detail}）。先冷却 ${Math.round(AUTH_COOLDOWN_MS / 60_000)} 分钟再试，连续第 2 次才隔离`,
          })
          .where(guard),
      );
      await raiseAlert({
        code: "auth_suspect",
        level: 2,
        providerId: account.providerId,
        accountId: account.id,
        title: `${providerLabel(account.providerId)} 账户「${account.name}」鉴权失败（第 1 次，已冷却）`,
        detail: `${detail}。已暂停派活 ${Math.round(AUTH_COOLDOWN_MS / 60_000)} 分钟；冷却结束后会再试一次，通了自动恢复，连续第 2 次失败才隔离。`,
      });
      return;
    }

    await asSystem((tx) =>
      tx
        .update(schema.apiProviderAccounts)
        .set({
          ...base,
          status: "auth_failed",
          health: "down",
          lastFailureAt: now,
          cooldownUntil: null,
          lastError: `鉴权失败第2次（${detail}）。该账户已隔离，不再参与调度；请更新 Key 或暂停该账户。`,
        })
        .where(guard),
    );
    await raiseAlert({
      code: "auth_failed",
      level: 3,
      providerId: account.providerId,
      accountId: account.id,
      title: `${providerLabel(account.providerId)} 账户「${account.name}」密钥失效或被限制`,
      detail: `${detail}。该账户已隔离，不再参与调度；请更新 Key 或暂停该账户。`,
    });
    return;
  }
  if (kind === "rate_limit") {
    // 瞬时限流不是额度问题：只做冷却，不改额度状态、不发严重告警
    const until = new Date(now.getTime() + Math.max(1_000, outcome.retryAfterMs ?? 60_000));
    await asSystem((tx) =>
      tx
        .update(schema.apiProviderAccounts)
        .set({ ...base, status: "cooldown", health: "degraded", cooldownUntil: until, lastError: (outcome.message ?? "限流").slice(0, 300) })
        .where(guard),
    );
    return;
  }
  // timeout / upstream / invalid_input：不改额度状态，只记健康度。
  // invalid_input 是我们自己的参数问题，不该把账户标坏、更不该换一家白花钱。
  if (kind === "timeout" || kind === "upstream") {
    await asSystem((tx) =>
      tx
        .update(schema.apiProviderAccounts)
        .set({ ...base, health: "degraded", lastFailureAt: now, lastError: (outcome.message ?? "服务暂时不可用").slice(0, 300) })
        .where(guard),
    );
  }
}

/** 供应商是否一个可用账户都没有（用于 4 级告警） */
export async function providerAccountHealth(providerId: string) {
  const rows = await asSystem((tx) =>
    tx
      .select({ status: schema.apiProviderAccounts.status, n: sql<number>`count(*)::int` })
      .from(schema.apiProviderAccounts)
      .where(eq(schema.apiProviderAccounts.providerId, providerId))
      .groupBy(schema.apiProviderAccounts.status),
  );
  const total = rows.reduce((n, r) => n + Number(r.n), 0);
  const active = rows.filter((r) => r.status === "active").reduce((n, r) => n + Number(r.n), 0);
  const unverified = rows.filter((r) => r.status === "unverified").reduce((n, r) => n + Number(r.n), 0);
  return { total, active, unverified, byStatus: Object.fromEntries(rows.map((r) => [r.status, Number(r.n)])) };
}
