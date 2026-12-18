import assert from "node:assert/strict";
import test from "node:test";
import { buildIntakePatch, decideIntakeTarget, normalizeExtracted, sameCompanyName } from "../lib/company-intake";

test("公司名比对忽略 Co., Ltd / 空格 / 括号，互相包含也算同一家", () => {
  assert.equal(sameCompanyName("DEMOFEED Co., Ltd", "DemoFeed"), true);
  assert.equal(sameCompanyName("Ningbo Textile (Group) Co., Ltd.", "NINGBO TEXTILE"), true);
  assert.equal(sameCompanyName("DEMOFEED", "Furhaven"), false);
  assert.equal(sameCompanyName("", "DEMOFEED"), false);
});

test("没有当前公司 → 新建", () => {
  const r = decideIntakeTarget({ existing: null, extractedName: "DEMOFEED", readinessPercent: 0 });
  assert.equal(r.mode, "create");
});

test("当前档案基本为空 → 补进当前公司，不另起一家", () => {
  const r = decideIntakeTarget({ existing: { name: "公司 1" }, extractedName: "DEMOFEED", readinessPercent: 0 });
  assert.equal(r.mode, "update");
});

test("档案在正常使用、资料是另一家公司 → 新建，不动现有档案", () => {
  const r = decideIntakeTarget({
    existing: { name: "DEMOFEED", product: "pet brush", description: "15 年工厂" },
    extractedName: "Furhaven Pet",
    readinessPercent: 80,
  });
  assert.equal(r.mode, "create");
  assert.match(r.reason, /另建一家/);
});

test("档案在正常使用、资料就是当前公司 → 补空白字段", () => {
  const r = decideIntakeTarget({
    existing: { name: "DEMOFEED", product: "pet brush", description: "15 年工厂" },
    extractedName: "DemoFeed Co., Ltd",
    readinessPercent: 80,
  });
  assert.equal(r.mode, "update");
});

test("只补空白字段：已有内容进 skipped，绝不被覆盖", () => {
  const existing = { name: "DEMOFEED", product: "old product", markets: '["美国"]', profileEvidence: "[]" };
  const plan = buildIntakePatch(existing, {
    name: "New Name",
    product: "new product",
    advantage: "in-house tooling",
    markets: ["德国", "法国"],
    profileEvidence: ["行业｜官网｜宠物用品"],
  });
  assert.equal(plan.patch.name, undefined);
  assert.equal(plan.patch.product, undefined);
  assert.equal(plan.patch.markets, undefined);
  assert.equal(plan.patch.advantage, "in-house tooling");
  assert.equal(plan.patch.profileEvidence, JSON.stringify(["行业｜官网｜宠物用品"]));
  assert.deepEqual(plan.filled.sort(), ["核心优势", "逐字段证据"].sort());
  assert.deepEqual(plan.skipped.sort(), ["公司名称", "产品信息", "目标市场"].sort());
});

test("模型输出里的空值、超长、非数组都被收口", () => {
  const out = normalizeExtracted({
    name: "  DEMOFEED  ",
    product: "",
    markets: "美国、英国",
    applications: ["dog grooming", "  ", "pet salon"],
    contentExclusions: 123,
  });
  assert.equal(out.name, "DEMOFEED");
  assert.equal(out.product, undefined);
  assert.deepEqual(out.markets, ["美国", "英国"]);
  assert.deepEqual(out.applications, ["dog grooming", "pet salon"]);
  assert.equal(out.contentExclusions, undefined);
});
