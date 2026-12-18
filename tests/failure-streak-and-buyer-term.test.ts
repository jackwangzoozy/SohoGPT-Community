/**
 * 两项行为改动的回归测试。
 *
 * 守住两件事：
 *  1. 失败连击只在「零进展 + 确实有失败」时加一 —— 正常等米下锅不能被算成失败，
 *     不然 FAILURE_LIMIT=3 的自动暂停会误杀正在正常等待的任务；
 *  2. 被截断的中文品类词（`宠物连锁零售采购（Pet retail`）不能再原样流到英文搜索服务。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { nextFailureStreak, FAILURE_LIMIT } from "../lib/autopilot/budget";
import { cleanTerm } from "../lib/business-terms";

test("失败连击：只有零进展且真失败才加一", () => {
  // 有进展 → 归零（一整轮都在补邮箱也算进展，所以不能只在扣费那一刻归零）
  assert.equal(nextFailureStreak({ current: 2, progressed: true, failures: 5 }), 0);
  // 零进展 + 有失败 → 加一
  assert.equal(nextFailureStreak({ current: 0, progressed: false, failures: 1 }), 1);
  assert.equal(nextFailureStreak({ current: 2, progressed: false, failures: 3 }), FAILURE_LIMIT);
  // 零进展但没有任何失败（线索写完了、在等采集）→ 保持不动，这是正常等待
  assert.equal(nextFailureStreak({ current: 1, progressed: false, failures: 0 }), 1);
});

test("截断的中文品类词：残缺括号要去掉，但括号里的字要留下", () => {
  assert.equal(cleanTerm("宠物连锁零售采购（Pet retail"), "宠物连锁零售采购 Pet retail");
  // 配对完整的括号原样保留
  assert.equal(cleanTerm("Importer (food & beverage)"), "Importer (food & beverage)");
  // 两端空白与多余空格
  assert.equal(cleanTerm("   pet   retail  "), "pet retail");
  assert.equal(cleanTerm(""), "");
});
