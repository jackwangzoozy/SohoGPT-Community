/**
 * 中文业务词 → 英文检索输入，以及它分别怎么喂给 Hunter / Exa。
 *
 * 两条必须守住的性质：
 *   1. 品类词没有静态表（卖家随时换品类），中文一律实时翻译；翻译失败就缺席，绝不把中文下推。
 *   2. 静态表只管「买家角色 + 国家」，且不含任何行业假设（不出现 hotel / hospitality 这类默认品类）。
 *
 * 背景（2026-11 实测）：中文原样下推给 Hunter 时零召回、只剩地名生效，
 * 捞回来的是 Riyadh Air、利雅得市政厅、吉达大学。
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  businessTerms,
  buyerObjective,
  buyerRoleEn,
  chineseSegments,
  countryEnglish,
  englishTerms,
  exaCompanyQuery,
  resetTermCache,
  splitTerms,
} from "../lib/business-terms";
import { searchCompanies } from "../lib/search";

const realFetch = globalThis.fetch;
const CJK = /[\u3400-\u9fff]/;

/** 不调模型的翻译桩：返回给定映射，其余缺席 */
const fakeTranslate = (map: Record<string, string>) => async (items: string[]) =>
  Object.fromEntries(items.filter((i) => map[i]).map((i) => [i, map[i]!]));

/** 宠物喂食用品这条真实业务线的英文词（模拟模型返回） */
const PET = {
  宠物喂食用品: "pet feeding supplies, pet bowls, pet feeders",
};

test("中文买家角色译成英文角色词（行业属性靠子串命中，不写死在表里）", () => {
  assert.deepEqual(buyerRoleEn("进口商/分销商"), ["importer", "distributor"]);
  assert.deepEqual(buyerRoleEn("批发商"), ["wholesaler"]);
  // 行业词不进表：宠物/酒店/任何行业都靠「分销商」子串命中
  assert.deepEqual(buyerRoleEn("宠物用品分销商"), ["distributor"]);
  assert.deepEqual(buyerRoleEn("酒店用品分销商"), ["distributor"]);
  // 已经是英文的原样保留
  assert.deepEqual(buyerRoleEn("distributor"), ["distributor"]);
  // 认不出来的角色不返回中文
  assert.deepEqual(buyerRoleEn("某个没见过的身份"), []);
});

test("品类没有静态表：中文一律等待翻译，英文原样透传", () => {
  // 英文直接可用
  assert.deepEqual(englishTerms("pet bowls, pet feeders"), ["pet bowls", "pet feeders"]);
  assert.deepEqual(chineseSegments("pet bowls, 宠物喂食用品"), ["宠物喂食用品"]);
  // 中文品类不会凭空变出英文
  assert.deepEqual(englishTerms("宠物喂食用品"), []);
  assert.deepEqual(splitTerms("猫碗、狗碗"), ["猫碗", "狗碗"]);
});

test("businessTerms：品类靠模型实时翻译，换成任意新品类都成立", async () => {
  const t = await businessTerms({
    buyerType: "进口商/分销商",
    product: "宠物喂食用品",
    translate: fakeTranslate(PET),
  });
  // 模型给 3 个说法，取前 3；买家角色在后
  assert.deepEqual(t.products, ["pet feeding supplies", "pet bowls", "pet feeders"]);
  assert.deepEqual(t.roles, ["importer", "distributor"]);
  assert.deepEqual(t.keywords, ["pet feeding supplies", "pet bowls", "pet feeders", "importer", "distributor"]);
  assert.deepEqual(t.missing, []);
  for (const k of t.keywords) assert.doesNotMatch(k, CJK, `关键词不该含中文：${k}`);

  // 换一个完全没见过的品类：只要模型能翻，链路照样成立
  const other = await businessTerms({
    buyerType: "批发商",
    product: "太阳能庭院灯",
    translate: fakeTranslate({ 太阳能庭院灯: "solar garden lights, solar yard lights" }),
  });
  assert.deepEqual(other.products, ["solar garden lights", "solar yard lights"]);
  assert.deepEqual(other.roles, ["wholesaler"]);
});

test("businessTerms：翻译失败时品类缺席并记进 missing，绝不把中文下推", async () => {
  const t = await businessTerms({ buyerType: "进口商", product: "宠物喂食用品", translate: fakeTranslate({}) });
  assert.deepEqual(t.products, []);
  assert.deepEqual(t.keywords, ["importer"], "品类缺失时只剩角色词");
  assert.deepEqual(t.missing, ["宠物喂食用品"]);
});

test("businessTerms：买家角色静态表没收录时也交给模型", async () => {
  const t = await businessTerms({
    buyerType: "宠物医院",
    product: "宠物喂食用品",
    translate: fakeTranslate({ 宠物医院: "veterinary clinic", ...PET }),
  });
  assert.deepEqual(t.roles, ["veterinary clinic"]);
  assert.ok(t.products.length > 0);
});

test("businessTerms：英文输入不被翻译，多段中文按段翻", async () => {
  const t = await businessTerms({
    buyerType: "distributor",
    product: "pet bowls, 猫碗, 自动喂食器",
    translate: fakeTranslate({ 猫碗: "cat bowls", 自动喂食器: "automatic feeders" }),
  });
  assert.deepEqual(t.roles, ["distributor"]);
  // 英文段在前，中文段译完接上，总量截到 3
  assert.deepEqual(t.products, ["pet bowls", "cat bowls", "automatic feeders"]);
});

test("Exa 画像句：像在描述一家公司，地区在句尾，无行业假设、无中文", async () => {
  const pet = exaCompanyQuery({
    roles: ["importer", "distributor"],
    productPhrase: "pet feeding supplies, pet bowls and pet feeders",
    cities: ["Riyadh", "Jeddah"],
    countryEn: "Saudi Arabia",
  });
  assert.equal(pet, "importer and distributor of pet feeding supplies, pet bowls and pet feeders in Riyadh, Jeddah, Saudi Arabia");

  // 没有品类词时不能补一个默认品类（以前补的是 hospitality supplies，换品类就全错）
  const bare = exaCompanyQuery({ roles: [], productPhrase: "", cities: ["利雅得"], countryEn: "" });
  assert.equal(bare, "distributor or wholesaler");
  assert.doesNotMatch(bare, CJK);
  assert.doesNotMatch(bare, /hotel|hospitality/i);
});

test("objective 只写正面描述，不写 exclude，也不假设行业", () => {
  const o = buyerObjective({ productPhrase: "pet feeding supplies", countryEn: "Saudi Arabia" });
  assert.match(o, /^Companies in Saudi Arabia that buy pet feeding supplies/);
  assert.doesNotMatch(o, /exclude/i);
  assert.doesNotMatch(o, /hotel|hospitality/i);
  // 没有品类时用中性说法，不编行业
  const bare = buyerObjective({ productPhrase: "", countryEn: "Saudi Arabia" });
  assert.match(bare, /these products/);
  assert.doesNotMatch(bare, /hotel|hospitality/i);
});

test("国家名自动翻成英文；翻不出来返回空串而不是中文", async () => {
  assert.equal(await countryEnglish("沙特"), "Saudi Arabia");
  assert.equal(await countryEnglish("SA"), "Saudi Arabia");
  assert.equal(await countryEnglish("Saudi Arabia"), "Saudi Arabia");
  assert.equal(await countryEnglish("坦桑尼亚", fakeTranslate({ 坦桑尼亚: "tanzania" })), "tanzania");
  assert.equal(await countryEnglish("坦桑尼亚", fakeTranslate({})), "");
});

// 1129：Hunter 已删除，三条「Hunter 请求体」用例一并移除（Exa 的 query/objective 用例保留）

test("searchCompanies：Exa 没有地区过滤，拿到总部信息后在本地按国家筛", async () => {
  process.env.EXA_API_KEY = "test-exa";
  process.env.SOHOGPT_COMPANY_SEARCH_PROVIDER = "exa";
  const seen: Record<string, unknown>[] = [];
  const company = (name: string, domain: string, country?: string) => ({
    title: name,
    url: `https://${domain}`,
    entities: [{ type: "company", properties: { name, description: "x", headquarters: country ? { country } : {} } }],
  });
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(String(init.body)));
    return new Response(
      JSON.stringify({
        results: [
          company("Pet World Trading Est.", "petworld.com.sa", "Saudi Arabia"),
          company("Gulf Pet Supplies", "gulfpet.sa", "Saudi Arabia"),
          company("Pet Pro Australia", "petpro.com.au", "Australia"),
          // 总部信息缺失：保留，别因为数据不全把真买家丢掉
          company("No HQ Co", "nohq.sa"),
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const outcome = await searchCompanies({
    query: "distributor of pet feeding supplies in Riyadh, Saudi Arabia",
    count: 10,
    rawCount: 30,
    countryIso: "SA",
    country: "Saudi Arabia",
    city: "Riyadh",
  });

  // Exa 超出 10 条要按条加钱，所以取多少由调用方算好传进来，不能被默认拉满
  assert.equal(seen[0]!.numResults, 30);
  assert.deepEqual(
    outcome.items.map((x) => x.domain),
    ["petworld.com.sa", "gulfpet.sa", "nohq.sa"],
  );
  assert.equal(outcome.provider, "exa");
});
