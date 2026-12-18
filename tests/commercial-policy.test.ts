import assert from "node:assert/strict";
import { test } from "node:test";
import { commercialPolicyIssues } from "../lib/commercial-policy";
import { parseModelEmail, validateChatDraft } from "../lib/write-email";

test("免费样品政策覆盖常见同义承诺、否定句和引文", () => {
  const policy = { freeSamples: "forbid" as const };
  for (const text of ["We can send complimentary samples.", "Samples at no cost are available.", "We do not charge for samples.", "免费寄样", "Muestras gratuitas", "Échantillons gratuits", "Kostenlose Muster", "Campioni gratuiti"]) {
    assert.ok(commercialPolicyIssues(text, policy).length, text);
  }
  for (const text of ["We do not offer free samples.", "No free samples are available.", "我们不提供免费样品。", "Paid samples are available.", "No ofrecemos muestras gratuitas.", "No free samples, but pricing is available.", "Paid samples are available.\nOn Monday Sarah wrote:\n> Can you send free samples?"]) {
    assert.deepEqual(commercialPolicyIssues(text, policy), [], text);
  }
  assert.ok(commercialPolicyIssues("We do not offer free samples, but we can send complimentary samples.", policy).length);
});

test("商业政策按品牌配置，未批准的其他限制不自动启用", () => {
  assert.deepEqual(commercialPolicyIssues("Free shipping and complimentary samples."), []);
  assert.deepEqual(commercialPolicyIssues("Free shipping is available.", { freeSamples: "forbid" }), []);
  assert.ok(commercialPolicyIssues("Our own factory produces these bowls.", { sellerRole: "platform" }).length);
  assert.deepEqual(commercialPolicyIssues("Our own factory produces these bowls.", { sellerRole: "manufacturer" }), []);
});

test("商业政策同样检查生成跟进和对话草稿", () => {
  const commercialPolicy = { freeSamples: "forbid" as const };
  const parsed = parseModelEmail(JSON.stringify({
    subjects: ["Feeding range options", "Slow feeder bowls", "Product selection"],
    body: "Your store carries slow feeders. We supply pet feeding bowls. Would a product list be useful?",
    personalization: "根据客户经营慢食碗推荐同类产品", follow1: "We can send complimentary samples.", follow2: "", followPlan: null,
  }), "pet feeding bowls", { commercialPolicy });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.follow1, "");
    assert.match(parsed.followDropped.join(" "), /免费样品/);
  }
  assert.match(validateChatDraft({ subject: "Feeding range", body: "We can send complimentary samples.", commercialPolicy }).blocking.join(" "), /免费样品/);
});
