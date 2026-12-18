import { test } from "node:test";
import assert from "node:assert/strict";
import { backlogPlan, failedWriteError, shouldResumeWriting, summarizeUnwritten, unwrittenReason, writeAttempts } from "../lib/autopilot/unwritten";

const job = (status: string, extra: Partial<{ qualified: boolean | null; emailId: string; error: string }> = {}) => ({
  qualified: true,
  emailId: "",
  error: "",
  status,
  ...extra,
});

test("复现：合格、有邮箱、任务行是 drafted 却没有信，下一轮要拿回来写（以前永远跳过）", () => {
  assert.equal(shouldResumeWriting(job("drafted"), "buyer@xdemo.test"), true);
  assert.equal(unwrittenReason(job("drafted"), "buyer@xdemo.test"), "waiting");
});

test("已经有信、不合格、还在背调的都不算“合格没信”", () => {
  assert.equal(unwrittenReason(job("drafted", { emailId: "m1" }), "a@xdemo.test"), null);
  assert.equal(unwrittenReason(job("unqualified", { qualified: false }), "a@xdemo.test"), null);
  assert.equal(unwrittenReason(job("researched", { qualified: null }), "a@xdemo.test"), null);
});

test("永久性原因不重试：查不到邮箱、归其他品牌、这个邮箱同品牌写过；还在补邮箱的算“待写”", () => {
  assert.equal(unwrittenReason(job("need_contact"), ""), "finding_email");
  assert.equal(unwrittenReason(job("no_email"), ""), "no_email");
  assert.equal(unwrittenReason(job("drafted"), ""), "no_email");
  assert.equal(unwrittenReason(job("owned_elsewhere"), "a@xdemo.test"), "other_brand");
  assert.equal(unwrittenReason(job("duplicate"), "a@xdemo.test"), "duplicate");
  for (const s of ["owned_elsewhere", "duplicate"]) assert.equal(shouldResumeWriting(job(s), "a@xdemo.test"), false);
  assert.equal(shouldResumeWriting(job("need_contact"), "a@xdemo.test"), true, "补到邮箱了：拿回来写");
  assert.equal(shouldResumeWriting(job("need_contact"), ""), false);
});

test("写信失败最多重试 3 次，之后算“写信失败”", () => {
  let err = "";
  for (let i = 1; i <= 3; i++) {
    err = failedWriteError(err, "AI 超时");
    assert.equal(writeAttempts(err), i);
  }
  assert.equal(shouldResumeWriting(job("write_failed", { error: failedWriteError("", "x") }), "a@xdemo.test"), true);
  assert.equal(shouldResumeWriting(job("write_failed", { error: err }), "a@xdemo.test"), false);
  assert.equal(unwrittenReason(job("write_failed", { error: err }), "a@xdemo.test"), "failed");
});

test("汇总：合格 28、有信 20，剩下 8 家按原因拆开", () => {
  const rows = [
    ...Array.from({ length: 20 }, (_, i) => ({ job: job("drafted", { emailId: `m${i}` }), email: "a@xdemo.test" })),
    ...Array.from({ length: 3 }, () => ({ job: job("need_contact"), email: "" })),
    { job: job("owned_elsewhere"), email: "a@xdemo.test" },
    ...Array.from({ length: 4 }, () => ({ job: job("drafted"), email: "a@xdemo.test" })),
  ];
  const s = summarizeUnwritten(rows);
  assert.deepEqual(s, { total: 8, pending: 7, closed: 1, finding_email: 3, finding_person: 0, no_email: 0, email_hold: 0, other_brand: 1, duplicate: 0, failed: 0, waiting: 4 });
});

test("复现：各渠道都查不到邮箱的算“已结束”，不算“没写完”（以前追加预算后永远有“没写信”）", () => {
  const rows = [
    ...Array.from({ length: 8 }, (_, i) => ({ job: job("drafted", { emailId: `m${i}` }), email: "a@xdemo.test" })),
    ...Array.from({ length: 5 }, () => ({ job: job("no_email"), email: "" })),
  ];
  const s = summarizeUnwritten(rows);
  assert.equal(s.pending, 0, "没有还会写的");
  assert.equal(s.closed, 5);
  assert.equal(s.no_email, 5);
});

test("预算只够写已合格的：不找新公司；等写的占满预算时补邮箱也停", () => {
  assert.deepEqual(backlogPlan({ lettersLeft: 12, waiting: 0, findingEmail: 0 }), { prospect: true, contact: true });
  assert.deepEqual(backlogPlan({ lettersLeft: 3, waiting: 1, findingEmail: 2 }), { prospect: false, contact: true });
  assert.deepEqual(backlogPlan({ lettersLeft: 3, waiting: 3, findingEmail: 2 }), { prospect: false, contact: false });
  assert.deepEqual(backlogPlan({ lettersLeft: 0, waiting: 0, findingEmail: 0 }), { prospect: false, contact: false });
});

test("在找负责人的算“待写信”，不会被当成可以马上写的捡走（0065）", () => {
  assert.equal(unwrittenReason(job("need_person"), "info@xdemo.test"), "finding_person");
  assert.equal(shouldResumeWriting(job("need_person"), "info@xdemo.test"), false);
  const s = summarizeUnwritten([{ job: job("need_person"), email: "info@xdemo.test" }]);
  assert.equal(s.pending, 1);
  assert.equal(s.finding_person, 1);
});
