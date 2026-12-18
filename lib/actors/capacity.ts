/**
 * 采集并发容量：**跟着池子里真能用的账户走**，不再写死一个数。
 *
 * 为什么要算而不是配：
 * - 配大了（生产曾设 10）→ 本地闸门放行，平台按账户判 402，任务空转；
 * - 配小了（曾想改成 3）→ 有 6 个可用账户时白白浪费 3 倍的采集能力。
 *
 * 真实容量 = 可用账户数 × 每账户并发（`apifyPerAccountConcurrency`），
 * 再用 `SOHOGPT_APIFY_MAX_CONCURRENCY` 作为硬上限封顶（留空 = 不封顶）。
 *
 * 「可用账户」直接复用池子的选号逻辑（`accountCandidates`）：它已经把暂停、冷却中、
 * 额度耗尽、超出日/月预算的账户排除掉了。这里不另写一套判断，
 * 否则「闸门认为能用」和「池子认为能用」会慢慢走成两套口径。
 */
import { accountCandidates } from "@/lib/api-center/scheduler";
import { apifyConcurrencyCeiling, apifyPerAccountConcurrency } from "@/lib/api-center/apify-concurrency";

export type ApifyCapacity = {
  /** 现在真能接活的账户数（已排除暂停/冷却中/额度耗尽/超预算） */
  accounts: number;
  /** 每个账户同时能跑几个 run（min(平台并发, 内存池 ÷ 单 run 内存)） */
  perAccount: number;
  /** 租户闸门实际放行的并发数 */
  total: number;
  /** `SOHOGPT_APIFY_MAX_CONCURRENCY` 硬上限，null = 不封顶 */
  ceiling: number | null;
  /** accounts = 走数据库账户池；env = 只有环境变量兜底；none = 没有可用凭据 */
  source: "accounts" | "env" | "none";
  /** 一句话说明，写进日志和预检提示，别让人再猜为什么是这个数 */
  detail: string;
};

/**
 * 算当前采集容量。只读，不发请求、不占租约。
 *
 * 出错时回落到「1 个账户」而不是抛错：容量算不出来不该让整条采集链路停摆，
 * 真正的花费仍由池子的预占和平台的额度兜住。
 */
export async function apifyCapacity(): Promise<ApifyCapacity> {
  const perAccount = apifyPerAccountConcurrency();
  const ceiling = apifyConcurrencyCeiling();
  const clamp = (accounts: number, source: ApifyCapacity["source"]): ApifyCapacity => {
    const raw = Math.max(1, accounts * perAccount);
    const total = ceiling ? Math.max(1, Math.min(ceiling, raw)) : raw;
    return {
      accounts,
      perAccount,
      total,
      ceiling,
      source,
      detail:
        `${accounts} 个可用账户 × 每账户 ${perAccount} 个并发 = ${raw}` +
        (ceiling ? `，按上限 ${ceiling} 封顶 → ${total}` : `，未设上限 → ${total}`),
    };
  };

  try {
    const list = await accountCandidates("apify");
    const dbAccounts = list.filter((c) => c.accountId).length;
    if (dbAccounts > 0) return clamp(dbAccounts, "accounts");
    // 只剩环境变量兜底：只有一把 Key，按 1 个账户算
    if (list.length > 0) return clamp(1, "env");
    return {
      accounts: 0, perAccount, total: 0, ceiling, source: "none",
      detail: "没有可用的采集账户（全部暂停/冷却/额度耗尽，且没有环境变量兜底）",
    };
  } catch {
    return { ...clamp(1, "none"), detail: `账户池读取失败，按 1 个账户保守启动（每账户 ${perAccount} 个并发）` };
  }
}
