import { test } from "node:test";
import assert from "node:assert/strict";
import { groupApprovals, resolveThreshold } from "../lib/approval-groups";

const mk = (id: string, score: number | null, email = `${id}@xdemo.test`, verified = true) => ({
  id, score, email, mail: { emailContact: { needsReview: false, coldRecipient: { autoEligible: verified } } },
});

test("一键通过按任务合格线，不再写死 80", () => {
  const g = groupApprovals([mk("a", 72), mk("b", 65), mk("c", 90)], 70);
  assert.equal(g.threshold, 70);
  assert.deepEqual(g.bulk.map((x) => x.id), ["c", "a"]);
  assert.deepEqual(g.below.map((x) => x.id), ["b"]);
});

test("合格线 85 时只有 85 分以上进一键通过", () => {
  const g = groupApprovals([mk("a", 72), mk("c", 90)], 85);
  assert.deepEqual(g.bulk.map((x) => x.id), ["c"]);
  assert.deepEqual(g.below.map((x) => x.id), ["a"]);
});

test("低于合格线的信仍然列出来，没分数的也算低于合格线", () => {
  const g = groupApprovals([mk("a", null), mk("b", 40)], 70);
  assert.equal(g.above.length, 0);
  assert.deepEqual(g.below.map((x) => x.id), ["b", "a"]);
});

test("缺收件邮箱的信不进一键通过", () => {
  const g = groupApprovals([mk("a", 95, "")], 70);
  assert.equal(g.above.length, 1);
  assert.equal(g.bulk.length, 0);
});

test("高匹配分不能把未验证或仅人工转交的名单加入一键通过", () => {
  const g = groupApprovals([mk("unknown", 98, "casey@buyer.test", false), mk("verified", 83)], 70);
  assert.deepEqual(g.bulk.map(x => x.id), ["verified"]);
});

test("没设合格线时用默认 70", () => {
  assert.equal(resolveThreshold(undefined), 70);
  assert.equal(resolveThreshold(null), 70);
  assert.equal(resolveThreshold("abc"), 70);
  assert.equal(resolveThreshold(85), 85);
  assert.equal(resolveThreshold(130), 100);
});
