/**
 * 账户自动校验：让系统自己去问，而不是等管理员一个个点「验证」。
 *
 * 以前的问题（2026-11-21 业主提的）：
 *  - 刚加进后台的 Key 停在「待验证」，界面上看着像不能用的红点，得手动点一次；
 *  - 额度周期已经重置了，账户还挂着上个周期的「额度耗尽」，红色一直不消；
 *  - 点「验证」也不一定看得出来结果（文案问题已在 ApiCenter 修）。
 *
 * 两条触发路径，共用同一份冷却表：
 *  1) 打开「API 凭据」页（`trigger: "page"`）—— 立刻校验，用户不用等；
 *  2) 引擎 tick（`trigger: "tick"`）—— 每 30 分钟扫一遍，把「周期已重置」和「待验证」自己刷掉。
 *
 * 三条硬约束：
 *  - **只打免费接口**。verifyCredential 里 Exa 根本不发请求、Tavily 打 /usage、Apify 打
 *    /users/me(+limits)、Cloudflare 打模型列表、DeepSeek 打 /user/balance，都不计费；
 *  - **同一账户有冷却**，绝不因为刷新页面反复打同一个供应商；
 *  - **单次限量**，一次最多验几个，剩下的下一轮，避免一屏 10 个账户同时打出去。
 */
import { log } from "@/lib/logger";
import { listAccounts, verifyAccount, getAccount } from "./accounts";

/** 引擎后台巡检时，同一个账户最少隔这么久才重新验一次 */
const BACKGROUND_COOLDOWN_MS = 30 * 60_000;
/** 打开页面触发的校验，同一个账户一分钟内不重复（防止疯狂刷新） */
const PAGE_COOLDOWN_MS = 60_000;
/** 一次最多验几个账户 */
const MAX_PER_RUN = 6;

const lastAt = new Map<string, number>();
let busy = false;

export type AutoVerifyTrigger = "page" | "tick";

type Row = Awaited<ReturnType<typeof listAccounts>>[number];

/**
 * 哪些账户需要自己验一次：
 *  - `unverified`：还没被任何一次真实调用/校验确认过；
 *  - `quota_exhausted` 且额度周期已过：上个周期的结论过期了，重置后大概率已经能用。
 * 其余状态（active / auth_failed / insufficient_balance / 手动停用）不动：
 * auth_failed 要人换 Key，额度不足要人充值，验了也不会变好。
 */
function whyVerify(row: Row, now: number): string {
  if (!row.hasKey || ["paused", "auth_failed"].includes(row.status)) return "";
  if (row.status === "unverified") return "待验证";
  // 没有免费余额接口的供应商不能用收费请求当巡检。
  if (!["apify", "tavily", "deepseek", "cloudflare"].includes(row.providerId)) return "";
  const synced = row.quotaSyncedAt ? new Date(row.quotaSyncedAt).getTime() : 0;
  if (synced && now - synced < BACKGROUND_COOLDOWN_MS) return "";
  if (["active", "quota_exhausted", "insufficient_balance"].includes(row.status)) return "定期免费对账";
  return "";
}

export type AutoVerifyResult = { due: number; checked: number; activated: string[] };

export async function autoVerifyPending(opts: { trigger?: AutoVerifyTrigger; max?: number } = {}): Promise<AutoVerifyResult> {
  const trigger = opts.trigger ?? "tick";
  const empty: AutoVerifyResult = { due: 0, checked: 0, activated: [] };
  if (busy) return empty; // 上一轮还没跑完，别叠着打
  busy = true;
  try {
    const now = Date.now();
    const rows = await listAccounts();
    const need = rows.filter((r) => whyVerify(r, now));
    if (!need.length) return empty;
    const cooldown = trigger === "page" ? PAGE_COOLDOWN_MS : BACKGROUND_COOLDOWN_MS;
    const due = need.filter((r) => now - (lastAt.get(r.id) ?? 0) >= (r.status === "unverified" ? cooldown : BACKGROUND_COOLDOWN_MS)).slice(0, opts.max ?? MAX_PER_RUN);
    if (!due.length) return { ...empty, due: need.length };

    const activated: string[] = [];
    for (const row of due) {
      lastAt.set(row.id, now);
      try {
        const result = await verifyAccount(row.id);
        if (result.ok && result.confirmed && row.status !== "active" && (await getAccount(row.id))?.status === "active") {
          activated.push(`${row.providerId}/${row.name}`);
        }
      } catch (e) {
        // 单个账户失败（密钥被删、供应商超时）不能影响其它账户，也不能把 tick 拖垮
        log.warn("[api-center] 自动验证失败", {
          account: row.id,
          provider: row.providerId,
          message: String((e as Error)?.message ?? e).slice(0, 160),
        });
      }
    }
    if (activated.length) log.info("[api-center] 自动验证已转可用", { activated });
    return { due: need.length, checked: due.length, activated };
  } catch (e) {
    log.warn("[api-center] 自动验证扫描失败", { message: String((e as Error)?.message ?? e).slice(0, 160) });
    return empty;
  } finally {
    busy = false;
  }
}

/** 只算「有几个账户等着被验」，给界面提示用，不触发任何请求 */
export function pendingVerifyCount(rows: Row[], now = Date.now()): number {
  return rows.filter((r) => whyVerify(r, now)).length;
}
