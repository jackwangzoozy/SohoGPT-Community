/**
 * 0127：按日配额铺排期（纯函数，不发信、不碰数据库）。
 *
 * 为什么值得钉死：排期跨度算错不会报任何错，只会让 189 封待发信「安静地排到明年」。
 * 2026-12-01 实际发生过 —— 用户看到日上限 80，队列却铺到 2027-01-04。
 * 下面的断言把「跨度 = ceil(总数/每日配额)」这件事固定住。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { planDailySlots, DELIVERY_GAP_MIN_MS, DELIVERY_GAP_MAX_MS } from "../lib/mail-pacing";

/** 固定随机源，避免测试抖动：取中点，间隔恒为 (2+15)/2 ≈ 8.5 分钟 */
const midpoint = () => 0.5;
const localOf = (d: Date, offMinutes = 480) => new Date(d.getTime() + offMinutes * 60_000).toISOString();
const dayOf = (d: Date, offMinutes = 480) => localOf(d, offMinutes).slice(0, 10);

test("189 封按 80/天铺，只跨 3 个自然日", () => {
  const now = new Date("2026-12-01T09:37:00Z"); // = 17:37 +08
  const slots = planDailySlots(189, { perDay: 80, now, todayEndHour: 24, random: midpoint });
  assert.equal(slots.length, 189);
  const days = [...new Set(slots.map((d) => dayOf(d)))];
  assert.deepEqual(days, ["2026-12-01", "2026-12-02", "2026-12-03"]);
});

test("每天都不超过日配额", () => {
  const now = new Date("2026-12-01T09:37:00Z");
  const slots = planDailySlots(189, { perDay: 80, now, todayEndHour: 24, random: midpoint });
  const perDay = new Map<string, number>();
  for (const s of slots) perDay.set(dayOf(s), (perDay.get(dayOf(s)) || 0) + 1);
  for (const [day, n] of perDay) assert.ok(n <= 80, day + " 排了 " + n + " 封，超过 80");
  // 第一天从「现在」起算、最后一天可能不满，中间那几天必须装满
  const middle = [...perDay.values()].slice(1, -1);
  for (const n of middle) assert.ok(n > 74, "中间的日子不该有明显空档，实际 " + n);
  // 今天只用剩下的时间，落在 40~50 封之间（17:37 起、间隔约 8.5 分钟）
  const first = [...perDay.values()][0];
  assert.ok(first >= 40 && first <= 50, "今天应能排 40~50 封，实际 " + first);
});

test("所有时刻都在未来，且严格递增", () => {
  const now = new Date("2026-12-01T09:37:00Z");
  const slots = planDailySlots(60, { perDay: 80, now, todayEndHour: 24, random: midpoint });
  assert.ok(slots[0].getTime() > now.getTime(), "第一封必须晚于现在");
  for (let i = 1; i < slots.length; i++) assert.ok(slots[i].getTime() > slots[i - 1].getTime(), "第 " + i + " 封没有递增");
});

test("间隔落在 2–15 分钟之间", () => {
  const now = new Date("2026-12-02T00:00:00Z"); // = 08:00 +08
  const slots = planDailySlots(40, { perDay: 80, now, random: Math.random });
  for (let i = 1; i < slots.length; i++) {
    const gap = slots[i].getTime() - slots[i - 1].getTime();
    assert.ok(gap >= DELIVERY_GAP_MIN_MS, "间隔过短：" + gap);
    assert.ok(gap <= DELIVERY_GAP_MAX_MS + 1, "间隔过长：" + gap);
  }
});

test("第二天不在凌晨开跑：落在当地早上 hourStart 之后", () => {
  const now = new Date("2026-12-01T15:00:00Z"); // = 23:00 +08，今天已过截止
  const slots = planDailySlots(10, { perDay: 80, now, hourStart: 8, hourEnd: 20, random: midpoint });
  assert.equal(dayOf(slots[0]), "2026-12-02");
  const hhmm = localOf(slots[0]).slice(11, 16);
  assert.ok(hhmm >= "08:00" && hhmm <= "08:30", "第二天应该从 08:00 左右开始，实际 " + hhmm);
});

test("空队列不炸", () => {
  assert.deepEqual(planDailySlots(0, { perDay: 80, now: new Date() }), []);
});
