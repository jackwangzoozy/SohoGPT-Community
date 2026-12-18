import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { buyerSuggestionsFor, clipSuggestion, FALLBACK_BUYERS, parseSuggestions } from "../lib/buyer-suggest";
import { countryIso, countryLocation } from "../lib/markets";

before(setupDb);
after(teardownDb);

test("解析模型返回：去重、截断、最多 6 条，坏 JSON 返回空", () => {
  const list = parseSuggestions('说明文字 [{"type":"酒店用品分销商","reason":"转卖给多家酒店"},{"type":"酒店用品分销商","reason":"重复"},{"type":"酒店开业采购公司","reason":"整批采购"},{"type":"a"},{"type":"b"},{"type":"c"},{"type":"d"}]');
  assert.deepEqual(list.map((x) => x.type), ["酒店用品分销商", "酒店开业采购公司", "a", "b", "c", "d"]);
  assert.deepEqual(parseSuggestions("not json"), []);
});

test("按品牌推荐：第一次调模型并缓存，资料不变不再调用，资料改了重新推荐", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.companies.insert({ id: "co", name: "HEMU", product: "hotel bed linen", description: "factory", advantage: "", website: "", signature: "", createdAt: new Date() });
  let calls = 0;
  const complete = async () => {
    calls++;
    return JSON.stringify([
      { type: "酒店用品分销商", reason: "转卖给多家酒店，量大" },
      { type: "酒店开业采购公司", reason: "新酒店整批采购" },
    ]);
  };
  const first = await buyerSuggestionsFor(u.id, "co", { complete: complete as never });
  assert.equal(first.source, "ai");
  assert.equal(first.suggestions[0]!.type, "酒店用品分销商");
  const again = await buyerSuggestionsFor(u.id, "co", { complete: complete as never });
  assert.equal(again.source, "cache");
  assert.equal(calls, 1);
  await t.companies.update("co", { product: "hotel towels" });
  const changed = await buyerSuggestionsFor(u.id, "co", { complete: complete as never });
  assert.equal(changed.source, "ai");
  assert.equal(calls, 2);
});

test("按产品线推荐：不同品类各问一次模型，切回同一品类命中缓存，不传就按公司产品线", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.companies.insert({
    id: "paw", name: "DEMOFEED", product: "slow feeder bowls\nwater fountains", description: "pet factory",
    advantage: "", website: "", signature: "", createdAt: new Date(),
  });
  const seen: string[] = [];
  const complete = async (messages: unknown) => {
    const raw = JSON.stringify(messages);
    seen.push(/slow feeder|water fountains/.exec(raw)?.[0] ?? "none");
    return JSON.stringify([{ type: "宠物用品批发商", reason: "批量进货" }]);
  };

  // 选了「喂食器」：模型看到的产品文本就是这一条，不是公司整坨
  const feeder = await buyerSuggestionsFor(u.id, "paw", { product: "slow feeder bowls", complete: complete as never });
  assert.equal(feeder.source, "ai");
  assert.equal(feeder.product, "slow feeder bowls", "返回的产品口径要是选中的那条，界面靠它显示");
  assert.equal(seen.at(-1), "slow feeder", "送给模型的产品必须是选中的品类");

  // 同一品类再来一次：命中缓存，不再花钱
  const again = await buyerSuggestionsFor(u.id, "paw", { product: "slow feeder bowls", complete: complete as never });
  assert.equal(again.source, "cache");
  assert.equal(seen.length, 1);

  // 换成「饮水机」：指纹变了，必须重新问，不能拿喂食器的推荐凑数
  const fountain = await buyerSuggestionsFor(u.id, "paw", { product: "water fountains", complete: complete as never });
  assert.equal(fountain.source, "ai");
  assert.equal(seen.length, 2);
  assert.equal(seen.at(-1), "water fountains");

  // 不传品类：退回公司档案里的全部产品线（公司设置页这类老入口的行为）
  await buyerSuggestionsFor(u.id, "paw", { complete: complete as never });
  assert.equal(seen.length, 3);
  assert.match(seen.at(-1) ?? "", /slow feeder|water fountains/);
});

test("模型失败或没有公司资料：给通用默认，不报错", async () => {
  const u = await createUser();
  const none = await buyerSuggestionsFor(u.id, "");
  assert.equal(none.source, "fallback");
  assert.deepEqual(none.suggestions, FALLBACK_BUYERS);
  const t = tenant(u.id);
  await t.companies.insert({ id: "c2", name: "X", product: "pumps", description: "", advantage: "", website: "", signature: "", createdAt: new Date() });
  const failing = async () => {
    throw new Error("down");
  };
  const r = await buyerSuggestionsFor(u.id, "c2", { complete: failing as never });
  assert.equal(r.source, "fallback");
});

test("新增国家能映射到地图检索用的英文名和国家码", () => {
  assert.equal(countryLocation("加拿大"), "Canada");
  assert.equal(countryIso("印度尼西亚"), "ID");
  assert.equal(countryLocation("韩国"), "South Korea");
});

/*
 * 0128 回归：括号残缺的建议词不许留在库里。
 *
 * 工单现场：建议词被硬切到 20 字，正好切在全角括号中间，得到
 * 「宠物用品批发分销商（采购自动喂食器、饮水」—— 左括号在、右括号没了。
 * 这个词建任务时被 cleanTerm() 洗成空格，市场计划原文与清洗值对不上，
 * 界面报「市场计划与当前品牌、国家或买家类型不一致」，托管建不起来。
 */
test("建议词括号不闭合时截到左括号之前，不切在括号里", () => {
  const broken = "宠物用品批发分销商（采购自动喂食器、饮水";
  const fixed = clipSuggestion(broken, 20);
  assert.equal(fixed, "宠物用品批发分销商");
  assert.ok(!/[（(]/.test(fixed), "结果里不能再留未闭合的左括号");

  // 括号成对就保留（"（Pet retail" 那种只有左括号的才算坏）
  assert.equal(clipSuggestion("宠物连锁零售（商超、宠物店）", 20), "宠物连锁零售（商超、宠物店）");
  // 短词原样返回，不该被无谓改动
  assert.equal(clipSuggestion("宠物用品批发商", 20), "宠物用品批发商");
  // 超长但括号成对：按 20 字截断，并去掉尾巴上落单的顿号
  assert.equal(clipSuggestion("宠物用品批发分销商、连锁零售集团批发商、电商", 20), "宠物用品批发分销商、连锁零售集团批发商");
  // 半角括号同样处理
  assert.equal(clipSuggestion("Pet wholesale distributor (buyers of feeders", 20), "Pet wholesale distributor");
  // 空串不炸
  assert.equal(clipSuggestion("   ", 20), "");
});

test("解析模型返回时就修掉括号残缺，老缓存重新解析也变干净", () => {
  const raw = '[{"type":"宠物用品批发分销商（采购自动喂食器、饮水","reason":"r"}]';
  const list = parseSuggestions(raw);
  assert.equal(list[0]!.type, "宠物用品批发分销商");
  assert.ok(list[0]!.type.length > 0 && !/（/.test(list[0]!.type));
});
