import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY_MS, firstMailSent, followDueDate, followState } from "../lib/follow-state";

const nowMs = new Date("2026-11-15T10:00:00Z").getTime();
const now = new Date(nowMs);

test("基准日：已发的信按计划发送时间，未发的按写信时间", () => {
  const sent = { status: "sent", createdAt: "2026-11-01T00:00:00Z", scheduledAt: "2026-11-03T00:00:00Z" };
  assert.equal(followDueDate(sent, 3).toISOString(), "2026-11-06T00:00:00.000Z");
  // 还没发出去：只能说「首封发出后 N 天」，日期就从写信时间推（仅用于展示）
  const draft = { status: "draft", createdAt: "2026-11-01T00:00:00Z", scheduledAt: null };
  assert.equal(followDueDate(draft, 3).toISOString(), "2026-11-04T00:00:00.000Z");
  // sending / unknown 也算出去了：那时信已经在路上
  assert.equal(firstMailSent({ status: "sending", createdAt: "2026-11-01T00:00:00Z" }), true);
  assert.equal(firstMailSent({ status: "queued", createdAt: "2026-11-01T00:00:00Z" }), false);
});

test("基准日容错：日期坏掉时不能算出 Invalid Date 让别人看到 NaN 天", () => {
  const broken = { status: "sent", createdAt: "not-a-date", scheduledAt: "also-bad" };
  const due = followDueDate(broken, 3, now);
  assert.ok(Number.isFinite(due.getTime()));
  assert.equal(due.toISOString(), new Date(nowMs + 3 * DAY_MS).toISOString());
});

test("状态优先级：已发 > 首封未发 > 还有几天 > 今天该发 > 已过期", () => {
  const sentMail = { status: "sent", createdAt: "2026-11-10T00:00:00Z", scheduledAt: "2026-11-10T00:00:00Z" };
  const draftMail = { status: "draft", createdAt: "2026-11-10T00:00:00Z", scheduledAt: null };

  // 已标记已发：不管到期日都不再提示「该发了」
  const already = followState(sentMail, "2026-11-14T00:00:00Z", new Date(nowMs - 5 * DAY_MS), 3, nowMs);
  assert.equal(already.sent, true);
  assert.ok(already.label.startsWith("已发 11-14"), already.label);

  // 首封还没发：只说规则，不算天数
  assert.equal(followState(draftMail, null, new Date(nowMs), 3, nowMs).label, "首封发出后 3 天");

  // 还有 2 天
  const later = followState(sentMail, null, new Date(nowMs + 2 * DAY_MS), 3, nowMs);
  assert.match(later.label, /^2 天后到期/);

  // 当天（不足一天也算当天）
  assert.equal(followState(sentMail, null, new Date(nowMs + 3000), 3, nowMs).label, "今天该发了");

  const late = followState(sentMail, null, new Date(nowMs - 4 * DAY_MS), 3, nowMs);
  assert.match(late.label, /^已到期 4 天/);
  // 已过期和今天都该动手，用同一档颜色
  assert.equal(late.tone, followState(sentMail, null, new Date(nowMs), 3, nowMs).tone);
});
