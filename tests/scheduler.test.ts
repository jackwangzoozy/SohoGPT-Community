import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import { GET, POST } from "../app/api/scheduled-tasks/route";
import { slotOf } from "../lib/schedule";
import { runDueScheduledTasks } from "../lib/scheduler";
import { schema } from "../lib/db";
import { tenant } from "../lib/tenancy";

describe("定时任务", { concurrency: 1 }, () => {
before(setupDb);
after(teardownDb);

const NOW = new Date("2026-06-02T01:00:00.000Z");

async function insertTask(userId: string, runAt = NOW) {
  const id = crypto.randomUUID();
  await tenant(userId).scheduledTasks.insert({
    id,
    title: "每日草稿",
    description: "",
    prompt: "写草稿",
    preset: "",
    scheduleLabel: "每天",
    scheduledTime: "09:00",
    timezone: "Asia/Shanghai",
    runAt,
    status: "active",
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
  });
  return id;
}

test("GET 返回 tasks、runs、presets；创建默认每天 09:00 上海", async () => {
  const u = await createUser();
  const created = await call(POST, "POST", "/api/scheduled-tasks", {
    cookie: u.cookie,
    body: { action: "create-custom", title: "早报", prompt: "汇总新线索" },
  });
  assert.equal(created.status, 200);
  const got = await call(GET, "GET", "/api/scheduled-tasks", { cookie: u.cookie });
  assert.equal(got.status, 200);
  const tasks = got.json.tasks as { title: string; scheduleLabel: string; scheduledTime: string; timezone: string; prompt: string }[];
  const mine = tasks.find((t) => t.title === "早报");
  assert.ok(mine);
  assert.equal(mine.scheduleLabel, "每天");
  assert.equal(mine.scheduledTime, "09:00");
  assert.equal(mine.timezone, "Asia/Shanghai");
  assert.equal(mine.prompt, "汇总新线索");
  assert.ok(Array.isArray(got.json.runs));
  assert.ok((got.json.presets as { id: string }[]).some((p) => p.id === "daily-new-leads"));

  const bad = await call(POST, "POST", "/api/scheduled-tasks", {
    cookie: u.cookie,
    body: { action: "create-custom", title: "x", prompt: "y", timezone: "Mars/Base" },
  });
  assert.equal(bad.status, 400);

  const id = (await tenant(u.id).scheduledTasks.list()).find((t) => t.title === "早报")!.id;
  assert.equal((await call(POST, "POST", "/api/scheduled-tasks", { cookie: u.cookie, body: { action: "set-status", id, status: "paused" } })).status, 200);
  assert.equal((await tenant(u.id).scheduledTasks.get(id))?.status, "paused");
  assert.equal((await call(POST, "POST", "/api/scheduled-tasks", {
    cookie: u.cookie,
    body: { action: "update", id, scheduleLabel: "工作日", scheduledTime: "10:30", prompt: "只读汇总" },
  })).status, 200);
  const updated = await tenant(u.id).scheduledTasks.get(id);
  assert.equal(updated?.scheduleLabel, "工作日");
  assert.equal(updated?.scheduledTime, "10:30");
  assert.equal((await call(POST, "POST", "/api/scheduled-tasks", { cookie: u.cookie, body: { action: "delete", id } })).status, 200);
  assert.equal(await tenant(u.id).scheduledTasks.get(id), undefined);
});

test("同一时间槽只执行一次，并行认领也不会跑第二次", async () => {
  const u = await createUser();
  const id = await insertTask(u.id);
  let calls = 0;
  const execute = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 30));
    return { summary: "done" };
  };
  await Promise.all([
    runDueScheduledTasks(NOW, { execute }),
    runDueScheduledTasks(NOW, { execute }),
  ]);
  assert.equal(calls, 1);
  await runDueScheduledTasks(NOW, { execute });
  assert.equal(calls, 1, "重启或再次 tick 不重跑已成功的槽");
  const task = await tenant(u.id).scheduledTasks.get(id);
  assert.equal(task?.runAt.toISOString(), "2026-06-03T01:00:00.000Z");
  const runs = await tenant(u.id).scheduledTaskRuns.list();
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "succeeded");
});

test("失败会重试，超过次数后放弃并推进到下一次", async () => {
  const u = await createUser();
  const id = await insertTask(u.id);
  let calls = 0;
  await runDueScheduledTasks(NOW, {
    maxAttempts: 2,
    retryDelayMs: 0,
    execute: async () => {
      calls += 1;
      throw new Error("模型暂时不可用");
    },
  });
  assert.equal(calls, 2);
  const runs = await tenant(u.id).scheduledTaskRuns.list();
  assert.equal(runs[0]?.status, "failed");
  assert.match(runs[0]?.error ?? "", /模型暂时不可用/);
  const task = await tenant(u.id).scheduledTasks.get(id);
  assert.equal(task?.runAt.toISOString(), "2026-06-03T01:00:00.000Z");
  calls = 0;
  await runDueScheduledTasks(NOW, { execute: async () => { calls += 1; return { summary: "no" }; } });
  assert.equal(calls, 0, "放弃后的同一槽不再执行");
});

test("执行中断的槽标记失败且不再重跑", async () => {
  const u = await createUser();
  const id = await insertTask(u.id);
  const task = await tenant(u.id).scheduledTasks.get(id);
  const slot = slotOf(
    { scheduleLabel: task!.scheduleLabel, scheduledTime: task!.scheduledTime, timezone: task!.timezone },
    task!.runAt,
  );
  await tenant(u.id).scheduledTaskRuns.insert({
    id: crypto.randomUUID(),
    taskId: id,
    slot,
    status: "running",
    attempt: 1,
    startedAt: new Date(NOW.getTime() - 20 * 60_000),
    error: "",
    summary: "",
    createdAt: new Date(NOW.getTime() - 20 * 60_000),
  });
  let calls = 0;
  await runDueScheduledTasks(NOW, {
    staleMs: 60_000,
    execute: async () => {
      calls += 1;
      return { summary: "should-not" };
    },
  });
  assert.equal(calls, 0);
  const run = (await tenant(u.id).scheduledTaskRuns.list())[0];
  assert.equal(run?.status, "failed");
  assert.match(run?.error ?? "", /不再重跑/);
  assert.equal((await tenant(u.id).scheduledTasks.get(id))?.runAt.toISOString(), "2026-06-03T01:00:00.000Z");
});

test("等待重试的槽在时间未到时不执行", async () => {
  const u = await createUser();
  await insertTask(u.id);
  let calls = 0;
  await runDueScheduledTasks(NOW, {
    retryDelayMs: 60_000,
    execute: async () => {
      calls += 1;
      throw new Error("later");
    },
  });
  assert.equal(calls, 1);
  await runDueScheduledTasks(new Date(NOW.getTime() + 10_000), {
    retryDelayMs: 60_000,
    execute: async () => {
      calls += 1;
      return { summary: "too soon" };
    },
  });
  assert.equal(calls, 1);
  await runDueScheduledTasks(new Date(NOW.getTime() + 60_000), {
    retryDelayMs: 60_000,
    execute: async () => {
      calls += 1;
      return { summary: "retried" };
    },
  });
  assert.equal(calls, 2);
  const run = (await tenant(u.id).scheduledTaskRuns.list()).find((r) => r.summary === "retried");
  assert.equal(run?.status, "succeeded");
  assert.equal(run?.attempt, 2);
});

test("schema 导出含执行记录表", () => {
  assert.equal(schema.scheduledTaskRuns.taskId.name, "task_id");
});

test("自动客户开发预设按对方工作时间创建，手动钟点仍可用", async () => {
  const u = await createUser();
  const created = await call(POST, "POST", "/api/scheduled-tasks", {
    cookie: u.cookie,
    body: { action: "create", preset: "auto-outreach" },
  });
  assert.equal(created.status, 200);
  const task = (await tenant(u.id).scheduledTasks.list()).find((row) => row.preset === "auto-outreach");
  assert.ok(task);
  assert.equal(task?.scheduleLabel, "按对方工作时间");
  assert.equal(task?.scheduledTime, "");
  assert.ok(task && Math.abs(task.runAt.getTime() - Date.now()) < 10_000);

  await tenant(u.id).scheduledTasks.update(task!.id, { runAt: new Date("2020-01-01T00:00:00.000Z"), status: "paused" });
  const resumed = await call(POST, "POST", "/api/scheduled-tasks", {
    cookie: u.cookie,
    body: { action: "set-status", id: task!.id, status: "active" },
  });
  assert.equal(resumed.status, 200);
  const back = await tenant(u.id).scheduledTasks.get(task!.id);
  assert.equal(back?.status, "active");
  assert.ok(back && Math.abs(back.runAt.getTime() - Date.now()) < 10_000);

  const manual = await call(POST, "POST", "/api/scheduled-tasks", {
    cookie: u.cookie,
    body: { action: "create", preset: "auto-outreach", scheduleLabel: "每天", scheduledTime: "16:00", timezone: "Asia/Shanghai" },
  });
  assert.equal(manual.status, 200);
  const overridden = (await tenant(u.id).scheduledTasks.list()).find((row) => row.id === String(manual.json.id));
  assert.equal(overridden?.scheduleLabel, "每天");
  assert.equal(overridden?.scheduledTime, "16:00");

  const cleared = await call(POST, "POST", "/api/scheduled-tasks", {
    cookie: u.cookie,
    body: { action: "update", id: overridden!.id, scheduleLabel: "按对方工作时间", scheduledTime: "" },
  });
  assert.equal(cleared.status, 200);
  const again = await tenant(u.id).scheduledTasks.get(overridden!.id);
  assert.equal(again?.scheduleLabel, "按对方工作时间");
  assert.equal(again?.scheduledTime, "");
});
});
