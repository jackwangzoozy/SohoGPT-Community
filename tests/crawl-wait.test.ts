/**
 * 「还在等官网正文抓完」的判定（写信门禁用）。
 *
 * 同一天的另一个故障（轮次被永久钉死）已改由 `round-gate.ts` 处理：
 * 那里按「这个单元上次发起发现的时间」算，不用单条线索的时间戳 ——
 * `customers` 没有 created_at，`updated_at` 又会被每次补联系方式刷新。
 *
 * 这里保留的是写信前的门禁：抓完了不等；没抓完但已经拖过时限，按「这个站抓不到」处理，也不等。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CRAWL_WAIT_MS, stillWaitingCrawl } from "../lib/autopilot/crawl-wait";

const NOW = new Date("2026-11-22T04:00:00Z").getTime();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

test("正文已经抓到过：不管多久以前导进来的，都不再等", () => {
  assert.equal(stillWaitingCrawl({ crawled: true, updatedAt: ago(1000), now: NOW }), false);
  assert.equal(stillWaitingCrawl({ crawled: true, updatedAt: ago(CRAWL_WAIT_MS * 10), now: NOW }), false);
});

test("刚导进来、正文还在抓：等", () => {
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: ago(0), now: NOW }), true);
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: ago(60_000), now: NOW }), true);
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: ago(CRAWL_WAIT_MS - 1), now: NOW }), true);
});

test("拖过时限还没抓到：不再等（故障现场：mapquest.com 当官网，等了一整天）", () => {
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: ago(CRAWL_WAIT_MS), now: NOW }), false);
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: ago(CRAWL_WAIT_MS + 1), now: NOW }), false);
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: "2026-11-21T00:01:39.000Z", now: NOW }), false);
});

test("时间字段缺失或非法：不能算「还在等」，否则又是无限期阻塞", () => {
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: "", now: NOW }), false);
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: null, now: NOW }), false);
  assert.equal(stillWaitingCrawl({ crawled: false, updatedAt: "not-a-date", now: NOW }), false);
});
