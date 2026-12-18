/**
 * 行业锚点：检索词必须带上「宠物」这类行业限定，否则 "bowls & plates" 在英文里就是餐具。
 *
 * 背景（2026-11-27 宠物慢食碗任务）：product 写成 "Slow feeder bowls & plates"，
 * 买家类型里的"宠物"只用来抽角色词（distributor / wholesaler）就被丢掉了，
 * Exa 画像句变成 "distributor of slow feeder bowls & plates in Los Angeles" ——
 * 召回 12 家餐饮用品批发商，合格 0 家，全部被判「产品不是核心采购品类」。
 *
 * 这里守三条性质：
 *   1. 品类短语不带行业词时，用档案的 industry 补一个锚点；
 *   2. 已经带了的绝不重复（不能出现 pet pet bowls）；
 *   3. 没有 industry 时行为与改版前完全一致（老任务不受影响）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { anchorFor, businessTerms, industryAnchor } from "../lib/business-terms";
import { anchoredSearchStrings, customsWordOf, customsWords } from "../lib/autopilot/prospect";

const fakeTranslate = (map: Record<string, string>) => async (items: string[]) =>
  Object.fromEntries(items.filter((i) => map[i]).map((i) => [i, map[i]!]));

test("industryAnchor：泛词尾巴去掉，只留定语", () => {
  assert.equal(industryAnchor("pet supplies"), "pet");
  assert.equal(industryAnchor("pet products"), "pet");
  assert.equal(industryAnchor("Pet Accessories"), "pet");
  assert.equal(industryAnchor("pet"), "pet");
  // 不能过度截词：stainless 不是行业
  assert.equal(industryAnchor("stainless steel kitchenware"), "stainless steel kitchenware");
  assert.equal(industryAnchor("hotel linen"), "hotel linen");
  assert.equal(industryAnchor(""), "");
});

test("businessTerms：品类不带行业词时前置锚点", async () => {
  const t = await businessTerms({
    buyerType: "宠物用品批发分销商",
    product: "Slow feeder bowls & plates",
    industry: "宠物用品",
    translate: fakeTranslate({ 宠物用品: "pet supplies" }),
  });
  assert.equal(t.anchor, "pet");
  assert.equal(t.products[0], "pet slow feeder bowls & plates");
  // 锚点不占品类名额：仍然是 1 个品类词 + 2 个角色词
  assert.deepEqual(t.products, ["pet slow feeder bowls & plates"]);
  assert.match(t.productPhrase, /^pet slow feeder bowls & plates/);
  // 角色词照旧（"批发分销商" 只命中较长的"分销商"，不会同时算成批发商）
  assert.deepEqual(t.roles, ["distributor"]);
});

test("businessTerms：品类已自带行业词时不重复加", async () => {
  const t = await businessTerms({
    buyerType: "宠物用品分销商",
    product: "pet slow feeder bowls",
    industry: "宠物用品",
    translate: fakeTranslate({ 宠物用品: "pet supplies" }),
  });
  assert.equal(t.anchor, "pet");
  assert.equal(t.products[0], "pet slow feeder bowls");
});

test("businessTerms：没有 industry 时行为与改版前一致", async () => {
  const t = await businessTerms({
    buyerType: "进口商/分销商",
    product: "Slow feeder bowls & plates",
    translate: fakeTranslate({}),
  });
  assert.equal(t.anchor, "");
  assert.equal(t.products[0], "slow feeder bowls & plates");
  assert.deepEqual(t.roles, ["importer", "distributor"]);
});

test("businessTerms：中文品类 + 中文行业，两个都翻对之后才拼", async () => {
  const t = await businessTerms({
    buyerType: "批发商",
    product: "慢食碗盘",
    industry: "宠物用品",
    translate: fakeTranslate({ 宠物用品: "pet supplies", 慢食碗盘: "slow feeder bowls, puzzle bowls" }),
  });
  assert.equal(t.products[0], "pet slow feeder bowls");
  assert.equal(t.anchor, "pet");
});

test("anchorFor：中文行业翻成英文锚点，英文原样归一", async () => {
  assert.equal(await anchorFor("宠物用品", fakeTranslate({ 宠物用品: "pet supplies" })), "pet");
  assert.equal(await anchorFor("pet supplies", fakeTranslate({})), "pet");
  assert.equal(await anchorFor("", fakeTranslate({})), "");
  // 翻不出来就返回空串，绝不把中文当锚点下推
  assert.equal(await anchorFor("宠物用品", fakeTranslate({})), "");
});

test("海关查询词：营销词改写成报关品名，且与任务关键词一对一", () => {
  const q = customsWords(["slow feeder bowl", "anti gulp dog bowl", "slow feeder insert"], "pet");
  // 一对一，不合并、不扩张：三个关键词还是三个查询
  assert.equal(q.length, 3);
  // 慢食碗 → pet bowl（不是 "slow feeder bowl"，避免命中工业振动盘）
  assert.equal(q[0], "pet bowl");
  // 自带动物词的只砍形容词
  assert.equal(q[1], "dog bowl");
  assert.equal(q[2], "pet insert");
  assert.equal(customsWordOf("anti gulp dog bowl", "pet"), "dog bowl");
});

test("海关查询词：没有行业锚点时保持原词，轮换语义不变", () => {
  // 档案没填行业的任务行为必须和改版前完全一样（老测试钉死了这条）
  assert.equal(customsWordOf("pet feeder", ""), "pet feeder");
  assert.equal(customsWordOf("slow feeder bowl", ""), "slow feeder bowl");
  assert.deepEqual(customsWords(["pet feeder", "pet bed"], ""), ["pet feeder", "pet bed"]);
});

test("地图搜索串：带行业锚点，已经带了的不重复，没有锚点时原样", () => {
  // 2026-11-27：地图 actor 收到裸词 "slow feeder bowls & plates"，Google 按字面理解成餐具，
  // 24 条搜索词里 8 条没有行业词，捞回一堆餐厅用品商（42 家不合格里 8 家来自地图）
  assert.deepEqual(
    anchoredSearchStrings(["slow feeder bowls & plates", "pet bowls", "distributor"], "pet"),
    ["pet slow feeder bowls & plates", "pet bowls", "pet distributor"],
  );
  // 没有行业（档案没填）时行为与改版前一致
  assert.deepEqual(anchoredSearchStrings(["slow feeder bowl"], ""), ["slow feeder bowl"]);
  // 前置之后撞车的词只留一个
  assert.deepEqual(anchoredSearchStrings(["pet bowl", "bowl"], "pet"), ["pet bowl"]);
});
