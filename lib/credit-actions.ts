/**
 * 个人中心 / 积分流水的**纯函数**。
 *
 * 单独成文件的唯一原因：这些函数会被客户端组件（AppShell 的侧栏标签、个人中心页面）
 * 和大量服务端代码同时用到。之前它们写在 `lib/profile-center.ts` 里，而那个文件顶层
 * `import { schema } from "@/lib/tenancy"`，于是客户端一 import 就把 `next/headers`、
 * `postgres`、`drizzle-orm/migrator`（依赖 node:fs）整条链拉进浏览器包，
 * `next build --turbopack` 直接从零构建时会报 13 个错误。
 *
 * 规矩：这个文件不许 import 任何服务端模块（db / tenancy / auth / next/headers）。
 */

export type MetricUser = { credits: number; tokensUsed: number };
export type MetricTransaction = { delta: number };
export type ActionTransaction = { kind: string; note: string; delta: number };

export function sidebarMoreLabel(expanded: boolean) {
  return { label: expanded ? "收起" : "更多", expanded } as const;
}

/** 个人中心四项数字的唯一口径。页面和接口都不再各自求和。 */
export function profileMetrics(user: MetricUser, transactions: MetricTransaction[], conversationCount: number) {
  return {
    remainingCredits: user.credits,
    consumedCredits: transactions.reduce((sum, item) => sum + (item.delta < 0 ? -item.delta : 0), 0),
    tokenTotal: user.tokensUsed,
    conversationCount,
  };
}

/**
 * SohoGPT「消耗明细」使用动作名做第一层，原始账本备注只做第二层说明。
 * 这里只改展示名称，不碰扣分记录和余额。
 *
 * 命名跟参考产品（sohogpt 消耗明细）对齐：动作名 + 括号里的场景，例如
 * 「外部接口调用（官网正文）」；同一动作名会被「按动作」聚合成一行。
 * 所以这里不能把 URL、条数塞进 label —— 那样每一条流水都会变成独立动作，聚不起来。
 */
export function creditAction(transaction: ActionTransaction) {
  const note = transaction.note.trim();
  let label = "其他";

  if (transaction.kind === "recharge") label = "积分充值";
  else if (transaction.kind === "redeem") label = "充值码兑换";
  else if (transaction.kind === "refund") label = "积分退回";
  else if (transaction.kind === "gift") label = "注册赠送";
  else if (transaction.kind === "admin") label = transaction.delta >= 0 ? "管理员赠送" : "管理员扣减";
  else if (/托管写信|托管获客/.test(note)) label = "托管获客";
  else if (/对话联网找公司/.test(note)) label = "客户搜索";
  else if (/对话找邮箱/.test(note)) label = "客户背调";
  else if (/改判合格写信/.test(note)) label = "开发信撰写";
  else if (/^采集预扣：/.test(note)) {
    // 通道名取到第一个全角括号为止。不能用 (.+?) 再找括号——通道为空时
    // 会把「（上限 $0.30）」整个当成通道名，变成「外部接口调用（（上限 $0.30））」。
    const channel = note.match(/^采集预扣：([^（]+)/)?.[1]?.trim();
    label = channel ? `外部接口调用（${channel}）` : "外部接口调用";
  } else if (/定时任务|定时客户开发/.test(note)) label = "自动任务";
  else if (/^对话/.test(note)) label = "AI 对话";

  return { label, detail: note };
}
