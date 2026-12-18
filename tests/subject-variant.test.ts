import assert from "node:assert/strict";
import { test } from "node:test";
import { pickSubject, subjectVariantIndex, subjectVariantLabel } from "../lib/subject-variant";
import { SUBJECT_SAMPLE_MIN, subjectVariantStats } from "../lib/subject-stats";

test("同一个客户永远拿到同一个标题（重写、重新生成都不换）", () => {
  const a = subjectVariantIndex("Buyer@example.com", 3);
  for (let i = 0; i < 20; i++) assert.equal(subjectVariantIndex("buyer@example.com", 3), a);
  assert.equal(subjectVariantIndex("   BUYER@example.com  ", 3), a);
  // 大小写和空格不该改变分配，否则重写一次就换标题，等于给同一线索重发一封「新」信
  assert.equal(subjectVariantIndex(" buyer@example.com ", 3), a);
});

test("序号永远落在 0..count-1；标题数量异常时不抛错", () => {
  for (let i = 0; i < 500; i++) {
    const v = subjectVariantIndex(`buyer${i}@example.com`, 3);
    assert.ok(v >= 0 && v <= 2, `越界：${v}`);
  }
  assert.equal(subjectVariantIndex("x", 0), 0);
  assert.equal(subjectVariantIndex("x", -1), 0);
  assert.equal(subjectVariantIndex("", 3), 0);
  assert.equal(subjectVariantIndex("x", 1), 0);
});

test("客户量足够时三个标题接近均分（哈希不应偏向某一个）", () => {
  const counts = [0, 0, 0];
  const n = 3000;
  for (let i = 0; i < n; i++) counts[subjectVariantIndex(`lead-${i}@example.com`, 3)]++;
  for (const c of counts) assert.ok(c > n / 3 * 0.8, `分布太偏：${counts.join("/")}`);
  for (const c of counts) assert.ok(c < n / 3 * 1.2, `分布太偏：${counts.join("/")}`);
});

test("取标题：越界和空标题都退回第一个，绝不返回空", () => {
  const three = ["Easier cleaning", "Removable reservoir", "Fewer parts to scrub"];
  assert.equal(pickSubject(three, 0), three[0]);
  assert.equal(pickSubject(three, 1), three[1]);
  assert.equal(pickSubject(three, 2), three[2]);
  assert.equal(pickSubject(three, 5), three[0]);
  assert.equal(pickSubject(["", "只有第二个"], 0), "只有第二个");
  assert.equal(pickSubject([], 1, "兜底标题"), "兜底标题");
});

test("标签：0/1/2 是第几个标题，其它值不冒充分组", () => {
  assert.equal(subjectVariantLabel(0), "第 1 个标题");
  assert.equal(subjectVariantLabel(2), "第 3 个标题");
  assert.equal(subjectVariantLabel(9), "未分组");
});

test("按标题统计：分母只算真发出去的，草稿和排队不进分母", () => {
  const rows = [
    { variant: 0, subject: "A", sent: true, replied: true, interested: true },
    { variant: 0, subject: "A", sent: true, replied: false, interested: false },
    { variant: 0, subject: "A", sent: false, replied: false, interested: false },
    { variant: 1, subject: "B", sent: true, replied: false, interested: false },
  ];
  const [first, second] = subjectVariantStats(rows);
  assert.equal(first.label, "第 1 个标题");
  assert.equal(first.subject, "A");
  assert.equal(first.sent, 2);
  assert.equal(first.replied, 1);
  assert.equal(first.interested, 1);
  assert.equal(first.replyRate, 50);
  assert.equal(first.lowSample, true);
  assert.equal(second.sent, 1);
  assert.equal(second.replyRate, 0);
});

test("按标题统计：一封都没发时回复率是 null，不显示 0%", () => {
  const [row] = subjectVariantStats([{ variant: 2, subject: "C", sent: false, replied: false, interested: false }]);
  assert.equal(row.sent, 0);
  assert.equal(row.replyRate, null);
  assert.equal(row.lowSample, true);
});

test("按标题统计：发满样本线才取消「样本少」", () => {
  const sent = Array.from({ length: SUBJECT_SAMPLE_MIN }, () => ({ variant: 1, subject: "B", sent: true, replied: false, interested: false }));
  const [row] = subjectVariantStats(sent);
  assert.equal(row.sent, SUBJECT_SAMPLE_MIN);
  assert.equal(row.lowSample, false);
  const [justUnder] = subjectVariantStats(sent.slice(0, SUBJECT_SAMPLE_MIN - 1));
  assert.equal(justUnder.lowSample, true);
});

test("脏数据的序号不会凭空造出第四组", () => {
  const rows = subjectVariantStats([
    { variant: 7, subject: "X", sent: true, replied: false, interested: false },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].variant, 0);
});
