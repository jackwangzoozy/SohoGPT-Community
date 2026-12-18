import assert from "node:assert/strict";
import { test } from "node:test";
import { nextSendAt, queuedOnSameLocalDay } from "../lib/autopilot/send-time";
import { spacedSendAt } from "../lib/mail-pacing";

/** 2026-11 纽约是 EST（UTC-5），所以当地 15:00 = UTC 20:00，当地 09:30 = UTC 14:30。 */
const NY = (iso: string) => new Date(iso);

test("当地上午：上午优先不影响当天上午的排期", () => {
  const now = NY("2026-11-26T14:00:00Z"); // 当地 09:00
  assert.equal(nextSendAt("美国", now, "balanced", { preferMorning: true }).toISOString(), now.toISOString());
});

test("当地时间还没到 9 点：仍然排当天 09:30，不要推到明天", () => {
  const now = NY("2026-11-26T13:00:00Z"); // 当地 08:00
  const at = nextSendAt("美国", now, "balanced", { preferMorning: true }).toISOString();
  assert.equal(at, "2026-11-26T14:30:00.000Z");
});

test("当地下午且今天还没排过信：首封推到第二天上午", () => {
  const now = NY("2026-11-26T20:00:00Z"); // 当地 15:00
  // 不加标记：原地顺排，行为跟以前完全一样
  assert.equal(nextSendAt("美国", now, "balanced").toISOString(), now.toISOString());
  // 加了标记：推到 11-27（周五）当地 09:30
  assert.equal(nextSendAt("美国", now, "balanced", { preferMorning: true }).toISOString(), "2026-11-27T14:30:00.000Z");
});

test("今天已经在排信：下午照常作为溢出档，不推明天", () => {
  const now = NY("2026-11-26T20:00:00Z");
  assert.equal(nextSendAt("美国", now, "balanced", { preferMorning: true, todayHasQueue: true }).toISOString(), now.toISOString());
});

test("窗口外（当地夜里）：无论有没有标记都顺延到下一个工作日上午", () => {
  const now = NY("2026-11-27T01:00:00Z"); // 当地 11-26 20:00
  const plain = nextSendAt("美国", now, "balanced").toISOString();
  const morning = nextSendAt("美国", now, "balanced", { preferMorning: true }).toISOString();
  assert.equal(plain, morning);
  assert.equal(morning, "2026-11-27T14:30:00.000Z");
});

test("冲刺节奏也是上午起步（09:05），不会退回到下午", () => {
  const now = NY("2026-11-26T20:00:00Z");
  assert.equal(nextSendAt("美国", now, "sprint", { preferMorning: true }).toISOString(), "2026-11-27T14:05:00.000Z");
});

test("spacedSendAt：下午冷启动时把随机间隔也带进第二天上午", () => {
  const now = NY("2026-11-26T20:00:00Z");
  const at = spacedSendAt("美国", now, "balanced", { preferMorning: true }, () => 0); // 最小间隔 2 分钟
  assert.equal(at.toISOString(), "2026-11-27T14:32:00.000Z");
});

test("spacedSendAt：今天已经有信在排时不误推到明天", () => {
  const now = NY("2026-11-26T20:00:00Z");
  const after = NY("2026-11-26T14:10:00Z"); // 今天当地 09:10 已经排过一封
  const at = spacedSendAt("美国", now, "balanced", { preferMorning: true, after }, () => 0);
  assert.equal(at.toISOString(), "2026-11-26T20:02:00.000Z");
});

test("今天的判定按客户当地日期，不按服务器时区", () => {
  // UTC 11-26 23:00 在纽约还是 11-26 18:00，同一天；但 UTC 已经是 11-27
  assert.equal(queuedOnSameLocalDay(NY("2026-11-26T13:00:00Z"), NY("2026-11-26T23:00:00Z"), "America/New_York"), true);
  assert.equal(queuedOnSameLocalDay(NY("2026-11-25T13:00:00Z"), NY("2026-11-26T23:00:00Z"), "America/New_York"), false);
  assert.equal(queuedOnSameLocalDay(undefined, NY("2026-11-26T23:00:00Z"), "America/New_York"), false);
});
