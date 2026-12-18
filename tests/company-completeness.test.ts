import assert from "node:assert/strict";
import test from "node:test";
import { COMPANY_COMPLETENESS_FIELDS, companyCompleteness } from "../lib/company-completeness";

/** 口径对齐 sohogpt 的 profileReadiness：10 项等权，每项 10 分 */
const full = {
  website: "demofeed.com",
  industry: "宠物用品",
  description: "15 年宠物美容工具制造",
  product: "pin brush\nslicker brush",
  applications: ["dog grooming", "pet salon"],
  buyerPersonas: ["美国宠物用品进口商"],
  advantage: "自有模具车间，CE/ROHS 齐全",
  differentiators: "7 天打样",
  markets: ["美国", "英国"],
  profileEvidence: ["行业｜官网｜宠物用品"],
};

test("10 项各 10 分，加起来必须正好 100", () => {
  assert.equal(COMPANY_COMPLETENESS_FIELDS.length, 10);
  const total = COMPANY_COMPLETENESS_FIELDS.reduce((sum, field) => sum + field.weight, 0);
  assert.equal(total, 100);
});

test("字段全填满就是 100%，结论是「核心销售语境与证据已经齐全」", () => {
  const result = companyCompleteness(full);
  assert.equal(result.percent, 100);
  assert.equal(result.note, "核心销售语境与证据已经齐全");
  assert.deepEqual(result.missing, []);
});

test("没有公司时是 0%，并且把所有项都列为缺", () => {
  const result = companyCompleteness(null);
  assert.equal(result.percent, 0);
  assert.equal(result.missing.length, COMPANY_COMPLETENESS_FIELDS.length);
});

test("只填官网、行业、公司介绍 = 30%，缺项按表单顺序排", () => {
  const result = companyCompleteness({ website: "a.com", industry: "B", description: "C" });
  assert.equal(result.percent, 30);
  assert.equal(result.missing[0], "产品线");
  assert.ok(result.missing.includes("目标市场"));
});

test("列表字段空数组 / 只有空行不算填，其余照算", () => {
  const result = companyCompleteness({ ...full, applications: [], buyerPersonas: ["  ", ""], markets: "\n\n" });
  assert.equal(result.percent, 70);
  assert.ok(result.missing.includes("应用场景"));
  assert.ok(result.missing.includes("客户画像"));
  assert.ok(result.missing.includes("目标市场"));
});

test("逐字段证据为空时，填了「信息来源 / 优势证据」也算来源证据齐", () => {
  assert.equal(companyCompleteness({ ...full, profileEvidence: [], profileSource: "官网 about 页" }).percent, 100);
  assert.equal(companyCompleteness({ ...full, profileEvidence: [], profileSource: "" }).percent, 90);
});

test("markets 传的是库里的 JSON 字符串也认（GET 与工具两条路共用一套解析）", () => {
  assert.equal(companyCompleteness({ ...full, markets: '["美国","英国"]' }).percent, 100);
});

test("只有空格不算填写", () => {
  const result = companyCompleteness({ ...full, website: "   ", advantage: "  " });
  assert.equal(result.percent, 80);
  assert.deepEqual(result.missing, ["官网", "可核实优势"]);
});
