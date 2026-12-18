import assert from "node:assert/strict";
import { test } from "node:test";
import { ProductCatalogSchema, ProductFactSchema, catalogForProduct, productClaimIssues } from "../lib/product-catalog";
import packageData from "./fixtures/catalog.json";
import { mergeCommercialPolicy } from "../lib/commercial-policy";

const bowl = ProductFactSchema.parse({ sku: "PAW-QX-MS021", name: "22cm Stainless-Steel Slow Bowl", productLine: "Slow feeder bowls", aliases: ["慢食碗"], material: "304 stainless steel", wholesaleMoq: 48, sourceDocument: "Catalog", sourcePage: 20, sourceQuote: "MOQ 48 pcs", status: "verified" });
const feeder = ProductFactSchema.parse({ sku: "PAW-ZN-WS006", name: "Wi-Fi Automatic Feeder", productLine: "Automatic pet feeders", material: "ABS and 304 stainless steel", wholesaleMoq: 4, sourceDocument: "Catalog", sourcePage: 4, sourceQuote: "MOQ 4 pcs", status: "verified" });
const catalog = [bowl, feeder];

test("产品条件不跨 SKU、不跨任务、不把普通批发量说成定制量", () => {
  for (const text of ["MS021 starts at 4 units.", "Selected bowls start at 4 units.", "MS021 custom MOQ 48 units.", "MS021 is silicone.", "MS021 is CE certified.", "MS021 is USD 2.", "MS021 lead time is 7 days.", "WS006 starts at 4 units."]) {
    assert.ok(productClaimIssues(text, catalog, "慢食碗").length, text);
  }
  assert.deepEqual(productClaimIssues("MS021 starts at 48 units. MS021 uses 304 stainless steel.", catalog, "慢食碗"), []);
  assert.deepEqual(productClaimIssues("Would you like pricing and MOQ details?", catalog, "慢食碗"), []);
  assert.deepEqual(productClaimIssues("MS021 starts at 48 units.\nOn Monday Sarah wrote:\n> WS006 starts at 100 units.", catalog, "慢食碗"), []);
});

test("核实状态、产品范围和 SKU 唯一性决定可引用资料", () => {
  assert.deepEqual(catalogForProduct(catalog, "慢食碗").map(p => p.sku), [bowl.sku]);
  assert.equal(catalogForProduct(catalog, "hotel linen").length, 0);
  assert.equal(catalogForProduct([{ ...bowl, status: "needs_review" }], "慢食碗").length, 0);
  assert.equal(ProductCatalogSchema.safeParse([bowl, bowl]).success, false);
  assert.equal(ProductFactSchema.safeParse({ ...bowl, sourcePage: null }).success, false);
});

test("定制 MOQ 与报价有效期独立核对", () => {
  const p = { ...bowl, customMoq: 500, price: { amount: 2, currency: "USD" as const, validUntil: "2026-11-30" } };
  assert.deepEqual(productClaimIssues("MS021 custom MOQ 500 units. MS021 is USD 2.", [p], "慢食碗", new Date("2026-11-25")), []);
  assert.ok(productClaimIssues("MS021 is USD 2.", [p], "慢食碗", new Date("2026-12-01")).length);
});

test("手册资料保持型号差异，合并网页标题不冒充 SKU 功能", () => {
  const all = ProductCatalogSchema.parse(packageData.productCatalog);
  assert.equal(all.length, 87);
  const get = (sku: string) => all.find(p => p.sku.endsWith(sku))!;
  assert.equal(get("MS021").wholesaleMoq, 48);
  assert.equal(get("MS023").wholesaleMoq, 40);
  assert.equal(get("YS005").wholesaleMoq, 12);
  assert.equal(get("YS005").customMoq, null, "定制颜色 500 件不等于所有定制条件");
  assert.equal(get("YS001").status, "verified", "示例中人工批准的 8 个型号");
  assert.ok(all.every(p => p.status === "verified"));
  for (const sku of packageData.ownerApproval.skus) {
    const approved = all.find(p => p.sku === sku)!;
    assert.equal(approved.wholesaleMoq, null, "人工通过不编造未知 MOQ");
    assert.equal(approved.customMoq, null);
    assert.equal(approved.price, null);
    assert.equal(approved.leadTimeDays, null);
    assert.deepEqual(approved.certifications, []);
    assert.equal(approved.linkStatus, "mapped_unverified");
  }
  assert.doesNotMatch(get("WS006").name, /camera/i);
  assert.equal(get("TS001").linkStatus, "unresolved");
  assert.equal(get("TS001").status, "verified", "参数来源和链接验证是两件事");
  const fountains = catalogForProduct(all, "宠物饮水机");
  const foldingBowls = catalogForProduct(all, "折叠碗");
  assert.ok(fountains.length > 0 && fountains.every(p => p.sku.includes("-YS")), "饮水机任务不能混入普通饮水碗");
  assert.ok(foldingBowls.length > 0 && foldingBowls.every(p => p.sku.includes("-ZD")), "折叠碗任务不能混入水瓶或零食袋");
  assert.ok(productClaimIssues("WS006 has a dual camera.", all, "自动喂食器").length);
  assert.ok(productClaimIssues("MS021 size is 40 cm.", all, "慢食碗").length);
  assert.deepEqual(productClaimIssues("MS021 is 22 cm. MS021 starts at 48 units.", all, "慢食碗"), []);
});

test("导入品牌政策保留已有禁令，企业身份冲突时先报错", () => {
  assert.equal(mergeCommercialPolicy({ freeShipping: "forbid" }, { freeSamples: "forbid" }).freeShipping, "forbid");
  assert.equal(mergeCommercialPolicy({}, { freeSamples: "forbid" }).freeSamples, "forbid");
  assert.throws(() => mergeCommercialPolicy({ sellerRole: "manufacturer" }, { sellerRole: "platform" }), /身份/);
});

test("MOQ 表述：英文 from N pcs 与德语 starten bei N Einheiten 都必须识别（无 SKU 拦、吻合放行、不符仍拦）", () => {
  for (const text of [
    "DEMOFEED is a wholesale platform with pet slow feeder bowls from 30 pcs.",
    "DEMOFEED ist eine B2B-Wholesale-Plattform, wir starten bei 4 Einheiten pro SKU.",
    "Wir starten bei 4 Stück Mindestbestellung.",
  ]) assert.ok(productClaimIssues(text, catalog, "慢食碗").length, text);

  assert.deepEqual(productClaimIssues("MS021 slow feeder bowls from 48 pcs.", catalog, "慢食碗"), []);
  assert.ok(productClaimIssues("MS021 slow feeder bowls from 30 pcs.", catalog, "慢食碗").length, "数量不符仍拦");
  assert.ok(productClaimIssues("WS006 slow feeder bowls from 30 pcs.", catalog, "慢食碗").length, "不在 scope 仍拦");

  for (const text of [
    "The pack contains 30 pieces.",
    "We ship 4 cartons per pallet.",
    "Our buyer has 4 stores in Vienna.",
    "MS021 comes in packs of 30 pieces.",
  ]) assert.deepEqual(productClaimIssues(text, catalog, "慢食碗"), [], text);
});
