import assert from "node:assert/strict";
import { test } from "node:test";
import { COUNTRY_HOURS_LABEL, countrySlotOf, isCountryHoursSchedule, nextOccurrence, presetById, recommendSendAt, slotOf, zonedTimeToUtc } from "../lib/schedule";

test("每天 09:00 Asia/Shanghai = 01:00 UTC，过点则顺延到次日", () => {
  const spec = { scheduleLabel: "每天", scheduledTime: "09:00", timezone: "Asia/Shanghai" };
  const before = nextOccurrence(spec, new Date("2026-06-02T00:00:00.000Z"));
  assert.equal(before.toISOString(), "2026-06-02T01:00:00.000Z");
  const after = nextOccurrence(spec, new Date("2026-06-02T01:00:00.000Z"));
  assert.equal(after.toISOString(), "2026-06-03T01:00:00.000Z");
  assert.equal(slotOf(spec, before), "每天@2026-06-02T09:00");
});

test("America/New_York 冬夏令时的 09:00 换算不同", () => {
  const spec = { scheduleLabel: "每天", scheduledTime: "09:00", timezone: "America/New_York" };
  assert.equal(nextOccurrence(spec, new Date("2026-01-15T13:00:00.000Z")).toISOString(), "2026-01-15T14:00:00.000Z");
  assert.equal(nextOccurrence(spec, new Date("2026-07-15T12:00:00.000Z")).toISOString(), "2026-07-15T13:00:00.000Z");
});

test("工作日跳过周末", () => {
  const spec = { scheduleLabel: "工作日", scheduledTime: "09:00", timezone: "Asia/Shanghai" };
  // 2026-06-06 是周六，08:00 上海
  const next = nextOccurrence(spec, new Date("2026-06-06T00:00:00.000Z"));
  assert.equal(next.toISOString(), "2026-06-08T01:00:00.000Z");
});

test("自动客户开发默认按对方工作时间，不默认 16:00", () => {
  const preset = presetById("auto-outreach");
  assert.equal(preset?.scheduleLabel, COUNTRY_HOURS_LABEL);
  assert.equal(preset?.scheduledTime, "");
  assert.match(preset?.description || "", /当地时段/);
  assert.match(preset?.description || "", /周末照发/);
  assert.equal(isCountryHoursSchedule({ scheduleLabel: COUNTRY_HOURS_LABEL }), true);
  assert.equal(isCountryHoursSchedule({ scheduleLabel: "每天" }), false);
  assert.equal(countrySlotOf("沙特", "2026-06-02"), "outreach:沙特@2026-06-02");
  assert.throws(
    () => nextOccurrence({ scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "16:00", timezone: "Asia/Shanghai" }, new Date()),
    /重复规则/,
  );
});

test("无效时区与时间被拒绝", () => {
  assert.throws(() => nextOccurrence({ scheduleLabel: "每天", scheduledTime: "09:00", timezone: "Not/AZone" }, new Date()), /无效时区/);
  assert.throws(() => nextOccurrence({ scheduleLabel: "每天", scheduledTime: "25:00", timezone: "Asia/Shanghai" }, new Date()), /HH:mm/);
  assert.throws(() => nextOccurrence({ scheduleLabel: "每小时", scheduledTime: "09:00", timezone: "Asia/Shanghai" }, new Date()), /重复规则/);
});

test("推荐发送时间：上海工作日上午延后 2 分钟，周末推到下周一 09:00", () => {
  const weekday = recommendSendAt("CN", "Asia/Shanghai", new Date("2026-06-02T02:00:00.000Z"));
  assert.equal(weekday.toISOString(), "2026-06-02T02:02:00.000Z");
  const weekend = recommendSendAt("美国", "Asia/Shanghai", new Date("2026-06-06T15:00:00.000Z"));
  assert.equal(weekend.toISOString(), "2026-06-08T13:00:00.000Z");
});

test("墙钟换算往返", () => {
  const utc = zonedTimeToUtc(2026, 3, 9, 9, 0, "America/New_York");
  assert.equal(utc.toISOString(), "2026-03-09T13:00:00.000Z");
});
