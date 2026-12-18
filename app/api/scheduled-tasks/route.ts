import { authed, schema } from "@/lib/tenancy";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { clampThreshold } from "@/lib/lead-score";
import {
  DEFAULT_SCHEDULE_LABEL,
  DEFAULT_SCHEDULED_TIME,
  DEFAULT_TIMEZONE,
  PRESETS,
  assertTimezone,
  isCountryHoursSchedule,
  isScheduleLabel,
  nextOccurrence,
  parseScheduledTime,
  presetById,
  zonedParts,
} from "@/lib/schedule";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function presentTask(t: {
  id: string;
  preset: string;
  title: string;
  description: string;
  prompt: string;
  scheduleLabel: string;
  scheduledTime: string;
  timezone: string;
  status: string;
  runAt: Date;
  createdAt: Date;
  scoreThreshold: number;
}) {
  return {
    id: t.id,
    preset: t.preset,
    title: t.title,
    description: t.description,
    prompt: t.prompt,
    scheduleLabel: t.scheduleLabel,
    scheduledTime: t.scheduledTime,
    timezone: t.timezone,
    status: t.status,
    runAt: t.runAt,
    createdAt: t.createdAt,
    scoreThreshold: t.scoreThreshold ?? 70,
  };
}

export const GET = authed(async ({ t }) => {
  const tasks = await t.scheduledTasks.list({ orderBy: desc(schema.scheduledTasks.createdAt) });
  const runs = await t.scheduledTaskRuns.list({ orderBy: desc(schema.scheduledTaskRuns.createdAt), limit: 50 });
  return Response.json({
    tasks: tasks.map(presentTask),
    runs: runs.map((r) => ({
      id: r.id,
      taskId: r.taskId,
      slot: r.slot,
      status: r.status,
      attempt: r.attempt,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      nextAttemptAt: r.nextAttemptAt,
      error: r.error,
      summary: r.summary,
      createdAt: r.createdAt,
    })),
    presets: PRESETS,
  });
});

const Body = z.object({
  action: z.enum(["create-custom", "create", "update", "set-status", "delete"]),
  id: z.string().optional(),
  preset: z.string().trim().max(40).optional(),
  title: z.string().trim().max(80).optional(),
  description: z.string().trim().max(500).optional(),
  prompt: z.string().max(8000).optional(),
  scheduleLabel: z.string().trim().max(20).optional(),
  scheduledTime: z.string().trim().max(8).optional(),
  timezone: z.string().trim().max(60).optional(),
  status: z.enum(["active", "paused"]).optional(),
  scoreThreshold: z.number().int().min(0).max(100).optional(),
  /** 旧接口的绝对时间；等价于一次任务 */
  when: z.string().optional(),
});

export const POST = authed(async ({ t: repo, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const b = parsed.data;

  if (b.action === "create-custom" || b.action === "create") {
    const preset = b.preset ? presetById(b.preset) : undefined;
    if (b.preset && !preset) return Response.json({ error: "未知预设" }, { status: 400 });
    const title = b.title || preset?.title || "";
    let prompt = b.prompt ?? preset?.prompt ?? "";
    if (!prompt.trim() && b.action === "create") prompt = title;
    const description = b.description ?? preset?.description ?? "";
    let scheduleLabel = b.scheduleLabel || preset?.scheduleLabel || DEFAULT_SCHEDULE_LABEL;
    let scheduledTime = resolveScheduledTime(b.scheduledTime, preset?.scheduledTime, scheduleLabel);
    const timezone = b.timezone || preset?.timezone || DEFAULT_TIMEZONE;
    if (!title) return Response.json({ error: "请填写任务名称" }, { status: 400 });
    if (!prompt.trim()) return Response.json({ error: "请填写给 AI 的任务指令" }, { status: 400 });
    let runAt: Date | undefined;
    if (b.when) {
      const when = Date.parse(b.when);
      if (!Number.isFinite(when)) return Response.json({ error: "请填写有效执行时间" }, { status: 400 });
      scheduleLabel = b.scheduleLabel || "一次";
      try {
        assertTimezone(timezone);
        const p = zonedParts(new Date(when), timezone);
        scheduledTime = `${String(p.hh).padStart(2, "0")}:${String(p.mm).padStart(2, "0")}`;
      } catch (e) {
        return Response.json({ error: (e as Error).message }, { status: 400 });
      }
      runAt = new Date(when);
    }
    const countryHours = isCountryHoursSchedule({ scheduleLabel });
    const now = new Date();
    if (countryHours && !b.when) {
      scheduledTime = "";
      try {
        assertTimezone(timezone);
      } catch (e) {
        return Response.json({ error: (e as Error).message }, { status: 400 });
      }
      if (!runAt || runAt.getTime() <= now.getTime()) runAt = now;
    } else {
      if (!isScheduleLabel(scheduleLabel)) return Response.json({ error: "不支持的重复规则" }, { status: 400 });
      try {
        parseScheduledTime(scheduledTime);
        assertTimezone(timezone);
      } catch (e) {
        return Response.json({ error: (e as Error).message }, { status: 400 });
      }
      if (!runAt || runAt.getTime() <= now.getTime()) {
        runAt = nextOccurrence({ scheduleLabel, scheduledTime, timezone }, now);
      }
    }
    const id = crypto.randomUUID();
    await repo.scheduledTasks.insert({
      id,
      preset: preset?.id ?? "",
      title,
      description,
      prompt: prompt.trim(),
      scheduleLabel,
      scheduledTime,
      timezone,
      runAt,
      status: "active",
      createdAt: now,
      scoreThreshold: clampThreshold(b.scoreThreshold),
    });
    return Response.json({ ok: true, id });
  }

  if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
  const task = await repo.scheduledTasks.get(b.id);
  if (!task) return Response.json({ error: "任务不存在" }, { status: 404 });

  if (b.action === "delete") {
    await repo.atomic(async (s) => {
      await s.scheduledTaskRuns.removeWhere(eq(schema.scheduledTaskRuns.taskId, task.id));
      await s.scheduledTasks.remove(task.id);
    });
    return Response.json({ ok: true });
  }

  if (b.action === "set-status") {
    if (!b.status) return Response.json({ error: "缺少状态" }, { status: 400 });
    const patch: { status: "active" | "paused"; runAt?: Date } = { status: b.status };
    if (b.status === "active" && task.runAt.getTime() <= Date.now()) {
      const spec = { scheduleLabel: task.scheduleLabel, scheduledTime: task.scheduledTime, timezone: task.timezone };
      patch.runAt = isCountryHoursSchedule(spec) ? new Date() : nextOccurrence(spec, new Date());
    }
    await repo.scheduledTasks.update(task.id, patch);
    if (b.status === "paused") {
      await repo.emails.updateWhere(and(eq(schema.emails.scheduledTaskId, task.id), eq(schema.emails.status, "queued"))!, {
        status: "draft",
        scheduledAt: null,
        error: "定时任务已暂停，已退回草稿",
      });
    }
    return Response.json({ ok: true });
  }

  const scheduleLabel = b.scheduleLabel ?? task.scheduleLabel;
  let scheduledTime = (b.scheduledTime ?? task.scheduledTime).slice(0, 5);
  const timezone = b.timezone ?? task.timezone;
  const countryHours = isCountryHoursSchedule({ scheduleLabel });
  if (countryHours) {
    scheduledTime = "";
    try {
      assertTimezone(timezone);
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 400 });
    }
  } else {
    if (!isScheduleLabel(scheduleLabel)) return Response.json({ error: "不支持的重复规则" }, { status: 400 });
    try {
      parseScheduledTime(scheduledTime);
      assertTimezone(timezone);
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 400 });
    }
  }
  const prompt = b.prompt ?? task.prompt;
  if (!prompt.trim()) return Response.json({ error: "请填写给 AI 的任务指令" }, { status: 400 });
  const scheduleChanged = scheduleLabel !== task.scheduleLabel || scheduledTime !== task.scheduledTime || timezone !== task.timezone;
  const nextRun = countryHours ? new Date() : nextOccurrence({ scheduleLabel, scheduledTime, timezone }, new Date());
  await repo.scheduledTasks.update(task.id, {
    preset: b.preset ?? task.preset,
    title: b.title ?? task.title,
    description: b.description ?? task.description,
    prompt: prompt.trim(),
    scheduleLabel,
    scheduledTime,
    timezone,
    ...(b.scoreThreshold != null ? { scoreThreshold: clampThreshold(b.scoreThreshold) } : {}),
    ...(scheduleChanged ? { runAt: nextRun } : {}),
  });
  return Response.json({ ok: true });
});

/** 显式钟点优先。按对方工作时间且没填钟点时保持为空，不要回落到 09:00 或 16:00。 */
function resolveScheduledTime(explicit: string | undefined, presetTime: string | undefined, scheduleLabel: string) {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim().slice(0, 5);
  if (isCountryHoursSchedule({ scheduleLabel })) return "";
  if (presetTime && presetTime.trim()) return presetTime.trim().slice(0, 5);
  return DEFAULT_SCHEDULED_TIME;
}
