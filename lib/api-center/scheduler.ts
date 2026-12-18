/**
 * 调度器（ApiScheduler）。
 *
 * 两层逻辑必须分开（PRD 4.4）：
 *   第一层：同供应商内部换账户 —— Exa-A → Exa-B → Exa-C
 *   第二层：业务原先就允许的跨平台兜底 —— 例如通用搜索 Tavily 全部不可用 → Exa
 * 这里只负责第一层，并告诉调用方「这一家还有没有账户可用」；第二层仍由 lib/search/index.ts 按业务路由走。
 *
 * 选择顺序（默认「优先级模式」）：
 *   排除：暂停 / 额度耗尽 / 余额不足 / 密钥失效 / 冷却未到 / 未验证 / 预算超限 / 额度已用满
 *   排序：priority 升序（同优先级按创建时间）
 *
 * 账户不可用时不是「整个供应商停掉」：同供应商还有别的合规账户就继续用下一个。
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";
import { log } from "@/lib/logger";
import { apifyToken, deepseekKeyOf, envKeyForProvider } from "./env-keys";
import { accountBudget, accountQuotaGroup, accountQuotaBalance } from "./quota";
import { getAccountWithKey, providerAccountHealth, reportAccountOutcome, type AccountRow } from "./accounts";
import { keyFingerprint } from "./vault";
import { raiseAlert, ALERT_LEVEL_TEXT } from "./alerts";
import { providerLabel } from "./providers";
import { apifyPerAccountConcurrency } from "./apify-concurrency";

export type AccountCandidate = {
  accountId: string;
  accountName: string;
  providerId: string;
  key: string;
  /** account = 数据库里的独立账户；env = 还没有账户时回落到环境变量（兼容旧部署） */
  source: "account" | "env";
  /** Cloudflare 这类需要「账户 ID + 令牌」两样的供应商，把账户 ID 一起带出来 */
  externalAccountId?: string;
  model?: string;
  unitCostUsd?: number | null;
};

export type PickOptions = {
  /** 租户过滤：平台共享账户 + 该租户私有账户 */
  tenantId?: string;
  /** 本次已经试过的账户，避免同一轮重复打同一个坏账户 */
  exclude?: string[];
  /** 允许「待验证」账户参与（管理员已明确授权） */
  allowUnverified?: boolean;
  operation?: string;
  units?: number;
  unit?: string;
  usd?: number;
  paid?: boolean;
  free?: boolean;
  ttlMs?: number;
  campaignId?: string;
};

const CANDIDATE_STATUSES = ["active", "cooldown", "unverified"];

/**
 * 降级提示的节流：同一个供应商 5 分钟最多记一条。
 * 缺表（迁移没跑）时每 tick 都会走到降级分支，不节流会把日志刷满，真正的问题反而看不见。
 */
const lastFallbackAt = new Map<string, number>();
function warnFallback(providerId: string, err: string) {
  const now = Date.now();
  if (now - (lastFallbackAt.get(providerId) ?? 0) < 5 * 60_000) return;
  lastFallbackAt.set(providerId, now);
  log.warn("[api-center] 账户表不可读，回落到环境变量", { provider: providerId, err });
}

function isCoolingDown(account: AccountRow, now: number) {
  return account.status === "cooldown" && account.cooldownUntil != null && account.cooldownUntil.getTime() > now;
}

/** 重置日期只认已保存的供应商/管理员依据，不猜月初。 */
export const quotaResetDue = (a: AccountRow, now = Date.now()) => ["quota_exhausted", "insufficient_balance"].includes(a.status)
  && a.quotaResetAt != null && a.quotaResetAt.getTime() <= now;

/**
 * 账户是否还能接活。
 * 额度口径：
 * - `quotaTotal` 有值且 `quotaUsed >= quotaTotal` → 视为用满（官方或人工设置的额度）；
 * - 预算口径：日/月预算只在配置了上限时才查账本（没配就不查，避免每个请求两次聚合查询）。
 */
async function canTake(account: AccountRow, now: number, businessProbe = false) {
  if (businessProbe && quotaResetDue(account, now) && !isCoolingDown(account, now)) return true;
  if (account.status === "paused" || account.status === "quota_exhausted" || account.status === "insufficient_balance" || account.status === "auth_failed") return false;
  if (isCoolingDown(account, now)) return false;
  if (account.quotaTotal != null && account.quotaTotal > 0 && account.quotaUsed >= account.quotaTotal - 1e-9) return false;
  if (account.dailyBudgetUsd != null || account.monthlyBudgetUsd != null) {
    const b = await accountBudget(account);
    if (!b.ok) return false;
  }
  return true;
}

/** 供应商的调度策略（provider 级），默认 priority */
async function policyOf(providerId: string) {
  const [row] = await asSystem((tx) =>
    tx.select({ policy: schema.apiProviders.schedulingPolicy }).from(schema.apiProviders).where(eq(schema.apiProviders.id, providerId)).limit(1),
  );
  return row?.policy ?? "priority";
}

/** 手工指定账户时读这个（scope=provider, scope_key=<providerId>） */
async function manualAccountId(providerId: string) {
  const [row] = await asSystem((tx) =>
    tx
      .select({ primary: schema.apiRoutingPolicies.primaryProvider })
      .from(schema.apiRoutingPolicies)
      .where(and(eq(schema.apiRoutingPolicies.scope, "provider"), eq(schema.apiRoutingPolicies.scopeKey, providerId)))
      .limit(1),
  );
  return row?.primary ?? "";
}

function sortByPolicy(list: AccountRow[], policy: string) {
  /**
   * 「已确认可用」永远排在「待验证」前面，但**待验证的也参与调度**。
   *
   * 为什么后者重要：Exa / Tavily 没有免费的账户查询接口，为验证发一次搜索就要花钱，
   * 所以它们的 Key 只能标成「待验证」。如果待验证一律不派活，管理员在后台加了 Exa Key
   * 等于什么也没发生（线上会一直说「搜索服务未配置」）——这违背 PRD 的「后台加 Key 立即生效」。
   * 让它参与调度，第一次调用的结果就是验证：通了就自动转 active，鉴权失败就自动转 auth_failed。
   */
  const byPriority = (a: AccountRow, b: AccountRow) =>
    (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) || a.priority - b.priority || a.createdAt.getTime() - b.createdAt.getTime();
  const copy = [...list];
  if (policy === "quota_first") {
    const left = (a: AccountRow) => (a.quotaTotal == null ? -Infinity : a.quotaTotal - a.quotaUsed);
    return copy.sort((a, b) => (left(b) === left(a) ? byPriority(a, b) : left(b) > left(a) ? 1 : -1));
  }
  if (policy === "round_robin") {
    return copy.sort((a, b) => (a.lastSuccessAt?.getTime() ?? 0) - (b.lastSuccessAt?.getTime() ?? 0) || byPriority(a, b));
  }
  if (policy === "cost_first") return copy.sort((a, b) => (a.unitCostUsd ?? Infinity) - (b.unitCostUsd ?? Infinity) || byPriority(a, b));
  // priority / rotate / cost_first / manual 都以优先级为准
  return copy.sort(byPriority);
}

/**
 * 取这个供应商当前可用的账户（已解密密钥），按策略排好序。
 * 没有数据库账户时，如果环境变量里配了 Key，返回一个 env 候选（兼容旧部署），
 * 这样升级当天不会因为「还没在后台加账户」而全线停摆。
 */
export async function accountCandidates(providerId: string, opts: PickOptions = {}): Promise<AccountCandidate[]> {
  const tenantId = opts.tenantId ?? "";
  let rows: AccountRow[] = [];
  try {
    rows = await asSystem((tx) =>
      tx
        .select()
        .from(schema.apiProviderAccounts)
        .where(
          and(
            eq(schema.apiProviderAccounts.providerId, providerId),
            inArray(schema.apiProviderAccounts.status, opts.free || opts.operation ? [...CANDIDATE_STATUSES, "quota_exhausted", "insufficient_balance"] : CANDIDATE_STATUSES),
            tenantId
              ? sql`(${schema.apiProviderAccounts.ownerScope} = 'platform' or ${schema.apiProviderAccounts.tenantId} = ${tenantId})`
              : sql`${schema.apiProviderAccounts.ownerScope} = 'platform'`,
          ),
        )
        .orderBy(asc(schema.apiProviderAccounts.priority), asc(schema.apiProviderAccounts.createdAt)),
    );
  } catch (e) {
    /**
     * 账户表读不到（迁移还没跑完 / 数据库暂时不可用）不等于「业务停摆」：
     * 这时候当作「一个数据库账户都没有」，直接回落到环境变量，找客户照常跑。
     * 否则「管理中心还没就绪」会把整条主流程一起拖死 —— 那是这个设计最不该付的代价。
     */
    warnFallback(providerId, String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160));
    const fallbackKey = envKeyForProvider(providerId);
    return fallbackKey ? [{ accountId: "", accountName: `${providerLabel(providerId)}（环境变量）`, providerId, key: fallbackKey, source: "env" }] : [];
  }
  const now = Date.now();
  const [provider] = await asSystem((tx) => tx.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, providerId)).limit(1));
  if (provider?.enabled === false) return [];
  const allowed: AccountRow[] = [];
  for (const row of rows) {
    if (opts.exclude?.includes(row.id)) continue;
    // 注意：`unverified` 不再被排除，理由见 sortByPolicy 的注释
    if (opts.free && !isCoolingDown(row, now)) { allowed.push(row); continue; }
    if (await canTake(row, now, Boolean(opts.operation))) allowed.push(row);
  }

  let ordered = sortByPolicy(allowed, await policyOf(providerId));
  if (provider?.schedulingPolicy === "quota_first") {
    const all = await asSystem((tx) => tx.select().from(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.providerId, providerId)));
    const remaining = new Map<string, number>();
    for (const a of ordered) {
      const key = accountQuotaGroup(a);
      if (!remaining.has(key)) remaining.set(key, (await accountQuotaBalance(all.filter((r) => accountQuotaGroup(r) === key))).remaining ?? -Infinity);
    }
    ordered.sort((a, b) => {
      const left = remaining.get(accountQuotaGroup(a))!, right = remaining.get(accountQuotaGroup(b))!;
      return left === right ? a.priority - b.priority : right > left ? 1 : -1;
    });
  }
  if (["rotate", "round_robin"].includes(provider?.schedulingPolicy || "")) {
    const claims = await asSystem((tx) => tx.select({ accountId: schema.apiAccountLeases.accountId, last: sql<Date>`max(${schema.apiAccountLeases.createdAt})` })
      .from(schema.apiAccountLeases).where(eq(schema.apiAccountLeases.providerId, providerId)).groupBy(schema.apiAccountLeases.accountId));
    const last = new Map(claims.map((c) => [c.accountId, new Date(c.last).getTime()]));
    ordered.sort((a, b) => (last.get(a.id) || 0) - (last.get(b.id) || 0) || a.priority - b.priority);
  }
  if ((await policyOf(providerId)) === "manual") {
    const pinned = await manualAccountId(providerId);
    if (pinned) ordered = ordered.filter((a) => a.id === pinned || a.name === pinned);
  }
  if (ordered.length) {
    const out: AccountCandidate[] = [];
    for (const row of ordered) {
      const withKey = await getAccountWithKey(row.id);
      if (!withKey?.key) continue;
      out.push({
        accountId: row.id,
        accountName: row.name,
        providerId,
        key: withKey.key,
        source: "account",
        externalAccountId: row.externalAccountId || "",
        model: undefined,
        unitCostUsd: row.unitCostUsd,
      });
    }
    return out;
  }

  // 没有任何可用账户：如果这个供应商有过账户，说明是「全都不可用」→ 4 级告警
  const health = await providerAccountHealth(providerId);
  if (health.total > 0) {
    await raiseAlert({
      code: "provider_exhausted",
      level: 4,
      providerId,
      title: `${providerLabel(providerId)} 全部可用账户均不可用`,
      detail:
        `当前 ${health.total} 个账户：可用 ${health.active}、待验证 ${health.unverified}。` +
        "系统已停止向该供应商发起新的收费请求，符合条件的任务已按原有规则切换备用供应商。" +
        `请点击「+ 添加 API Key」增加新的合法独立账户；新账户验证通过后会立即加入调度（无需重启）。`,
    });
  }
  const envKey = envKeyForProvider(providerId);
  if (envKey && !(await envKeyIsRegisteredAccount(providerId, envKey))) {
    return [{ accountId: "", accountName: `${providerLabel(providerId)}（环境变量）`, providerId, key: envKey, source: "env" }];
  }
  return [];
}

/**
 * 这把 Key 是否已经登记成某个账户（用 sha256 指纹比对，不需要解密）。
 *
 * 为什么需要：账户全部不可用时这里会回落到环境变量，但线上 `APIFY_API_TOKEN` 与「主账号」
 * 是同一把 Key（2026-11-22 实测指纹一致）。那样「兜底」= 拿刚被判死的同一张卡再撞一次，
 * 白打请求还掩盖了「真的没有账户可用」。判出来就别回落，让上层报到「所有账户都不可用」。
 */
export async function envKeyIsRegisteredAccount(providerId: string, key: string): Promise<boolean> {
  const fp = keyFingerprint(String(key || "").trim());
  if (!fp) return false;
  try {
    const rows = await asSystem((tx) =>
      tx
        .select({ id: schema.apiProviderAccounts.id })
        .from(schema.apiProviderAccounts)
        .where(and(eq(schema.apiProviderAccounts.providerId, providerId), eq(schema.apiProviderAccounts.accountFingerprint, fp)))
        .limit(1),
    );
    return rows.length > 0;
  } catch {
    // 查不出来就当没登记过：保持旧行为（回落环境变量），宁可多试一次也不要让采集停摆
    return false;
  }
}

/** 只问「这个供应商现在能不能派活」——不解密密钥，供业务侧的 readiness 判断使用 */
export async function providerReady(providerId: string, opts: PickOptions = {}) {
  const list = await accountCandidates(providerId, opts);
  return list.length > 0;
}

/**
 * 按 id 取一个账户的密钥，**不看 status / 冷却 / 配额**。
 *
 * 只给「读某次运行」这种请求用：平台上的 run 只有创建它的那个账户读得出来，
 * 拿别的账户去读会 403 `insufficient-permissions` —— 那不是密钥坏了，是账户不对。
 * 以前读 run 走的是 `accountCandidates`，账户一旦被标成额度不足就从候选里消失，
 * 这些 run 就再也读不到，每 10 秒重试一次、刷满错误日志，任务也永远收不了尾（2026-11-22）。
 */
export async function accountCandidateById(id: string): Promise<AccountCandidate | null> {
  if (!id) return null;
  try {
    const row = await asSystem((tx) =>
      tx.select().from(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.id, id)).limit(1),
    );
    const found = row[0];
    if (!found) return null;
    const withKey = await getAccountWithKey(found.id);
    if (!withKey?.key) return null;
    return {
      accountId: found.id,
      accountName: found.name,
      providerId: found.providerId,
      key: withKey.key,
      source: "account",
      externalAccountId: found.externalAccountId || "",
      model: undefined,
    };
  } catch {
    return null;
  }
}

/** 把结果回写到账户（env 候选不回写，也没有账户可标） */
export async function reportCandidate(
  cand: AccountCandidate,
  outcome: { ok: boolean; kind?: string; httpStatus?: number; message?: string; retryAfterMs?: number; resultCount?: number; free?: boolean },
) {
  if (cand.source !== "account" || !cand.accountId) return;
  await reportAccountOutcome({ id: cand.accountId, providerId: cand.providerId, name: cand.accountName, fingerprint: keyFingerprint(cand.key) }, outcome);
}

/**
 * 同一供应商内部换账户：依次尝试，直到成功或没有可用账户。
 * 参数类错误（invalid_input）**不再换账户**：同样的参数换谁都一样被拒，只会多花一份钱。
 */
export async function withProviderAccounts<T>(
  providerId: string,
  opts: PickOptions,
  run: (cand: AccountCandidate) => Promise<T>,
  judgment: (value: T) => { ok: boolean; kind?: string; message?: string },
): Promise<{ value: T | null; attempts: { accountName: string; kind: string; ok: boolean }[]; stoppedBy: string }> {
  const attempts: { accountName: string; kind: string; ok: boolean }[] = [];
  const pool = await import("./request-pool");
  const tried: string[] = [...(opts.exclude ?? [])];
  for (;;) {
    const lease = await pool.claimAccount(providerId, { ...opts, operation: opts.operation || "default", exclude: tried });
    if (!lease) return { value: null, attempts, stoppedBy: attempts.length ? attempts[attempts.length - 1]!.kind : "no_account" };
    const cand = lease.candidate;
    tried.push(cand.accountId);
    try {
      const value = await run(cand);
      const verdict = judgment(value);
      await pool.settleAccountLease(lease.id, verdict.ok ? {} : { amount: 0, usd: 0 });
      await reportCandidate(cand, { ok: verdict.ok, kind: verdict.kind, message: verdict.message });
      attempts.push({ accountName: cand.accountName, kind: verdict.kind ?? "", ok: verdict.ok });
      if (verdict.ok) return { value, attempts, stoppedBy: "" };
      if (verdict.kind === "invalid_input") return { value: null, attempts, stoppedBy: "invalid_input" };
    } catch (e) {
      const err = e as { kind?: string; code?: string; message?: string; retryAfterMs?: number; status?: number };
      const kind = String(err.kind ?? err.code ?? "upstream");
      await pool.failAccountLease(lease, e);
      attempts.push({ accountName: cand.accountName, kind, ok: false });
      log.warn("[api-center] 账户调用失败，尝试下一个", { provider: providerId, account: cand.accountName, kind });
      if (kind === "invalid_input") return { value: null, attempts, stoppedBy: kind };
    }
  }
}

/** Apify 专用：账户级并发核对（不能只看本地租户并发） */
export async function apifyAccountConcurrency(account: AccountRow) {
  const [row] = await asSystem((tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.actorRuns)
      .where(and(eq(schema.actorRuns.apiAccountId, account.id), inArray(schema.actorRuns.status, ["STARTING", "READY", "RUNNING"]))),
  );
  const running = Number(row?.n ?? 0);
  /**
   * 上限取 `min(人工配置, 内存与平台并发算出来的真实上限)`。
   * 早先有人按“每账户 5 个并发”给账户写了 5，但 16GB 内存只够 4 个 4GB 的 run，
   * 写 5 会让第 5 个被平台 402 拒掉（2026-12-04 现场）。人工配得更小则照样尊重。
   */
  const cap = Math.min(account.maxConcurrency > 0 ? account.maxConcurrency : Number.POSITIVE_INFINITY, apifyPerAccountConcurrency());
  return { running, cap, full: running >= cap };
}

export type ProviderState = {
  providerId: string;
  label: string;
  accounts: number;
  active: number;
  status: "healthy" | "quota_low" | "unverified" | "exhausted" | "down" | "unconfigured";
  text: string;
  level?: 1 | 2 | 3 | 4 | 5;
};

/**
 * 供应商级状态：给总览卡片和告警用（口径只在这里算一次）。
 *
 * **「待验证」算能用**：Exa / Tavily 没有免费的账户查询接口，为了验证发一次搜索要花钱，
 * 所以它们的账户只能标成 `unverified`。它们照样参与调度（见 `sortByPolicy` 的注释），
 * 第一次真实调用通了就自动转 `active`。
 * 如果这里只数 `active`，界面上就会把「刚在后台加好、还没被调用过」的账户报成
 * 「全部账户不可用」并亮红色 —— 那是把正常状态说成故障，会让人以为 Key 白加了。
 */
export async function providerState(providerId: string): Promise<ProviderState> {
  const health = await providerAccountHealth(providerId);
  const label = providerLabel(providerId);
  if (health.total === 0) {
    return { providerId, label, accounts: 0, active: 0, status: "unconfigured", text: envKeyForProvider(providerId) ? "使用环境变量密钥" : "未配置账户" };
  }
  const [low] = await asSystem((tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.apiProviderAccounts)
      .where(
        and(
          eq(schema.apiProviderAccounts.providerId, providerId),
          sql`${schema.apiProviderAccounts.quotaTotal} > 0`,
          sql`${schema.apiProviderAccounts.quotaUsed} >= ${schema.apiProviderAccounts.quotaTotal} * 0.8`,
        ),
      ),
  );
  const usable = health.active + health.unverified;
  if (usable === 0) {
    return { providerId, label, accounts: health.total, active: 0, status: "exhausted", text: "全部账户不可用", level: 4 };
  }
  if (health.active > 0 && Number(low?.n ?? 0) > 0) {
    return { providerId, label, accounts: health.total, active: health.active, status: "quota_low", text: "有账户额度偏低", level: 1 };
  }
  if (health.active === 0) {
    // 只有待验证账户：能用、但还没被真实调用确认过，给个提醒级而不是故障级
    return { providerId, label, accounts: health.total, active: 0, status: "unverified", text: "待验证（已参与调度）", level: 1 };
  }
  return { providerId, label, accounts: health.total, active: health.active, status: "healthy", text: "正常" };
}

export const ALERT_LEVEL_LABEL = ALERT_LEVEL_TEXT;

/** 测试 / 脚本用：Apify token 是否存在（不参与调度时的兜底判断） */
export const apifyConfigured = () => Boolean(apifyToken());
export const deepseekKey = () => deepseekKeyOf();
