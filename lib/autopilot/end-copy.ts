/**
 * 「任务结束」的文案（前端只负责排版，判断在这里，方便单测）。
 *
 * 背景（2026-11-22 业主指出）：一个找到 21 条合格线索、按目标收工的任务，
 * 动态里写的是「预算已用完，任务完成」—— 一句话把人引到「是不是要充钱」的错误结论上。
 *
 * 同一个 `completed` 事件背后有三种结局，用户要做的事完全不同：
 *  - `goal`：达标收工，想多找就新建/调高目标；
 *  - `budget`：预算烧完了，想接着跑要点「追加预算」；
 *  - `stopped`：自己手动停的，点「继续」能接着跑。
 */

export type EndCopy = { label: string; detail: string };

const COMPLETED: Record<string, EndCopy> = {
  goal: { label: "已达标，任务完成", detail: "合格线索数到了你设定的目标，按目标收工" },
  budget: { label: "预算已用完，任务完成", detail: "想继续开发，点「追加预算」接着跑" },
  stopped: { label: "任务已停止", detail: "你手动停止了这个任务。想接着跑，点「继续」" },
};

/** 列表卡片的状态徽标：比动态里的短，塞得进一行 */
const CHIP: Record<string, string> = { goal: "已达标", budget: "预算用完", stopped: "已停止" };

/**
 * `completed` 事件的文案。
 *
 * 先看事件自己记的原因；老任务的事件 payload 没写原因，再看任务上的 `endCode`
 * （列表接口已经按 `pause_reason` / 历史事件推断好了）。都没有就老实说「没有记录结束原因」，
 * 不许默认成「预算用完」。
 */
export function completedCopy(reason: string, endCode?: string | null): EndCopy {
  return COMPLETED[reason] ?? COMPLETED[endCode ?? ""] ?? { label: "任务已完成", detail: "没有记录结束原因" };
}

/** 卡片徽标文案：只有「已完成」需要按原因细分，其它状态返回 null 表示沿用原标签 */
export function doneChipLabel(endCode: string | null | undefined): string | null {
  return endCode ? (CHIP[endCode] ?? null) : null;
}
