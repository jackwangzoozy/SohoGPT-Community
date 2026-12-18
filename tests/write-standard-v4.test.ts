import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleWriteMessages, STYLE_VERSION } from "../lib/write-email";
import { brandProfileGaps } from "../lib/brand-gaps";

test("v4 通用标准：真实身份、当前产品、证据分级与固定身份句允许复用，生成提示没有相反要求", () => {
  const messages = assembleWriteMessages({
    company: { name: "Pet Platform", product: "slow feeder bowls", mainCategories: "slow feeder bowls", brandPositioning: "B2B wholesale platform", advantage: "small runs", description: "", website: "", signature: "" },
    lead: { companyName: "Pet Shop", country: "US", website: "", email: "buyer@pet-shop.test" },
    research: { business: "A retail pet shop", fitScore: 70, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "ready" },
  });
  const system = messages[0]!.content;
  const data = JSON.parse(messages[1]!.content);
  assert.equal(STYLE_VERSION, "v5");
  assert.match(system, /写作标准 v5/);
  assert.match(data.instruction, /写作标准 v5/);
  assert.match(system, /不要求固定第几句介绍我方/);
  assert.equal(data.company.brandPositioning, "B2B wholesale platform");
  assert.match(system, /中弱证据只陈述事实/);
  assert.match(system, /可以沿用简短段落结构和真实品牌身份句/);
  assert.doesNotMatch(data.instruction, /年份 \+ 2–3 个品类/);
  assert.doesNotMatch(system, /信不能共用骨架/);
});

test("v4 托管准备提示不再要求成立年份、两三个品类，已有完整签名不要求拆填签名人", () => {
  assert.deepEqual(brandProfileGaps({ name: "Pet Platform", product: "slow feeder bowls", foundedYear: null, mainCategories: "", senderName: "", website: "https://example.test", signature: "Jordan\nPet Platform Sales Team" }), []);
});
