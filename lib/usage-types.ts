/**
 * 「用量与状态」的数据形状。
 *
 * 单独放一个文件是必须的：`lib/usage-report.ts` 会 import lib/tenancy / drizzle，
 * 那些只能在服务端跑；客户端组件只要 import 它的类型，Turbopack 就可能把整条链
 * （next/headers、postgres、node:fs）拉进浏览器包，构建直接失败。
 * 所以类型放这里，服务端实现和页面各自 import 这个文件。
 */

export type UsageChannelRow = {
  channel: string;
  label: string;
  unit: string;
  units: number;
  usd: number;
  tokens: number;
  entries: number;
};

export type UsageDayRow = { day: string; units: number; usd: number; tokens: number };

/**
 * 按动作。
 *
 * 统计的是**扣分流水笔数**，不是调用次数——这点和参考实现不同，必须留着区分：
 * sohogpt 把「用了多少」和「花了多少」写在同一张 usage_ledger 的同一行（一次调用
 * 写一行，units=1、cost_usd 同行），所以它的「次数」和「笔数」天然是一个数。
 * SohoGPT2.0 的次数记在 messages / actor_runs / emails，钱记在 transactions，
 * 两张表不是一对一（采集会预扣后按实际结算，多退少补），硬凑成一个数就是编数据。
 *
 * 因此字段刻意不叫 `units`：它和按通道/按天的「次」不是同一口径，不能相加。
 */
export type UsageKindRow = { kind: string; channel: string; count: number; usd: number; tokens: number };

export type UsageJobRow = {
  jobId: string;
  label: string;
  status: string;
  entries: number;
  units: number;
  usd: number;
  credits: number;
  firstAt: string;
  lastAt: string;
};

export type UsageQuotaRow = {
  channel: string;
  label: string;
  unit: string;
  unitShort: string;
  used: number;
  limit: number | null;
  remaining: number | null;
  pct: number | null;
  usedUsd: number;
  limitUsd: number | null;
  remainingUsd: number | null;
  /** 今日该通道的 token（不是区间累计：额度卡说的是「今天」） */
  tokens: number;
  tokenLimit: number | null;
  tokenPct: number | null;
  exceeded: boolean;
};

export type UsageReport = {
  range: { days: number; from: string; to: string };
  today: { units: number; usd: number; tokens: number };
  total: { units: number; usd: number; tokens: number };
  channels: UsageChannelRow[];
  days: UsageDayRow[];
  kinds: UsageKindRow[];
  topJobs: UsageJobRow[];
  quota: UsageQuotaRow[];
  creditAccount: { balance: number; granted: number; used: number; creditsPerUsd: number } | null;
  billing: {
    paidOrders: number;
    revenueCents: number;
    redeemUsed: number;
    note: string;
  };
};

/** 单个任务的消耗明细 */
export type UsageJobDetail = {
  jobId: string;
  exists: boolean;
  job: { id: string; state: string; label: string; createdAt: string } | null;
  items: { channel: string; label: string; kind: string; units: number; usd: number; tokens: number; entries: number }[];
  total: { units: number; usd: number; tokens: number };
};
