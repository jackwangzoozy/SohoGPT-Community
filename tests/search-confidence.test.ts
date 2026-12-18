/**
 * 搜索层的纯逻辑：自动发信闸门（1129 Hunter 删除后只剩这部分）。
 * 不打网络、不碰数据库。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { emailNeedsHumanReview } from "../lib/write-email";

// 1129：Hunter 已删除，hunterConfidence 映射随之移除；可信度闸门本身仍由下面两条用例守

test("只有 verified 允许自动发信；空值保持旧行为", () => {
  assert.equal(emailNeedsHumanReview("verified"), false);
  assert.equal(emailNeedsHumanReview("accept_all"), true);
  assert.equal(emailNeedsHumanReview("public_found"), true, "Tavily 网页搜到的必须人工确认");
  assert.equal(emailNeedsHumanReview("inferred"), true);
  assert.equal(emailNeedsHumanReview("unverified"), true);
  assert.equal(emailNeedsHumanReview(""), false, "手工录入/历史数据不拦");
  assert.equal(emailNeedsHumanReview(null), false);
  assert.equal(emailNeedsHumanReview(undefined), false);
});

test("人工确认过的邮箱放行，之后不再逐封拦", () => {
  const at = new Date("2026-11-14T09:00:00Z");
  // Tavily 拿到 public_found → 用户确认一次 → 继续按步骤发
  assert.equal(emailNeedsHumanReview("public_found", at), false);
  assert.equal(emailNeedsHumanReview("accept_all", at), false);
  assert.equal(emailNeedsHumanReview("inferred", at), false);
  // 没有确认时间就还得人工确认
  assert.equal(emailNeedsHumanReview("public_found", null), true);
  // 非法时间不算确认（getTime() 是 NaN），不能因为脏数据把闸门放开
  assert.equal(emailNeedsHumanReview("public_found", new Date("not-a-date")), true);
  assert.equal(emailNeedsHumanReview("public_found", ""), true);
});
