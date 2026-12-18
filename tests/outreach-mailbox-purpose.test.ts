import assert from "node:assert/strict";
import { test } from "node:test";
import { betterEmail, emailKind, rankEmails, sharedMailbox } from "../lib/email-kind";

test("0108 用途排除：隐私、法务、招聘、积分奖励和系统地址不能成为开发信候选", () => {
  const excluded = ["privacypolicy", "privacy-policy", "legal", "billing", "careers", "rewards", "no-reply", "abuse", "unsubscribe", "press"];
  for (const local of excluded) {
    const email = `${local}@buyer.test`;
    assert.deepEqual(rankEmails([email]), [], email);
    assert.equal(betterEmail(email, "info@buyer.test"), false, email);
    assert.equal(sharedMailbox(email), true, email);
  }
});

test("0108 采购用途优先于看似个人的未知地址；服务邮箱排在普通联系邮箱之后", () => {
  assert.deepEqual(rankEmails(["it.manager@buyer.test", "support@buyer.test", "info@buyer.test", "purchasing@buyer.test"]),
    ["purchasing@buyer.test", "it.manager@buyer.test", "info@buyer.test", "support@buyer.test"]);
  assert.equal(betterEmail("procurement@buyer.test", "john@buyer.test"), true);
  assert.equal(betterEmail("finance@buyer.test", "info@buyer.test"), false);
});

test("0108 姓名与地域邮箱保持现有识别，不凭供应商样式推断已验证", () => {
  assert.equal(emailKind("adrienne.sullivan@buyer.test"), "personal");
  assert.equal(emailKind("sales.uk@buyer.test"), "department");
  assert.deepEqual(rankEmails(["INFO@buyer.test", "info@buyer.test"]), ["info@buyer.test"]);
});
