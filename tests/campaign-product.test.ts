import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { POST as settingsPost } from "../app/api/settings/route";
import { GET as campaignList, POST as campaignCreate } from "../app/api/autopilot/campaigns/route";
import { buildCampaignDetail } from "../lib/autopilot/dashboard";
import { ALL_PRODUCT_LINES, effectiveProduct, productCandidates } from "../lib/product-lines";
import { MAX_SUGGESTIONS } from "../lib/buyer-suggest";

before(setupDb);
after(teardownDb);

/**
 * 任务级品类（0044）的六条验收：
 * ① 表单候选 = 公司产品线逐条 + 「全部产品线」+「自定义…」（候选解析见下）
 * ② 选了品类，城市计划/搜索词/关键词下推/背调评分/写信只用它；选「全部」行为不变
 * ③ 任务卡和详情页显示当前品类
 * ④ 老任务零影响（新列默认空 = 沿用全部产品线）
 * ⑤ 客户类型最多选 8 类，AI 最多给 6 类
 * ⑥ 单选，不做 国家 × 客户类型 × 品类 的乘法
 */
test("品类候选与取值口径：按行/逗号/顿号拆开去重，空串回落到公司全部产品线", () => {
  // ① 表单候选：公司「产品」和「主打品类」两个来源合起来，去重但保留原写法
  assert.deepEqual(productCandidates("宠物喂食器\n宠物饮水机", "宠物喂食器, 猫砂盆"), [
    "宠物喂食器",
    "宠物饮水机",
    "猫砂盆",
  ]);
  assert.deepEqual(productCandidates("", ""), []);
  // 全角顿号、斜杠、分号都算分隔符
  assert.deepEqual(productCandidates("喂食器、饮水机/猫砂盆；玩具", ""), ["喂食器", "饮水机", "猫砂盆", "玩具"]);

  // ④ 老任务 / 选「全部产品线」：product 为空 → 沿用公司档案
  assert.equal(effectiveProduct("", "喂食器、饮水机"), "喂食器、饮水机");
  assert.equal(effectiveProduct(null, "喂食器"), "喂食器");
  assert.equal(effectiveProduct("   ", "喂食器"), "喂食器");
  // ② 选了品类就只用它，不会被公司全量产品覆盖
  assert.equal(effectiveProduct("饮水机", "喂食器、饮水机"), "饮水机");
  // 界面上「全部产品线」是一个选项文案，不是要写进库的值
  assert.equal(ALL_PRODUCT_LINES, "全部产品线");
});

test("建任务带品类：落库、列表和详情都能读回来，单元数不乘品类", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const save = (body: object) => call(settingsPost, "POST", "/api/settings", { cookie: u.cookie, body });
  const made = await save({ action: "company.save", name: "DEMOFEED", product: "宠物喂食器\n宠物饮水机\n猫砂盆" });
  assert.equal(made.status, 200);
  const companyId = String(made.json.id);

  const created = await call(campaignCreate, "POST", "/api/autopilot/campaigns", {
    cookie: u.cookie,
    body: {
      countries: ["沙特", "阿联酋"],
      buyerTypes: ["进口商/分销商", "批发商"],
      companyId,
      product: "宠物饮水机",
      budgetMode: "fixed_credits",
      budgetValue: 200,
    },
  });
  assert.equal(created.status, 200);
  const id = String(created.json.id);

  // ① 落库的就是选中的那一条
  const row = await t.campaigns.get(id);
  assert.equal(row?.product, "宠物饮水机");

  // ⑥ 市场单元 = 国家 × 客户类型，品类只是一列，不参与乘法
  const units = await t.campaignUnits.list();
  assert.equal(units.length, 4, "单元数必须还是 国家×客户类型 = 2×2，品类不额外翻倍");

  // ③ 列表卡片与详情页都读得到品类
  const list = await call(campaignList, "GET", "/api/autopilot/campaigns", { cookie: u.cookie });
  const rowInList = (list.json.campaigns as { id: string; product?: string }[]).find((c) => c.id === id);
  assert.equal(rowInList?.product, "宠物饮水机");

  const detail = await buildCampaignDetail(t, id);
  assert.equal(detail?.settings.product, "宠物饮水机");
});

test("不传品类 = 老任务口径：product 为空，取值仍回落到公司全部产品线", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const save = (body: object) => call(settingsPost, "POST", "/api/settings", { cookie: u.cookie, body });
  const made = await save({ action: "company.save", name: "HEMU", product: "hotel bed linen\ntowels" });
  assert.equal(made.status, 200);

  const created = await call(campaignCreate, "POST", "/api/autopilot/campaigns", {
    cookie: u.cookie,
    body: { countries: ["德国"], buyerTypes: ["批发商"], companyId: String(made.json.id) },
  });
  assert.equal(created.status, 200);
  const id = String(created.json.id);

  const row = await t.campaigns.get(id);
  assert.equal(row?.product, "", "没选品类时必须落空串，不能把公司产品抄进任务");
  const company = await t.companies.get(String(made.json.id));
  assert.equal(effectiveProduct(row?.product, company?.product), "hotel bed linen\ntowels");
});

test("品类是单选：传数组直接被接口拒掉", async () => {
  const u = await createUser();
  const r = await call(campaignCreate, "POST", "/api/autopilot/campaigns", {
    cookie: u.cookie,
    body: { countries: ["沙特"], buyerTypes: ["批发商"], product: ["喂食器", "饮水机"] },
  });
  assert.equal(r.status, 400);
});

test("托管全链路只认任务品类：城市计划/搜索/关键词/背调/写信都不再直连公司产品", () => {
  const tick = readFileSync("lib/autopilot/tick.ts", "utf8");
  const pipeline = readFileSync("lib/autopilot/pipeline.ts", "utf8");

  // 取值口径只在函数入口算一次
  assert.match(tick, /const product = effectiveProduct\(c\.product, company\?\.product\)/);
  assert.match(pipeline, /const product = effectiveProduct\(campaign\?\.product, company\.product\)/);

  // ② 全链路守卫：任何一处又写回 `product: company.product` 都会在这里挂掉
  assert.equal((tick.match(/product: company\?\.product/g) ?? []).length, 0, "tick.ts 还有直连公司产品的写法");
  assert.equal((pipeline.match(/product: company\.product/g) ?? []).length, 0, "pipeline.ts 还有直连公司产品的写法");
  assert.equal((pipeline.match(/product: company\.product,/g) ?? []).length, 0);

  // 城市计划、网络找客户、关键词下推、AI 搜索词、背调报告：逐处断言实参就是这个常量
  assert.match(tick, /aiCityPlan\(\{\s*\n\s*product: product \|\| keywords\.join\(", "\)/, "城市计划没用任务品类");
  assert.match(tick, /aiWebDiscover\(\{[\s\S]*?product: product \|\| keywords\.join\(", "\)/, "网络找客户没用任务品类");
  assert.match(tick, /productKeywords\(product\)/, "导入线索时的产品关键词没用任务品类");
  assert.match(tick, /applyLeadReport\(c\.userId, id, \{ companyId: c\.companyId, campaignId: c\.id, product, ai: false \}\)/, "背调报告没用任务品类");
  assert.match(tick, /keywords,\s*\n\s*product,/, "AI 搜索词没用任务品类");

  // 背调评分与写信：pipeline 里同一处解析，两处使用
  assert.match(pipeline, /assessCustomer\(userId, lead\.id, \{ companyId: company\.id, campaignId, source: origin, product, buyerTypes/, "背调评分没用任务品类");
  assert.match(pipeline, /name: company\.name,\s*\n\s*product,/, "写信没用任务品类");
});

test("客户类型上限：AI 最多 6 类，用户最多选 8 类", () => {
  assert.equal(MAX_SUGGESTIONS, 6);
  const route = readFileSync("app/api/autopilot/campaigns/route.ts", "utf8");
  // ⑤ 接口层的用户上限仍是 8
  assert.match(route, /buyerTypes: z\.array\(z\.string\(\)\)\.min\(1\)\.max\(8\)/);
  // ⑥ 品类在接口层是字符串（单选），不是数组
  assert.match(route, /product: z\.string\(\)\.max\(200\)/);
});
