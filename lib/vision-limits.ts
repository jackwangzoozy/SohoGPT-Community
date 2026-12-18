/**
 * 视觉模型的额度闸门：RPM / TPM / RPD / 并发。
 *
 * 为什么必须自己管：Google 的免费额度是**硬墙**。3.5 Lite 每天 500 次、Gemma 4 31B
 * 14400 次、3.6 Flash 只有 20 次，撞墙之后上游会连续 429，而 429 在代码里和
 * 「网络抖一下」长得一模一样 —— 不自己记账，就只能靠报错猜，猜错一次就是一批图片白白失败。
 *
 * 四个口径：
 *  - RPM：滚动 60 秒窗口内的请求数。满了**不排队**，直接让调用方换下一个模型 ——
 *    等 12 秒不如用 GLM 先出一版结果，而下一分钟它自然又会被优先选中。
 *  - TPM：同一窗口内的输入 token 数（调用前按图估算，调用后用上游 usage 修正）。
 *  - RPD：按**上海时区**的自然日计数。满了标记到次日零点，调用方据此判定「今日用完」。
 *  - 并发：GLM 只有 1，必须排队串行；Gemini 不限（由 RPM 兜住）。
 *
 * 状态落 `data/vision-usage.json`（不进数据库）：进程重启、dev 热重载都不该白送 20 次额度。
 * 多实例部署时各进程各记一份，会略微高估可用量 —— 单实例 PGlite 是这个项目的默认形态，
 * 真要多实例，这里应该换成一张表 + 行锁。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { VisionModelSpec } from "./vision-models";

/** 滚动窗口长度 */
const WINDOW_MS = 60_000;
/** 上海是 UTC+8，没有夏令时，直接按固定偏移算日界，不引时区库 */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60_000;

const usageFile = () => process.env.VISION_USAGE_FILE || join(process.cwd(), "data", "vision-usage.json");

export type SkipReason = "rpd" | "exhausted" | "rpm" | "tpm" | "busy";

type Window = { at: number; tokens: number };

type ModelState = {
  /** 最近 60 秒的请求记录 */
  window: Window[];
  /** 当前自然日（上海）的键：YYYY-MM-DD */
  day: string;
  /** 当日已用请求数 */
  dayCount: number;
  /** 到这个时间戳之前别再碰它（额度耗尽）。0 = 正常 */
  exhaustedUntil: number;
  /** 耗尽原因，给用户看 */
  exhaustedReason: string;
  /** 在飞请求数 */
  inflight: number;
};

const states = new Map<string, ModelState>();
let loaded = false;

/* ------------------------------ 持久化 ------------------------------ */

type Persisted = { day?: string; dayCount?: number; exhaustedUntil?: number; exhaustedReason?: string };

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  const file = usageFile();
  if (!existsSync(file)) return;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, Persisted>;
    for (const [key, value] of Object.entries(raw || {})) {
      if (!value || typeof value !== "object") continue;
      const state = stateOf(key);
      state.day = String(value.day ?? state.day);
      state.dayCount = Math.max(0, Number(value.dayCount) || 0);
      state.exhaustedUntil = Number(value.exhaustedUntil) || 0;
      state.exhaustedReason = String(value.exhaustedReason ?? "");
    }
  } catch {
    // 文件坏了就当没有：白送一次额度，好过整个视觉功能起不来
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;

function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    const out: Record<string, Persisted> = {};
    for (const [key, state] of states) {
      out[key] = { day: state.day, dayCount: state.dayCount, exhaustedUntil: state.exhaustedUntil, exhaustedReason: state.exhaustedReason };
    }
    try {
      mkdirSync(dirname(usageFile()), { recursive: true });
      writeFileSync(usageFile(), JSON.stringify(out), "utf8");
    } catch {
      // 落盘失败只影响「重启后会不会白送额度」，不影响本次调用
    }
  }, 200);
  saveTimer.unref?.();
}

/* ------------------------------ 时间口径 ------------------------------ */

function dayKey(now = Date.now()) {
  return new Date(now + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

/** 下一个上海零点（本地时间戳） */
export function nextDayStart(now = Date.now()) {
  const shifted = new Date(now + SHANGHAI_OFFSET_MS);
  shifted.setUTCHours(0, 0, 0, 0);
  return shifted.getTime() + 24 * 60 * 60_000 - SHANGHAI_OFFSET_MS;
}

/* ------------------------------ 状态 ------------------------------ */

function stateOf(key: string): ModelState {
  ensureLoaded();
  let state = states.get(key);
  if (!state) {
    const today = dayKey();
    state = { window: [], day: today, dayCount: 0, exhaustedUntil: 0, exhaustedReason: "", inflight: 0 };
    states.set(key, state);
  }
  // 跨日：日计数归零，过期的耗尽标记也一并清掉
  const today = dayKey();
  if (state.day !== today) {
    state.day = today;
    state.dayCount = 0;
  }
  if (state.exhaustedUntil && state.exhaustedUntil <= Date.now()) {
    state.exhaustedUntil = 0;
    state.exhaustedReason = "";
  }
  return state;
}

function pruneWindow(state: ModelState, now = Date.now()) {
  const from = now - WINDOW_MS;
  if (state.window.length && state.window[0]!.at < from) {
    state.window = state.window.filter((w) => w.at >= from);
  }
}

/**
 * 这个模型现在能不能用。
 * `estTokens` 是这次请求的输入估算（图片按 1200/张 + 文本/3 粗估）。
 * 返回 `ok:false` 时带上原因，编排层据此决定「换下一个」还是「直接告诉用户额度没了」。
 */
export function checkAvailability(spec: VisionModelSpec, estTokens: number): { ok: true } | { ok: false; why: SkipReason; until?: number } {
  const state = stateOf(spec.key);
  const now = Date.now();

  if (state.exhaustedUntil > now) return { ok: false, why: "exhausted", until: state.exhaustedUntil };
  if (spec.rpd > 0 && state.dayCount >= spec.rpd) {
    state.exhaustedUntil = nextDayStart(now);
    state.exhaustedReason = `今日 ${spec.rpd} 次额度已用完`;
    persist();
    return { ok: false, why: "rpd", until: state.exhaustedUntil };
  }

  pruneWindow(state, now);
  if (spec.rpm > 0) {
    const used = state.window.filter((w) => w.at >= now - WINDOW_MS).length;
    if (used >= spec.rpm) return { ok: false, why: "rpm", until: now + WINDOW_MS };
  }
  if (spec.tpm > 0) {
    const used = state.window.reduce((n, w) => n + w.tokens, 0);
    if (used + estTokens > spec.tpm) return { ok: false, why: "tpm", until: now + WINDOW_MS };
  }
  return { ok: true };
}

/** 调用前记账（按估算 token）。上游返回真实 usage 后用 `refineTokens` 修正 */
export function noteCall(spec: VisionModelSpec, estTokens: number) {
  const state = stateOf(spec.key);
  state.window.push({ at: Date.now(), tokens: estTokens });
  state.dayCount += 1;
  pruneWindow(state);
  persist();
}

/** 用上游返回的 prompt_tokens 修正刚才那条估算记录（差得远会影响 TPM 判断） */
export function refineTokens(spec: VisionModelSpec, actualPromptTokens: number) {
  if (!actualPromptTokens || actualPromptTokens <= 0) return;
  const state = stateOf(spec.key);
  const last = state.window[state.window.length - 1];
  if (!last) return;
  last.tokens = Math.max(1, Math.round(actualPromptTokens));
  persist();
}

/**
 * 退掉一次「请求根本没发出去」的记账（连接被重置、DNS 失败这种）。
 *
 * ⚠️ 只能用在连接层失败上，**超时不能退**。
 * 实测对账（2026-11-16）：本地记 7 次、Google 后台记 11 次 3.6 Flash，差额正是
 * 那几次客户端超时放弃的请求 —— 也就是说请求已经送达并计入 RPD，只是我们没等到回包。
 * 超时也退的话，本地账本会偏乐观，真开代理时反而容易撞 429。
 */
export function refundCall(spec: VisionModelSpec) {
  const state = stateOf(spec.key);
  state.window.pop();
  state.dayCount = Math.max(0, state.dayCount - 1);
  persist();
}

/**
 * 连续失败次数 → 下次冷却多久。
 *
 * 为什么不是固定 4 分钟：3.6 Flash 一天只有 20 次，而「超时」这次请求**已经算掉 1 次**了。
 * 固定 4 分钟意味着一个下午能把它试穿二十遍，全打水漂。按 4→8→16→32→60 分钟递增，
 * 一个模型连续失败四五次之后基本每小时才探一次；一旦成功立刻清零回 4 分钟。
 */
const failStreak = new Map<string, number>();

export function coolDownFor(spec: VisionModelSpec, baseMs: number) {
  const streak = (failStreak.get(spec.key) ?? 0) + 1;
  failStreak.set(spec.key, streak);
  return Math.min(baseMs * 2 ** (streak - 1), 60 * 60_000);
}

/** 成功一次就把连败计数清零：它好了，下次该正常优先用它 */
export function noteSuccess(spec: VisionModelSpec) {
  failStreak.delete(spec.key);
}

/** 标记某个模型「接下来别再用了」 */
export function markExhausted(spec: VisionModelSpec, reason: string, until = nextDayStart()) {
  const state = stateOf(spec.key);
  state.exhaustedUntil = Math.max(state.exhaustedUntil, until);
  state.exhaustedReason = reason;
  persist();
}

/* ------------------------------ 并发 ------------------------------ */

/**
 * 占一个并发位。GLM 只有 1，第二个请求必须在这里排队。
 * 排队上限默认 90 秒：超过就当「这次排不上」，让调用方报错而不是把请求挂死。
 */
export async function withSlot<T>(spec: VisionModelSpec, fn: () => Promise<T>, timeoutMs = 90_000): Promise<T> {
  const state = stateOf(spec.key);
  if (spec.concurrency <= 0) {
    state.inflight += 1;
    try {
      return await fn();
    } finally {
      state.inflight = Math.max(0, state.inflight - 1);
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (state.inflight >= spec.concurrency) {
    if (Date.now() > deadline) throw new Error("视觉模型并发已满，排队超时");
    await new Promise((r) => setTimeout(r, 250));
  }
  state.inflight += 1;
  try {
    return await fn();
  } finally {
    state.inflight = Math.max(0, state.inflight - 1);
  }
}

/* ------------------------------ 对外快照 ------------------------------ */

export type QuotaSnapshot = {
  key: string;
  /** 今日已用 / 上限（0 表示不限） */
  usedToday: number;
  dailyLimit: number;
  /** 这一分钟内已用请求数 / RPM 上限 */
  usedThisMinute: number;
  rpmLimit: number;
  /** 现在可用吗 */
  available: boolean;
  /** 不可用的原因（给用户看的一句话） */
  reason: string;
};

export function quotaSnapshot(spec: VisionModelSpec): QuotaSnapshot {
  const state = stateOf(spec.key);
  const now = Date.now();
  pruneWindow(state, now);
  const check = checkAvailability(spec, 0);
  const reason =
    check.ok
      ? ""
      : check.why === "rpd" || check.why === "exhausted"
        ? state.exhaustedReason || "免费额度已用完"
        : check.why === "rpm"
          ? "这一分钟的请求数已满"
          : "这一分钟的 token 数已满";
  return {
    key: spec.key,
    usedToday: state.dayCount,
    dailyLimit: spec.rpd,
    usedThisMinute: state.window.length,
    rpmLimit: spec.rpm,
    available: check.ok,
    reason,
  };
}

/** 测试用：清空内存与落盘状态 */
export function resetQuotaState() {
  states.clear();
  failStreak.clear();
  loaded = false;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = undefined;
}
