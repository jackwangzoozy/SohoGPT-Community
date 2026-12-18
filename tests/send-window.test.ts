import assert from "node:assert/strict";
import { test } from "node:test";
import { countryWorkdaySlot, lookupTimezone, nextSendAt, staggerSendTimes, timezoneForCountry, timezoneGuessedAsUtc, weekendKind } from "../lib/autopilot/send-time";
import { inboxSyncDue } from "../lib/inbox-sync";

test("国家代码、英文和中文都能落到时区，未知国家用 UTC", () => {
  assert.equal(lookupTimezone("SA"), "Asia/Riyadh");
  assert.equal(lookupTimezone("saudi arabia"), "Asia/Riyadh");
  assert.equal(lookupTimezone("沙特阿拉伯"), "Asia/Riyadh");
  assert.equal(lookupTimezone("Kingdom of Saudi Arabia"), "Asia/Riyadh");
  assert.equal(lookupTimezone("U.S."), "America/New_York");
  assert.equal(lookupTimezone("USA"), "America/New_York");
  assert.equal(lookupTimezone("USA (California)"), "America/Los_Angeles");
  assert.equal(lookupTimezone("California"), "America/Los_Angeles");
  assert.equal(lookupTimezone("VN"), "Asia/Ho_Chi_Minh");
  assert.equal(lookupTimezone("德国"), "Europe/Berlin");
  assert.equal(timezoneForCountry("Narnia"), "UTC");
  assert.equal(timezoneGuessedAsUtc("Narnia", ""), true);
  assert.equal(timezoneGuessedAsUtc("德国", ""), false);
  assert.equal(timezoneGuessedAsUtc("Narnia", "Europe/Berlin"), false);
  assert.equal(weekendKind("Kingdom of Saudi Arabia"), "fri-sat");
  assert.equal(weekendKind("阿联酋"), "sat-sun");
  assert.equal(lookupTimezone("Georgia"), "Asia/Tbilisi");
  assert.equal(lookupTimezone("格鲁吉亚"), "Asia/Tbilisi");
  assert.equal(lookupTimezone("USA (Georgia)"), "America/New_York");
  assert.equal(lookupTimezone("Canada (Vancouver)"), "America/Vancouver");
  assert.equal(lookupTimezone("Arizona"), "America/Phoenix");
  assert.equal(lookupTimezone("Phoenix"), "America/Phoenix");
  assert.equal(weekendKind("美国"), "sat-sun");
});

test("沙特周五照发，不再顺延到周日；客户时区覆盖国家时区", () => {
  const friday = new Date("2026-10-16T12:00:00.000Z");
  const saudi = nextSendAt("沙特", friday, "balanced");
  // 利雅得当地 15:00（周五），在 09:00–16:30 窗口内：直接当天发，不顺延
  assert.equal(saudi.toISOString(), "2026-10-16T12:00:00.000Z");

  const tokyo = nextSendAt("美国", new Date("2026-06-02T00:00:00.000Z"), "balanced", { timezone: "Asia/Tokyo" });
  assert.equal(tokyo.toISOString(), "2026-06-02T00:00:00.000Z");
});

test("开发管线跟着对方当地时段，而不是用户时区的固定钟点；周末也跑", () => {
  const tuesday = new Date("2026-06-02T08:00:00.000Z");
  const saudiTue = countryWorkdaySlot("沙特", tuesday);
  assert.equal(saudiTue.due, true);
  assert.equal(saudiTue.localDate, "2026-06-02");
  assert.equal(saudiTue.timezone, "Asia/Riyadh");
  const berlinTue = countryWorkdaySlot("德国", tuesday);
  assert.equal(berlinTue.due, true);
  assert.equal(berlinTue.localDate, "2026-06-02");

  // 当地 07:00 还没到窗口，仍然不跑
  assert.equal(countryWorkdaySlot("沙特", new Date("2026-06-02T04:00:00.000Z")).due, false);
  // 周五（沙特当地周末）现在照跑 —— 只有钟点能拦住
  assert.equal(countryWorkdaySlot("沙特", new Date("2026-10-16T09:00:00.000Z")).due, true);
  const saudiSun = countryWorkdaySlot("沙特", new Date("2026-10-18T06:00:00.000Z"));
  assert.equal(saudiSun.due, true);
  assert.equal(saudiSun.localDate, "2026-10-18");
  assert.equal(countryWorkdaySlot("德国", new Date("2026-10-18T06:00:00.000Z")).due, true);
  assert.equal(countryWorkdaySlot("德国", new Date("2026-10-16T09:00:00.000Z")).due, true);
  assert.equal(countryWorkdaySlot("美国", new Date("2026-06-02T12:30:00.000Z")).due, true);

  const tokyoMorning = countryWorkdaySlot("日本", new Date("2026-06-02T23:30:00.000Z"));
  assert.equal(tokyoMorning.due, true);
  assert.equal(tokyoMorning.localDate, "2026-06-03");
  assert.equal(countryWorkdaySlot("美国", new Date("2026-06-02T23:30:00.000Z")).due, false);
  assert.equal(countryWorkdaySlot("阿联酋", new Date("2026-10-16T09:00:00.000Z")).due, true);
  // 周六（阿联酋当地周末）照跑
  assert.equal(countryWorkdaySlot("阿联酋", new Date("2026-10-17T09:00:00.000Z")).due, true);
});

test("同一时区按节奏错开，不同时区各自排进自己的窗口", () => {
  const now = new Date("2026-06-02T14:00:00.000Z");
  const times = staggerSendTimes(
    [
      { country: "美国" },
      { country: "美国" },
      { country: "德国" },
    ],
    now,
    "balanced",
  );
  assert.equal(times.length, 3);
  assert.equal(times[0]!.toISOString(), now.toISOString());
  assert.ok(times[1]!.getTime() - times[0]!.getTime() >= 59 * 60_000);
  assert.equal(times[2]!.toISOString(), now.toISOString());
});


test("收件同步至少间隔 12 分钟", () => {
  const now = new Date("2026-06-02T00:00:00.000Z");
  assert.equal(inboxSyncDue(null, now), true);
  assert.equal(inboxSyncDue(new Date(now.getTime() - 5 * 60_000), now), false);
  assert.equal(inboxSyncDue(new Date(now.getTime() - 12 * 60_000), now), true);
});
