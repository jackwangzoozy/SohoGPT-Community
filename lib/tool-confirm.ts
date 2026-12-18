/**
 * AI 工具调用的人机确认（任务 6）。
 *
 * 聊天流（服务端）：requestConfirmation() 写一条 pending → 轮询状态，直到
 *   approved / rejected（前端回传）、expired（超时，默认 60s，视为拒绝）、aborted（用户停止生成/断开）。
 * 确认接口：decideConfirmation() 只能改“自己的、仍为 pending、未过期”的记录（租户仓库 + 条件 UPDATE）。
 */
import { and, eq, gt } from "drizzle-orm";
import { schema } from "@/lib/db";
import { scopedConfirmations } from "@/lib/tenancy";
import type { ToolRisk } from "@/lib/tools";

export type ConfirmOutcome = "approved" | "rejected" | "expired" | "aborted";

export const confirmTimeoutMs = () => Number(process.env.TOOL_CONFIRM_TIMEOUT_MS || 60_000);

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

export async function requestConfirmation(opts: {
  userId: string;
  conversationId: string;
  callId: string;
  tool: string;
  args: string;
  risk: ToolRisk;
  signal: AbortSignal;
  timeoutMs?: number;
  /** 写入 pending 后回调（用于向前端推 confirm_tool 事件） */
  onPending: (expiresAt: Date) => void;
  /** 等待期间的心跳（避免反向代理因空闲断开 SSE） */
  onHeartbeat?: () => void;
}): Promise<ConfirmOutcome> {
  const repo = scopedConfirmations(opts.userId);
  const timeout = opts.timeoutMs ?? confirmTimeoutMs();
  const expiresAt = new Date(Date.now() + timeout);
  await repo.insert({
    id: crypto.randomUUID(),
    conversationId: opts.conversationId,
    callId: opts.callId,
    tool: opts.tool,
    args: opts.args.slice(0, 8000),
    risk: opts.risk,
    status: "pending",
    createdAt: new Date(),
    expiresAt,
  });
  opts.onPending(expiresAt);

  const finalize = async (status: "expired" | "aborted") => {
    // 条件 UPDATE：如果此刻前端恰好已经回传，以前端的决定为准
    const n = await repo.updateWhere(
      and(eq(schema.toolConfirmations.callId, opts.callId), eq(schema.toolConfirmations.status, "pending"))!,
      { status, decidedAt: new Date() },
    );
    if (n) return status;
    const row = await repo.find(eq(schema.toolConfirmations.callId, opts.callId));
    return (row?.status as ConfirmOutcome | undefined) ?? status;
  };

  let lastBeat = Date.now();
  while (true) {
    if (opts.signal.aborted) return finalize("aborted");
    const row = await repo.find(eq(schema.toolConfirmations.callId, opts.callId));
    if (row?.status === "approved" || row?.status === "rejected") return row.status;
    if (Date.now() >= expiresAt.getTime()) return finalize("expired");
    if (opts.onHeartbeat && Date.now() - lastBeat > 15_000) {
      opts.onHeartbeat();
      lastBeat = Date.now();
    }
    await sleep(250, opts.signal);
  }
}

/** 前端回传确认结果；返回 false 表示不存在 / 不是自己的 / 已处理 / 已过期 */
export async function decideConfirmation(userId: string, callId: string, approved: boolean): Promise<boolean> {
  const n = await scopedConfirmations(userId).updateWhere(
    and(
      eq(schema.toolConfirmations.callId, callId),
      eq(schema.toolConfirmations.status, "pending"),
      gt(schema.toolConfirmations.expiresAt, new Date()),
    )!,
    { status: approved ? "approved" : "rejected", decidedAt: new Date() },
  );
  return n > 0;
}
