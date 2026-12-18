/**
 * 搜索层并发闸门（进程内信号量）。
 *
 * 为什么需要：`runCampaigns` 用 `Promise.all(active.map(runOne))` 起所有任务，
 * 任务数越多瞬时并发越高。Apify 早就有「每用户最多 N 个并发 run」的闸门，
 * Exa / Tavily 一个都没有（审计结论 #6）——3 个任务同时补邮箱，
 * 峰值 12–18 个并发请求打到同一家，撞 429/403 之后又被当成「服务异常」切兜底，
 * 白花一份付费兜底的钱。
 *
 * 设计取舍：
 * - **按供应商分桶**，不按任务分：限流是供应商侧的口径，按任务分等于没限。
 * - **FIFO 排队**，不做「满了就报错」：报错会被上层记成一次失败，反而触发兜底；
 *   排队只是变慢，不会多花钱。
 * - **进程内**：多实例部署时每个进程各算各的。这是有意的——真正的全局闸门要落库，
 *   而每次搜索都写一次库会把吞吐拖垮；在单机托管（当前部署形态）下进程内已经够用。
 */
import { searchConcurrency } from "@/lib/env";

type Bucket = { active: number; queue: (() => void)[] };

const buckets = new Map<string, Bucket>();

function bucketOf(provider: string): Bucket {
  let b = buckets.get(provider);
  if (!b) {
    b = { active: 0, queue: [] };
    buckets.set(provider, b);
  }
  return b;
}

/**
 * 占一个名额，跑完（无论成功失败）自动归还。
 * `limit` 不传就用该供应商的配置上限。
 */
export async function withProviderSlot<T>(provider: string, fn: () => Promise<T>, limit?: number): Promise<T> {
  // 只有 Exa / Tavily 有独立的并发配置；其他供应商（Apify 有自己的 run 闸门）沿用默认 4。
  const conf = provider === "exa" || provider === "tavily" ? searchConcurrency(provider) : 4;
  const cap = Math.max(1, Math.floor(limit ?? conf));
  const b = bucketOf(provider);

  if (b.active < cap) {
    b.active += 1;
  } else {
    // 排队等前一个释放。resolve 时名额已经「转交」给等待者，active 不变，
    // 所以这里不能再 +=1，否则名额会被算两次。
    await new Promise<void>((resolve) => b.queue.push(resolve));
  }

  try {
    return await fn();
  } finally {
    const next = b.queue.shift();
    if (next) next();
    else b.active = Math.max(0, b.active - 1);
  }
}

/** 当前占用情况，给「运行监控」页和测试用 */
export function gateState() {
  return Object.fromEntries([...buckets].map(([k, v]) => [k, { active: v.active, waiting: v.queue.length }]));
}

/** 只给测试用：清空所有桶，避免用例之间互相影响 */
export function resetGates() {
  buckets.clear();
}
