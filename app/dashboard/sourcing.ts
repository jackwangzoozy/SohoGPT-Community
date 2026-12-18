import type { Tone } from "../components/ui";

/** 线索可信度徽章（规则见 lib/actors/leads.ts confidenceOf） */
export const CONFIDENCE: Record<string, { label: string; tone: Tone; hint: string }> = {
  high: { label: "高可信", tone: "green", hint: "有官网/同域邮箱/电话等多项可核对信息" },
  medium: { label: "中可信", tone: "amber", hint: "部分信息可核对，建议发信前看一眼证据" },
  low: { label: "低可信", tone: "neutral", hint: "只是候选（如搜索结果、无联系方式），需人工核实" },
};

export const RUN_TONE: Record<string, Tone> = {
  SUCCEEDED: "green", RUNNING: "amber", READY: "amber", STARTING: "amber",
  FAILED: "red", ABORTED: "red", "TIMED-OUT": "red", START_FAILED: "red", LOST: "red",
};
export const RUN_CN: Record<string, string> = {
  SUCCEEDED: "已完成", RUNNING: "运行中", READY: "排队中", STARTING: "启动中",
  FAILED: "失败", ABORTED: "已中止", "TIMED-OUT": "超时", START_FAILED: "未启动", LOST: "状态未知",
};

export const usd = (v: number | null | undefined) => (v == null ? "—" : `$${v < 0.1 ? v.toFixed(3) : v.toFixed(2)}`);

export const parseTags = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v !== "string") return [];
  try {
    const a = JSON.parse(v) as unknown;
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

export const daysSince = (iso: string | null | undefined) => (iso ? Math.floor((Date.now() - Date.parse(iso)) / 86400_000) : null);
