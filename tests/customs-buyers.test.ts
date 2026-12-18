/**
 * 海关数据（ImportYeti）：过去拿产品词 + type:"company" 查，永远是 0 条 ——
 * 因为它的「公司」搜索是按公司名匹配的（q=petco 能出，q=pet bowl 出不了）。
 *
 * 现在改成查供应商，再从供应商提单的交易对手里取买家。这份测试钉死：
 *   ① 提单里的收货人/交易对手各国都收（2026-11-29 起不再按美国一刀切）
 *   ② 同一家出现多次合成一条，票数累加
 *   ③ 供应商自己、占位符、供应商本国的对手方都不进口
 *   ④ 标成 company 的老行仍按一家公司处理（不回归）
 *   ⑤ 海关 actor 的入参必须是 type:"supplier"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { customsBuyersOf, customsBuyerCandidates, extract } from "../lib/actors/leads";
import { channelById } from "../lib/actors/catalog";

const customs = channelById("customs")!;

/** 一行真实的供应商数据（字段名照 Apify actor 的输出，提单里带国家、日期、品名） */
const supplierRow = {
  name: "Hangzhou Tianyuan Pet Products",
  type: "supplier",
  country: "China",
  detailUrl: "supplier/hangzhou-tianyuan-pet-products",
  recentBols: [
    {
      Consignee_Name: "Chewy",
      company_address_country: "United States of America",
      date_formatted: "11/04/2026",
      Product_Description: "Pet Accessories Cat Toy Cotton Toy Pet Bed",
    },
    {
      Consignee_Name: "Psp Distribution Llc",
      company_address_country: "United States of America",
      date_formatted: "10/27/2026",
      Product_Description: "Pet Accessories Scratcher Cat Toy",
    },
    {
      Consignee_Name: "Psp Distribution Llc",
      company_address_country: "United States of America",
      date_formatted: "10/27/2026",
      Product_Description: "Pet Accessories Dog Toy",
    },
    {
      Consignee_Name: "Dexypaws Inc",
      company_address_country: "Canada",
      date_formatted: "11/17/2026",
      Product_Description: "Pet Accessories",
    },
    {
      Consignee_Name: "Missing in source document",
      company_address_country: "United States of America",
      date_formatted: "11/01/2026",
      Product_Description: "Pet Accessories",
    },
    {
      Consignee_Name: "Hangzhou Tianyuan Pet Products",
      company_address_country: "United States of America",
      date_formatted: "11/01/2026",
      Product_Description: "Pet Accessories",
    },
    {
      Consignee_Name: "Gbl Innovations Inc",
      company_address_country: "",
      date_formatted: "11/04/2026",
      Product_Description: "Pet Accessories",
    },
  ],
};

test("海关：提单收货人各国都收，占位符和供应商自己不要", () => {
  const names = customsBuyersOf(supplierRow).map((b) => b.name);
  // 以前加拿大（Dexypaws）和无国家的（Gbl）会被 `asUs()` 整条丢掉 —— 那是把真实买家当了噪声
  assert.deepEqual(names.sort(), ["Chewy", "Dexypaws Inc", "Gbl Innovations Inc", "Psp Distribution Llc"]);
});

test("海关：同一家出现两次合成一条，票数累加，品名取第一条非空的", () => {
  const psp = customsBuyersOf(supplierRow).find((b) => b.name === "Psp Distribution Llc")!;
  assert.equal(psp.shipments, 2);
  // 提单地址写的是 "United States of America"，要能落成 US，否则 sameCountry() 认不出来
  assert.equal(psp.country, "US");
  assert.equal(psp.countryName, "United States of America");
  assert.match(psp.products, /Scratcher/);
});

test("海关：一个供应商拆成多个买家候选，带票数标签和可回查的供应商链接", () => {
  const list = customsBuyerCandidates(customs, supplierRow);
  assert.equal(list.length, 4);
  for (const c of list) {
    assert.ok(["US", "CA", ""].includes(c.country), `${c.companyName} 的国家要原样保留`);
    assert.equal(c.nameInferred, false, "买家名来自提单，不是推断的");
    assert.equal(c.website, "", "海关行没有官网，交给 fillCustomsWebsites 按公司名反查");
    assert.ok(c.tags.includes("海关线索"));
    assert.ok(c.tags.some((t) => /^\d+ 票到港$/.test(t)));
    assert.equal(c.sourceUrl, "https://www.importyeti.com/supplier/hangzhou-tianyuan-pet-products");
    assert.equal((c.evidence as { supplier: string }).supplier, "Hangzhou Tianyuan Pet Products");
  }
  // 提单品名进 text：背调时能看出这家真的进这个品类
  const chewy = list.find((c) => c.companyName === "Chewy")!;
  assert.match(chewy.text, /Pet Bed/);
});

test("海关：没官网没电话的买家只能是最低可信度，不冒充有联系方式", () => {
  for (const c of customsBuyerCandidates(customs, supplierRow)) {
    assert.equal(c.confidence, "low");
    assert.ok(c.reasons.includes("没有任何联系方式"));
  }
});

test("海关：一行供应商没有可用收货人时一个候选都不出（绝不把供应商自己当买家）", () => {
  const empty = { ...supplierRow, name: "Some Factory", recentBols: [] };
  assert.deepEqual(extract(customs, empty), []);
});

test("海关：标成 company 的老行仍按一家公司处理（不回归）", () => {
  const companyRow = { name: "Petco Animal Supplies", type: "company", countryCode: "US", website: "client065.test" };
  const list = extract(customs, companyRow);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.companyName, "Petco Animal Supplies");
});

test("海关：actor 入参查供应商，不查公司（否则永远是 0 条）", () => {
  const spec = customs.actors[0]!;
  const input = spec.build({ keywords: ["pet bowl"], country: "US", limit: 20 });
  assert.equal(spec.actorId, "silentflow/importyeti-scraper");
  assert.equal(input.type, "supplier");
  // 2026-11-28 换 actor：搜索词从 `query`（字符串）变成 `searchQueries`（数组），
  // 条数上限从 `maxResults` 变成 `maxItems`。改错这两个字段的后果是「跑到 SUCCEEDED 但 0 条」。
  assert.deepEqual(input.searchQueries, ["pet bowl"]);
  assert.equal(input.mostRecentShipment, "12mo");
  assert.equal(input.maxItems, 20);
  assert.equal(input.query, undefined, "旧字段名不该再出现");
});

/* ---------------- 2026-11-28：actor 不再返回 Consignee，买家改从交易对手里取 ----------------
 *
 * 现场：5 次运行 $0.32，2 次成功拿到 20 条供应商行（run f0611188 / 243b1991），0 家入库。
 * 那 40 行里其实躺着 54 个美国实体（Barkbox、Artesana Import、American Dog Toys…），
 * 买家在 `topTradingPartners` 和 `notifyPartyTable` 里，而代码只读 `recentBols[].Consignee_Name`。
 */

/** 一行真实的供应商数据（zen-studio/importyeti-scraper 的 type:"supplier" 输出，字段照原样） */
const tradingRow = {
  name: "Zee Dog",
  type: "supplier",
  countryCode: "CN",
  hsCodeSummary: [{ code: "95", description: "Toys" }],
  topTradingPartners: [
    { name: "Barkbox", countryCode: "US", addressCountryCode: "US", totalShipments: 77, hsCodes: ["9503.00"] },
    { name: "Maple Pet Depot", countryCode: "CA", addressCountryCode: "CA", totalShipments: 12, hsCodes: ["9503.00"] },
    { name: "Zee Dog", countryCode: "US", totalShipments: 5 },
    { name: "PSP Logistics", countryCode: "US", totalShipments: 40 },
    { name: "Binex Line", countryCode: "US", totalShipments: 85 },
  ],
  notifyPartyTable: [
    { notifyParty: "Barkbox", address: "Fl 6, New York, Ny 10013, Us", shipments: 77 },
    { notifyParty: "Artesana Import", address: "242 W Garden St, Pensacola, Fl 32502, Us", shipments: 1 },
    { notifyParty: "Oia Global", address: "Union, Nj 07083, Us", shipments: 5 },
  ],
};

test("海关（新字段）：从交易对手里拆出买家，非美国的不再丢", () => {
  const names = customsBuyersOf({ ...tradingRow, notifyPartyTable: [] }).map((b) => b.name);
  assert.deepEqual(names.sort(), ["Barkbox", "Maple Pet Depot"]);
});

test("海关（新字段）：货代、清关行、船公司和供应商自己都不算买家", () => {
  const names = customsBuyersOf({ ...tradingRow, notifyPartyTable: [] }).map((b) => b.name);
  for (const bad of ["PSP Logistics", "Oia Global", "Binex Line", "Zee Dog"]) {
    assert.equal(names.includes(bad), false, `${bad} 不该当买家`);
  }
  // 已知边界：不含货代关键词、只有 "International" 这类泛词的名字（如 Livingston International）
  // 认不出来，得靠后面的背调按品类兜住。加 "international" 会误杀真实的 "Xxx Pet Supplies International"，
  // 所以这里刻意不扩——把边界写成断言，免得以后以为这条规则已经万能。
  const onlyGeneric = customsBuyersOf({
    name: "Some Factory",
    type: "supplier",
    topTradingPartners: [{ name: "Livingston International", countryCode: "US", totalShipments: 30 }],
  });
  assert.deepEqual(onlyGeneric.map((b) => b.name), ["Livingston International"]);
});

test("海关（新字段）：notifyPartyTable 只补空缺，同一家不会把票数算两遍", () => {
  const by = new Map(customsBuyersOf({
    ...tradingRow,
    notifyPartyTable: [
      ...tradingRow.notifyPartyTable,
      { notifyParty: "PSP Logistics", address: "Bensenville, Il 60106, Us", shipments: 5 },
    ],
  }).map((b) => [b.name, b.shipments]));
  assert.equal(by.get("Barkbox"), 77, "两个来源都出现时不能累加成 154");
  assert.equal(by.get("Artesana Import"), 1);
  assert.equal(by.has("PSP Logistics"), false, "通知方里的货代同样要排掉");
});

test("海关（新字段）：拆出的买家带品类提示和可回查的供应商链接", () => {
  const list = customsBuyerCandidates(customs, tradingRow);
  const barkbox = list.find((c) => c.companyName === "Barkbox")!;
  assert.equal(barkbox.country, "US");
  assert.match(barkbox.text, /Toys/, "HS 章节描述进 text，背调能看出这家进什么品类");
  assert.equal(barkbox.sourceUrl, "https://www.importyeti.com/");
  assert.ok(barkbox.tags.includes("77 票到港"));
});

/* ---------------- 2026-11-29：字段全量保留 + 背调摘要 ----------------
 *
 * 现场：解析只留了 name / countryCode / totalShipments / hsCodes 四个字段，真实申报品名
 * （`productDescription`）、买家 ImportYeti 页、地址、城市、近 12 个月票数、TEU、重量在解析时
 * 就丢了；`products` 还退化成了 HS 编码串（"3926.90, 9503.00"）—— 背调模型看到的「产品」
 * 是一串数字。更关键的是 `lib/apply-research.ts` 的 sourceText() 只读 evidence 里的
 * text/markdown/description/about/biography/categoryName/tagline，海关那套结构化字段
 * 一个都对不上，所以「查了海关」在报告里等于零贡献。
 */

/** 一行真实的 silentflow 输出（字段名、字段值都照 2026-11-29 实跑结果） */
const silentflowRow = {
  name: "Jiangsu Zhongheng Pet Articles",
  type: "supplier",
  country: "China",
  countryCode: "CN",
  totalShipments: 7917,
  shipments12m: 525,
  mostRecentShipment: "2026-11-24T00:00:00Z",
  topExitPort: "Shanghai, China",
  topEntryPort: "New York/Newark Area, Newark, New Jersey",
  yoyGrowthPercent: -5.69,
  hsCodes: [
    { code: "39", description: "Plastics" },
    { code: "95", description: "Toys" },
  ],
  topTradingPartners: [
    {
      name: "Four Paws Products",
      url: "https://www.importyeti.com/company/four-paws-products",
      country: "United States",
      countryCode: "US",
      address: "965 Cranbury South River Rd, Monroe Township, Nj 08831, Us",
      city: "Township of Monroe",
      totalShipments: 2777,
      shipments12m: 117,
      weightKg: 48466246,
      teu: 8951,
      hsCodes: ["3926.90", "9503.00"],
      productDescription: "Puppy Pads Also Damco Distributionservices Gum Court Chesapeake Dcm Nfk Damco",
    },
    {
      name: "Maple Pet Depot",
      url: "https://www.importyeti.com/company/maple-pet-depot",
      country: "Canada",
      countryCode: "CA",
      city: "Toronto",
      totalShipments: 42,
      shipments12m: 9,
      weightKg: 1000,
      teu: 12,
      hsCodes: ["9503.00"],
      productDescription: "Pet Toys",
    },
    // 供应商本国的对手方：多半是同集团工厂或国内代理，不是出口买家
    { name: "Shanghai Zhongheng Trading", country: "China", countryCode: "CN", totalShipments: 300 },
    // 货代
    { name: "Flexport International", country: "United States", countryCode: "US", totalShipments: 90 },
  ],
};

test("海关（silentflow）：不再按美国过滤 —— 加拿大买家保留，供应商本国和货代排掉", () => {
  const names = customsBuyersOf(silentflowRow).map((b) => b.name);
  assert.deepEqual(names.sort(), ["Four Paws Products", "Maple Pet Depot"]);
});

test("海关（silentflow）：products 用申报品名，不再用 HS 编码串，并切掉拼串噪声", () => {
  const paws = customsBuyersOf(silentflowRow).find((b) => b.name === "Four Paws Products")!;
  assert.equal(paws.products, "Puppy Pads", "Also 之后黏的是地址和货代名，会误导背调");
  assert.deepEqual(paws.categories, ["39 Plastics", "95 Toys"], "HS 编码反查章节描述");
  const noDesc = customsBuyersOf({
    ...silentflowRow,
    topTradingPartners: [{ name: "Petco", countryCode: "US", totalShipments: 5, hsCodes: ["9503.00"] }],
  });
  assert.equal(noDesc[0]!.products, "", "没有 productDescription 就留空，别拿编码冒充品名");
  assert.deepEqual(noDesc[0]!.categories, ["95 Toys"]);
});

test("海关（silentflow）：topTradingPartners 的 12 个字段全保留", () => {
  const paws = customsBuyersOf(silentflowRow).find((b) => b.name === "Four Paws Products")!;
  assert.equal(paws.url, "https://www.importyeti.com/company/four-paws-products");
  assert.equal(paws.city, "Township of Monroe");
  assert.equal(paws.address, "965 Cranbury South River Rd, Monroe Township, Nj 08831, Us");
  assert.equal(paws.shipments, 2777);
  assert.equal(paws.shipments12m, 117);
  assert.equal(paws.teu, 8951);
  assert.equal(paws.weightKg, 48466246);
  assert.deepEqual(paws.hsCodes, ["3926.90", "9503.00"]);
  assert.equal(paws.country, "US");
  assert.equal(paws.countryName, "United States");
});

test("海关（silentflow）：背调读得到 —— evidence.text 是一段人话，还有一份原文", () => {
  const c = customsBuyerCandidates(customs, silentflowRow).find((x) => x.companyName === "Four Paws Products")!;
  const ev = c.evidence as Record<string, unknown>;
  const text = String(ev.text ?? "");
  // apply-research 的 sourceText() 只收 >= 40 字的 text/markdown/description，短了等于没写
  assert.ok(text.length >= 40, "短于 40 字会被当成空页面丢掉");
  assert.match(text, /Four Paws Products/);
  assert.match(text, /2777 票/);
  assert.match(text, /Jiangsu Zhongheng Pet Articles/);
  assert.match(text, /Puppy Pads/);
  assert.match(text, /39 Plastics/);
  assert.match(text, /2026-11-24/);
  // 完整原文留档，界面上/接口里都能取到十二个字段
  const partner = ev.partner as Record<string, unknown>;
  assert.equal(partner.url, "https://www.importyeti.com/company/four-paws-products");
  assert.equal(partner.totalShipments, 2777);
  assert.equal(partner.productDescription, "Puppy Pads");
  assert.deepEqual(partner.hsCodes, ["3926.90", "9503.00"]);
  assert.equal(partner.address, "965 Cranbury South River Rd, Monroe Township, Nj 08831, Us");
  assert.ok(c.tags.includes("近 12 月 117 票"));
});
