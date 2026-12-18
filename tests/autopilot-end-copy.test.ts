/**
 * 任务结束时的文案口径（`lib/autopilot/end-copy.ts`）。
 *
 * 这条最容易「看起来没问题、用起来误导人」：同一个「已完成」，
 * 达标收工和预算烧完，用户要做的事完全相反（一个什么都不用做，一个要充钱/追加预算）。
 * 2026-11-22 线上就出现过：找到 21 条合格线索、按目标收工，动态写「预算已用完，任务完成」。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { completedCopy, doneChipLabel } from "../lib/autopilot/end-copy";

test("达标完成不能说成预算用完", () => {
  const c = completedCopy("goal");
  assert.match(c.label, /达标/);
  assert.doesNotMatch(c.label, /预算/);
  assert.doesNotMatch(c.detail, /追加预算/);
});

test("预算用完才提示「追加预算」", () => {
  const c = completedCopy("budget");
  assert.match(c.label, /预算已用完/);
  assert.match(c.detail, /追加预算/);
});

test("手动停止给出「继续」的出路", () => {
  const c = completedCopy("stopped");
  assert.match(c.label, /停止/);
  assert.match(c.detail, /继续/);
});

test("老数据没记原因时用任务自己的 endCode 兜底", () => {
  // 2026-11-22 之前的事件 payload 里只有 {reason} 之前的老版本可能干脆没写
  assert.match(completedCopy("", "goal").label, /达标/);
  assert.match(completedCopy("", "budget").label, /预算已用完/);
});

test("实在判定不出来就老实说「没有记录结束原因」，不许默认成预算用完", () => {
  const c = completedCopy("", null);
  assert.equal(c.label, "任务已完成");
  assert.match(c.detail, /没有记录结束原因/);
  assert.doesNotMatch(c.label + c.detail, /预算/);
});

test("卡片徽标：三种原因三种短标签，认不出来就沿用原状态", () => {
  assert.equal(doneChipLabel("goal"), "已达标");
  assert.equal(doneChipLabel("budget"), "预算用完");
  assert.equal(doneChipLabel("stopped"), "已停止");
  assert.equal(doneChipLabel("unknown"), null, "推断不出来的原因不硬编，交给「已完成」");
  assert.equal(doneChipLabel(""), null);
  assert.equal(doneChipLabel(null), null);
});
