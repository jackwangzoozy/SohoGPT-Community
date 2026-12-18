/**
 * 业务状态 → 徽章色 / 文案（全站统一）。
 * 阶段色：新线索 sky · 已联系 teal · 跟进中 amber · 报价中 violet · 成交 green · 失败 neutral
 */
import type { Tone } from "./Badge";

export const STAGE_TONE: Record<string, Tone> = {
  新线索: "sky",
  已联系: "teal",
  跟进中: "amber",
  报价中: "violet",
  成交: "green",
  失败: "neutral",
};

/** 看板卡片左边框（Tailwind 需要完整类名，不能拼接） */
export const STAGE_BORDER: Record<string, string> = {
  新线索: "border-l-sky-400",
  已联系: "border-l-teal-500",
  跟进中: "border-l-amber-400",
  报价中: "border-l-violet-400",
  成交: "border-l-green-500",
  失败: "border-l-neutral-300",
};

export const EMAIL_STATUS: Record<string, { label: string; tone: Tone }> = {
  draft: { label: "草稿", tone: "neutral" },
  queued: { label: "排队中", tone: "amber" },
  sending: { label: "发送中", tone: "amber" },
  sent: { label: "已发送", tone: "green" },
  received: { label: "收件", tone: "sky" },
  blocked: { label: "被拦截", tone: "red" },
  cancelled: { label: "已取消", tone: "neutral" },
  unknown: { label: "结果未知", tone: "amber" },
};

export const TASK_STATUS: Record<string, { label: string; tone: Tone }> = {
  active: { label: "运行中", tone: "teal" },
  paused: { label: "已暂停", tone: "neutral" },
  running: { label: "执行中", tone: "amber" },
  done: { label: "已完成", tone: "green" },
};

export const RUN_STATUS: Record<string, { label: string; tone: Tone }> = {
  running: { label: "执行中", tone: "amber" },
  retrying: { label: "等待重试", tone: "amber" },
  succeeded: { label: "成功", tone: "green" },
  failed: { label: "失败", tone: "red" },
};

export const CAMPAIGN_STATUS: Record<string, { label: string; tone: Tone }> = {
  draft: { label: "草稿", tone: "neutral" },
  running: { label: "运行中", tone: "green" },
  paused: { label: "已暂停", tone: "amber" },
  done: { label: "已完成", tone: "sky" },
};

export const statusOf = (map: Record<string, { label: string; tone: Tone }>, s: string) => map[s] ?? { label: s, tone: "neutral" as Tone };
