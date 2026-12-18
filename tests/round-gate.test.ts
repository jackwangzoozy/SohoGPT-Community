/**
 * 2026-11-22 线上故障回归：托管停止 4 小时不再找新线索。
 *
 * 现场：一家公司的官网字段被填成 `https://mapquest.com`（目录站），正文永远抓不完。
 * 旧规则要求 backlog=0 才翻下一轮，于是一个单元永远停在 round 0；
 * 而 round 0 的启动键 10:56 就全用过了，每个 tick 都判「已经启动过」直接跳过 ——
 * 不发采集、不写事件，界面只剩「等待采集结果」。
 *
 * 新规则：上一个轮次等太久（默认 30 分钟没发起过新发现）就强制翻篇；
 * 但有采集在跑时不翻，避免和手上的抓取抢同一批公司。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { nextRound, ROUND_STALL_MS, stallLeftMs } from "../lib/autopilot/round-gate";

const NOW = new Date("2026-11-22T04:00:00Z").getTime();

test("还没跑过：从第 0 轮开始", () => {
  assert.equal(nextRound({ lastRound: -1, backlog: 0, active: 0, lastStartAt: 0, now: NOW }), 0);
  assert.equal(nextRound({ lastRound: -1, backlog: 5, active: 1, lastStartAt: NOW, now: NOW }), 0);
});

test("上一轮处理干净了：翻下一轮", () => {
  assert.equal(nextRound({ lastRound: 0, backlog: 0, active: 0, lastStartAt: NOW - 60_000, now: NOW }), 1);
});

test("还有没抓完的、刚开始不久：先等", () => {
  assert.equal(nextRound({ lastRound: 0, backlog: 1, active: 0, lastStartAt: NOW - 60_000, now: NOW }), 0);
});

test("故障现场：backlog 卡着 1 家，但已经 4 小时没发起新发现 → 必须翻篇", () => {
  assert.equal(nextRound({ lastRound: 0, backlog: 1, active: 0, lastStartAt: NOW - 4 * 3600_000, now: NOW }), 1);
  assert.equal(nextRound({ lastRound: 0, backlog: 9, active: 0, lastStartAt: NOW - ROUND_STALL_MS - 1, now: NOW }), 1);
});

test("刚好到点才翻，差一毫秒都不翻", () => {
  assert.equal(nextRound({ lastRound: 2, backlog: 3, active: 0, lastStartAt: NOW - ROUND_STALL_MS, now: NOW }), 2);
  assert.equal(nextRound({ lastRound: 2, backlog: 3, active: 0, lastStartAt: NOW - ROUND_STALL_MS - 1, now: NOW }), 3);
});

test("有采集在跑：不管等多久都不翻（不跟手上的抓取抢同一批公司）", () => {
  assert.equal(nextRound({ lastRound: 0, backlog: 0, active: 2, lastStartAt: NOW - 4 * 3600_000, now: NOW }), 0);
});

test("没有计时起点（从没发起过）：不按卡住处理，避免空库一路翻轮次", () => {
  assert.equal(nextRound({ lastRound: 1, backlog: 4, active: 0, lastStartAt: 0, now: NOW }), 1);
});

test("剩余等待时间用于界面提示", () => {
  assert.equal(stallLeftMs(0), 0);
  assert.equal(stallLeftMs(NOW - 10 * 60_000, NOW), ROUND_STALL_MS - 10 * 60_000);
  assert.equal(stallLeftMs(NOW - 4 * 3600_000, NOW), 0);
});
