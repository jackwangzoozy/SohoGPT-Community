/**
 * 密钥验证（Provider verify）。
 *
 * 原则（PRD 3.4）：
 * - 优先用**免费**的账户/额度查询接口确认密钥与账户归属；
 * - 供应商没有可靠免费接口时，**不为了验证而启动收费请求**，直接存成「待验证」，
 *   由管理员手动授权测试；
 * - 验证失败要区分「密钥被拒」和「暂时连不上」——后者不能把账户标成失效。
 */
import { aiBase, tavilyBase } from "@/lib/env";
import { apifyBase } from "@/lib/env";

export type VerifyResult = {
  /** 密钥被供应商接受（能确认时） */
  ok: boolean;
  /** 是否真的问到了官方（false = 无法确认，账户标「待验证」） */
  confirmed: boolean;
  detail: string;
  plan?: string;
  externalAccountId?: string;
  quota?: { total?: number; used?: number; unit: string; source: "official" | "unknown" };
  resetAt?: Date;
};

const TIMEOUT_MS = 12_000;

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

async function getJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: unknown; text: string }> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

/** Hunter：GET /v2/account 免费，返回套餐与本月 credit 使用量 */

/** Apify：GET /v2/users/me + /v2/users/me/limits 都是免费接口，能拿到当月额度用了多少 */
async function verifyApify(key: string): Promise<VerifyResult> {
  const { status, body } = await getJson(`${apifyBase()}/users/me?token=${encodeURIComponent(key)}`, { Accept: "application/json" });
  if (status === 401 || status === 403) return { ok: false, confirmed: true, detail: "Apify 拒绝了这把令牌（401/403）" };
  if (status >= 500) return { ok: false, confirmed: false, detail: `Apify 暂时不可用（${status}），已保存为待验证` };
  const data = (body as { data?: Record<string, unknown> } | null)?.data ?? {};
  const user = (data.user ?? {}) as { username?: string; plan?: { id?: string; name?: string } };
  // 只查 /users/me 拿不到额度，后台「额度」列永远是 0/null，看着像账户已经空了 —— 而实际
  // 可能是 $2.54 / $10 用得很正常（2026-11-21 老板因为这个来问「为什么报额度不足」）。
  // /limits 免费，直接给出当月已用与上限，顺便把额度上限和重置于时间点填进后台。
  let quota: VerifyResult["quota"] = { unit: "usd", source: "official" };
  let resetAt: Date | undefined;
  let detail = "Apify 账户可访问";
  if (status === 200) {
    const lim = await getJson(`${apifyBase()}/users/me/limits?token=${encodeURIComponent(key)}`, { Accept: "application/json" }).catch(() => null);
    const d = (lim?.body as { data?: Record<string, unknown> } | null)?.data ?? {};
    const current = (d.current ?? {}) as { monthlyUsageUsd?: unknown };
    const limits = (d.limits ?? {}) as { maxMonthlyUsageUsd?: unknown };
    const used = num(current.monthlyUsageUsd);
    const total = num(limits.maxMonthlyUsageUsd);
    if (used != null || total != null) {
      quota = { total: total ?? undefined, used, unit: "usd", source: "official" };
      detail = `Apify 账户可访问（本月已用 ${used != null ? `$${used.toFixed(2)}` : "未知"} / 上限 ${total != null ? `$${total.toFixed(2)}` : "不限"}）`;
    }
    const cycle = (d.monthlyUsageCycle ?? {}) as { endAt?: unknown };
    const end = typeof cycle.endAt === "string" ? new Date(cycle.endAt) : null;
    if (end && !Number.isNaN(end.getTime())) resetAt = end;
  }
  return {
    ok: status === 200,
    confirmed: status === 200,
    detail: status === 200 ? detail : `Apify 返回 ${status}`,
    plan: String(user.plan?.name ?? user.plan?.id ?? ""),
    externalAccountId: String(user.username ?? ""),
    quota,
    resetAt,
  };
}

/** DeepSeek：GET /user/balance 免费，返回账户余额 */
async function verifyDeepSeek(key: string): Promise<VerifyResult> {
  const base = aiBase().replace(/\/+$/, "");
  const { status, body } = await getJson(`${base}/user/balance`, { Authorization: `Bearer ${key}`, Accept: "application/json" });
  if (status === 401 || status === 403) return { ok: false, confirmed: true, detail: "模型服务拒绝了这把密钥（401/403）" };
  if (status === 404) return { ok: true, confirmed: false, detail: "该地址不提供余额接口，已保存为待验证" };
  if (status >= 500) return { ok: false, confirmed: false, detail: `模型服务暂时不可用（${status}），已保存为待验证` };
  const infos = (body as { balance_infos?: { currency?: string; total_balance?: string }[] } | null)?.balance_infos ?? [];
  const cny = infos.find((i) => String(i.currency).toUpperCase() === "CNY") ?? infos[0];
  const total = num(cny?.total_balance);
  return {
    ok: status === 200,
    confirmed: status === 200,
    detail: status === 200 ? "模型账户可访问" : `模型服务返回 ${status}`,
    quota: total != null ? { total, used: undefined, unit: String(cny?.currency || "unknown").toLowerCase(), source: "official" } : undefined,
  };
}

const CF_API = "https://api.cloudflare.com/client/v4";

/**
 * Tavily：GET /usage 免费，返回套餐与本周期 credit 用量。
 * （2026-11-21 实测：`/usage` 返回 200，不需要为「验证」发一次计费搜索。）
 * 返回里的 `account.plan_limit / plan_usage` 正好能填后台的「额度」列，
 * 不用再让管理员自己去控制台抄数字。
 */
async function verifyTavily(key: string): Promise<VerifyResult> {
  const { status, body } = await getJson(`${tavilyBase()}/usage`, { Authorization: `Bearer ${key}`, Accept: "application/json" });
  if (status === 401 || status === 403) return { ok: false, confirmed: true, detail: "Tavily 拒绝了这把密钥（401/403）" };
  if (status >= 500) return { ok: false, confirmed: false, detail: `Tavily 暂时不可用（${status}），已保存为待验证` };
  if (status !== 200) return { ok: false, confirmed: false, detail: `Tavily 返回 ${status}，已保存为待验证` };
  const account = (body as { account?: Record<string, unknown> } | null)?.account ?? {};
  const total = num(account.plan_limit);
  const used = num(account.plan_usage);
  return {
    ok: true,
    confirmed: true,
    detail: "Tavily 账户可访问",
    plan: String(account.current_plan ?? ""),
    quota: { total, used, unit: "credit", source: "official" },
  };
}

/**
 * Cloudflare：**不能**用 `/accounts/{id}/tokens/verify` 判断。
 *
 * 官方文档写明那个接口校验的是「Account API Token」；管理员在控制台
 * 「我的个人资料 → API 令牌」里建的普通 Token 拿它去校验会返回 401/403
 * （code 1000 Invalid API Token），但同一个 Token 照样能调 Workers AI。
 * 之前这里就吃了这个亏：一把能用的 Token 被判成「密钥失效」，界面上亮红灯。
 *
 * 所以改成**按真实用途探活**：GET /accounts/{id}/ai/models/search 免费、不扣 neuron，
 * 且同时验证三件事 —— 令牌有效、Account ID 对得上、这把令牌有 Workers AI 权限。
 * 万一它返回 401/403，再用 /user/tokens/verify 区分「令牌本身是废的」
 * 和「令牌是好的，只是角色/账户不对」，避免把「配置填错」说成「密钥失效」。
 */
async function verifyCloudflare(key: string, accountId: string): Promise<VerifyResult> {
  if (!accountId) return { ok: false, confirmed: false, detail: "Cloudflare 需要 Account ID 才能验证，已保存为待验证" };
  const headers = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  let probe: { status: number; body: unknown } | null = null;
  try {
    probe = await getJson(`${CF_API}/accounts/${encodeURIComponent(accountId)}/ai/models/search?per_page=1`, headers);
  } catch {
    probe = null;
  }
  if (!probe) return { ok: false, confirmed: false, detail: "暂时无法连接 Cloudflare，已保存为待验证" };
  if (probe.status === 200 && (probe.body as { success?: boolean } | null)?.success !== false) {
    return { ok: true, confirmed: true, detail: "Cloudflare 令牌有效，该账户可访问 Workers AI", externalAccountId: accountId, quota: { unit: "neuron", source: "official" } };
  }
  if (probe.status >= 500) return { ok: false, confirmed: false, detail: `Cloudflare 暂时不可用（${probe.status}），已保存为待验证` };
  if (probe.status !== 400 && probe.status !== 401 && probe.status !== 403 && probe.status !== 404) {
    return { ok: false, confirmed: false, detail: `Cloudflare 返回 ${probe.status}，已保存为待验证` };
  }

  // 走到这里说明按用途探活没通过。先确认「令牌字符串本身」是否还有效，再给结论。
  let alive: { status: number } | null = null;
  try {
    alive = await getJson(`${CF_API}/user/tokens/verify`, headers);
  } catch {
    alive = null;
  }
  if (!alive) return { ok: false, confirmed: false, detail: "暂时无法连接 Cloudflare，已保存为待验证" };
  if (alive.status === 200) {
    return {
      ok: false,
      confirmed: true,
      detail:
        probe.status === 403
          ? "令牌本身有效，但缺少 Workers AI 权限。请在这把令牌的权限里加上「Workers AI: Read」"
          : "令牌本身有效，但 Account ID 对不上：当前填的账户下没有 Workers AI。请到 Cloudflare 控制台右侧复制 32 位 Account ID",
    };
  }
  if (alive.status === 401 || alive.status === 403) {
    return { ok: false, confirmed: true, detail: "Cloudflare 拒绝了这把令牌（401/403），请重新生成后再填" };
  }
  return { ok: false, confirmed: false, detail: `Cloudflare 返回 ${alive.status}，已保存为待验证` };
}

/**
 * 统一入口。
 * 返回 confirmed=false 时，调用方把账户状态置为 unverified（「待验证」）：
 * 仍然参与调度，但排在已确认可用的账户之后。第一次真实调用的结果就是验证——
 * 通了自动转 active，鉴权失败自动转 auth_failed（见 accounts.reportAccountOutcome）。
 */
export async function verifyCredential(input: { providerId: string; key: string; externalAccountId?: string }): Promise<VerifyResult> {
  const key = String(input.key || "").trim();
  if (!key) return { ok: false, confirmed: false, detail: "没有密钥" };
  try {
    switch (input.providerId) {
      case "apify":
        return await verifyApify(key);
      case "deepseek":
        return await verifyDeepSeek(key);
      case "tavily":
        return await verifyTavily(key);
      case "cloudflare":
        return await verifyCloudflare(key, String(input.externalAccountId || ""));
      case "self_crawl":
        return { ok: true, confirmed: true, detail: "自建爬虫不需要密钥", quota: { unit: "request", source: "official" } };
      default:
        // Exa：没有免费的账户查询接口（/usage 返回 404，2026-11-21 实测）。
        // 不为了验证去发一次计费搜索。「待验证」是正常状态，调度时照样会用。
        return {
          ok: true,
          confirmed: false,
          detail: `${input.providerId} 未提供免费的账户查询接口，已保存为「待验证」；不会为验证单独花钱，第一次真实调用通了会自动转为可用`,
        };
    }
  } catch (e) {
    return { ok: false, confirmed: false, detail: `验证时连接失败：${String((e as Error)?.message ?? e).slice(0, 120)}` };
  }
}
