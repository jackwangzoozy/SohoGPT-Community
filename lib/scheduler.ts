/**
 * 服务端定时任务调度。
 * 由 engine tick（已持有单实例租约）调用，自身仍用 (task_id, slot) 唯一约束保证：
 * 同一时间槽只跑一次；另一个实例或重启看到已有 run 后不会再执行。
 * 失败按次数重试；进程在 running 中途消失则把该槽标成失败且不再重跑，避免重复发信。
 */
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { log } from "@/lib/logger";
import { countryWorkdaySlot } from "@/lib/autopilot/send-time";
import { countrySlotOf, isCountryHoursSchedule, nextOccurrence, slotOf, type ScheduleSpec } from "@/lib/schedule";
import { runScheduledAgent } from "@/lib/scheduled-agent";
import { listOutreachCountries, NO_TARGET_COUNTRY_SUMMARY, runAutoOutreach, runDeterministicPreset } from "@/lib/scheduled-templates";

type TaskRow = typeof schema.scheduledTasks.$inferSelect;
type RunRow = typeof schema.scheduledTaskRuns.$inferSelect;

export type TaskContext = { country?: string };

export type TaskExecutor = (task: TaskRow, ctx?: TaskContext) => Promise<{ summary: string }>;

export type SchedulerOptions = {
  execute?: TaskExecutor;
  maxAttempts?: number;
  /** 正在 running 超过此时长视为进程中断，不再重跑该槽。默认 15 分钟。 */
  staleMs?: number;
  /** 失败后的等待。数字或按已失败次数返回毫秒；0 表示立即在本次调用里重试。 */
  retryDelayMs?: number | ((attempt: number) => number);
};

const DEFAULT_STALE_MS = 15 * 60_000;
const DEFAULT_ATTEMPTS = 3;
/** 按对方工作时间的任务扫完一轮后，隔这么久再看哪些国家进入了当地发送窗口。 */
export const COUNTRY_POLL_MS = 5 * 60_000;

type SlotCtx = { country?: string; countryHours?: boolean };

function specOf(task: TaskRow): ScheduleSpec {
  return { scheduleLabel: task.scheduleLabel, scheduledTime: task.scheduledTime, timezone: task.timezone };
}

function delayAfter(attempt: number, opts: SchedulerOptions) {
  if (typeof opts.retryDelayMs === "function") return opts.retryDelayMs(attempt);
  if (typeof opts.retryDelayMs === "number") return opts.retryDelayMs;
  return attempt <= 1 ? 30_000 : 120_000;
}

async function defaultExecute(task: TaskRow, ctx?: TaskContext) {
  if (ctx?.country && task.preset === "auto-outreach") return runAutoOutreach(task, { country: ctx.country });
  const deterministic = await runDeterministicPreset(task);
  if (deterministic) return deterministic;
  return runScheduledAgent({
    userId: task.userId,
    taskId: task.id,
    title: task.title,
    prompt: task.prompt,
    timezone: task.timezone,
  });
}

/** 把下一次触发推到 now 之后。一次任务在结束（成功或放弃）后暂停。比较 run_at 避免两个实例各推一天。 */
async function advance(task: TaskRow, now: Date) {
  const next = nextOccurrence(specOf(task), now);
  const paused = task.scheduleLabel === "一次";
  await db
    .update(schema.scheduledTasks)
    .set({ runAt: next, status: paused ? "paused" : "active" })
    .where(and(eq(schema.scheduledTasks.id, task.id), eq(schema.scheduledTasks.status, "active"), lte(schema.scheduledTasks.runAt, now)));
}

async function currentTask(id: string) {
  const [row] = await db.select().from(schema.scheduledTasks).where(eq(schema.scheduledTasks.id, id)).limit(1);
  return row;
}

async function loadRun(taskId: string, slot: string) {
  const [row] = await db
    .select()
    .from(schema.scheduledTaskRuns)
    .where(and(eq(schema.scheduledTaskRuns.taskId, taskId), eq(schema.scheduledTaskRuns.slot, slot)))
    .limit(1);
  return row;
}

async function finishSuccess(runId: string, summary: string, now: Date) {
  await db
    .update(schema.scheduledTaskRuns)
    .set({ status: "succeeded", summary, error: "", finishedAt: now, nextAttemptAt: null })
    .where(and(eq(schema.scheduledTaskRuns.id, runId), eq(schema.scheduledTaskRuns.status, "running")));
}

async function markRetry(runId: string, attempt: number, error: string, when: Date) {
  await db
    .update(schema.scheduledTaskRuns)
    .set({ status: "retrying", error: error.slice(0, 500), nextAttemptAt: when, finishedAt: null })
    .where(and(eq(schema.scheduledTaskRuns.id, runId), eq(schema.scheduledTaskRuns.attempt, attempt), eq(schema.scheduledTaskRuns.status, "running")));
}

async function markGiveUp(runId: string, error: string, now: Date) {
  await db
    .update(schema.scheduledTaskRuns)
    .set({ status: "failed", error: error.slice(0, 500), finishedAt: now, nextAttemptAt: null })
    .where(and(eq(schema.scheduledTaskRuns.id, runId), eq(schema.scheduledTaskRuns.status, "running")));
}

async function runAttempt(task: TaskRow, run: RunRow, now: Date, opts: SchedulerOptions, ctx: SlotCtx = {}): Promise<void> {
  const fresh = await currentTask(task.id);
  if (!fresh || fresh.status !== "active") return;
  task = fresh;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_ATTEMPTS;
  const execute = opts.execute ?? ((row: TaskRow) => defaultExecute(row, ctx));
  const moveClock = !ctx.countryHours;
  try {
    const { summary } = await execute(task, ctx.country ? { country: ctx.country } : undefined);
    await finishSuccess(run.id, summary, now);
    if (moveClock) await advance(task, now);
    log.info("scheduled task done", { id: task.id, slot: run.slot, attempt: run.attempt });
  } catch (e) {
    const message = (e as Error).message || "执行失败";
    log.error("scheduled task failed", { id: task.id, slot: run.slot, attempt: run.attempt, message });
    if (run.attempt >= maxAttempts) {
      await markGiveUp(run.id, message, now);
      if (moveClock) await advance(task, now);
      return;
    }
    const wait = delayAfter(run.attempt, opts);
    if (wait <= 0) {
      const claimed = await db
        .update(schema.scheduledTaskRuns)
        .set({ attempt: run.attempt + 1, startedAt: now, error: "" })
        .where(and(eq(schema.scheduledTaskRuns.id, run.id), eq(schema.scheduledTaskRuns.status, "running"), eq(schema.scheduledTaskRuns.attempt, run.attempt)))
        .returning();
      if (!claimed[0]) return;
      await runAttempt(task, claimed[0], now, opts, ctx);
      return;
    }
    await markRetry(run.id, run.attempt, message, new Date(now.getTime() + wait));
  }
}

async function claimFresh(task: TaskRow, slot: string, now: Date): Promise<RunRow | undefined> {
  const rows = await db
    .insert(schema.scheduledTaskRuns)
    .values({
      id: crypto.randomUUID(),
      userId: task.userId,
      taskId: task.id,
      slot,
      status: "running",
      attempt: 1,
      startedAt: now,
      error: "",
      summary: "",
      createdAt: now,
    })
    .onConflictDoNothing({ target: [schema.scheduledTaskRuns.taskId, schema.scheduledTaskRuns.slot] })
    .returning();
  return rows[0];
}

async function claimRetry(existing: RunRow, now: Date): Promise<RunRow | undefined> {
  const rows = await db
    .update(schema.scheduledTaskRuns)
    .set({ status: "running", attempt: existing.attempt + 1, startedAt: now, error: "", nextAttemptAt: null })
    .where(
      and(
        eq(schema.scheduledTaskRuns.id, existing.id),
        eq(schema.scheduledTaskRuns.status, "retrying"),
        eq(schema.scheduledTaskRuns.attempt, existing.attempt),
        lte(sql`coalesce(${schema.scheduledTaskRuns.nextAttemptAt}, ${existing.startedAt})`, now),
      ),
    )
    .returning();
  return rows[0];
}

async function handleSlot(task: TaskRow, slot: string, now: Date, opts: SchedulerOptions, ctx: SlotCtx = {}) {
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const fresh = await claimFresh(task, slot, now);
  if (fresh) {
    await runAttempt(task, fresh, now, opts, ctx);
    return;
  }

  const existing = await loadRun(task.id, slot);
  if (!existing) return;

  if (existing.status === "succeeded" || existing.status === "failed") {
    if (!ctx.countryHours) await advance(task, now);
    return;
  }

  if (existing.status === "running") {
    const age = now.getTime() - existing.startedAt.getTime();
    if (age < staleMs) return;
    const closed = await db
      .update(schema.scheduledTaskRuns)
      .set({ status: "failed", error: "执行中断，本时间槽不再重跑", finishedAt: now, nextAttemptAt: null })
      .where(and(eq(schema.scheduledTaskRuns.id, existing.id), eq(schema.scheduledTaskRuns.status, "running")))
      .returning({ id: schema.scheduledTaskRuns.id });
    if (closed.length) {
      log.info("scheduled task interrupted, slot closed", { id: task.id, slot });
      if (!ctx.countryHours) await advance(task, now);
    }
    return;
  }

  if (existing.status === "retrying") {
    if (existing.nextAttemptAt && existing.nextAttemptAt.getTime() > now.getTime()) return;
    const again = await claimRetry(existing, now);
    if (again) await runAttempt(task, again, now, opts, ctx);
  }
}

/** 扫完各国后把 runAt 推后一小段，避免每个引擎 tick 都重扫；不推进到“用户时区的下一天”。 */
async function bumpPoll(task: TaskRow, now: Date) {
  const next = new Date(now.getTime() + COUNTRY_POLL_MS);
  await db
    .update(schema.scheduledTasks)
    .set({ runAt: next, status: "active" })
    .where(and(eq(schema.scheduledTasks.id, task.id), eq(schema.scheduledTasks.status, "active"), lte(schema.scheduledTasks.runAt, now)));
}

/**
 * 每个到期国家单独占一个槽 outreach:国家@当地日期。
 * 已经跑过的国家跳过，还没进入当地发送窗口的国家留到后面的扫描，互不挡住。
 */
async function runCountryHours(task: TaskRow, now: Date, opts: SchedulerOptions) {
  try {
    const countries = await listOutreachCountries(task.userId);
    if (!countries.length) {
      const day = now.toISOString().slice(0, 10);
      await handleSlot(task, countrySlotOf("无目标国家", day), now, {
        ...opts,
        execute: async () => ({ summary: NO_TARGET_COUNTRY_SUMMARY }),
      }, { countryHours: true });
    } else {
      for (const country of countries) {
        const work = countryWorkdaySlot(country, now);
        if (!work.due) continue;
        await handleSlot(task, countrySlotOf(country, work.localDate), now, opts, { country, countryHours: true });
      }
    }
  } catch (e) {
    log.error("country hours scan failed", { id: task.id, message: (e as Error).message });
  } finally {
    await bumpPoll(task, now);
  }
}

/** 扫描到期的 active 任务。可注入 execute 便于测试。 */
export async function runDueScheduledTasks(now = new Date(), opts: SchedulerOptions = {}) {
  const due = await db
    .select()
    .from(schema.scheduledTasks)
    .where(and(eq(schema.scheduledTasks.status, "active"), lte(schema.scheduledTasks.runAt, now)))
    .orderBy(asc(schema.scheduledTasks.runAt))
    .limit(20);

  for (const task of due) {
    if (isCountryHoursSchedule(task)) {
      await runCountryHours(task, now, opts);
      continue;
    }
    let slot = "";
    try {
      slot = slotOf(specOf(task), task.runAt);
    } catch (e) {
      log.error("scheduled task schedule invalid", { id: task.id, message: (e as Error).message });
      continue;
    }
    await handleSlot(task, slot, now, opts);
  }
}
