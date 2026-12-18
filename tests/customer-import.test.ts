import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { POST } from "../app/api/customers/route";
import { tenant } from "../lib/tenancy";
import { call, createUser, createTestBrand, setupDb, teardownDb } from "./helpers";
import { guessColumns, guessHeaderRow, mapImportRows, normalizedCustomer } from "../lib/customer-import";
import { utils } from "xlsx";
import { readCustomerSheets } from "../lib/customer-import-file";

before(async () => { process.env.MAIL_SEND_MODE = "redirect"; await setupDb(); });
after(teardownDb);

test("手动新增保存选填联系人，留空也能新增", async () => {
  const u = await createUser();
  const companyId = await createTestBrand(u);
  for (const contactName of ["Alice Buyer", ""]) {
    const r = await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: {
      action: "create", companyId, companyName: `Buyer ${contactName || "unnamed"}`, contactName,
    } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const c = await tenant(u.id).customers.get(String((r.json.customer as { id: string }).id));
    assert.equal(c?.contactName, contactName);
  }
});

test("批量导入保留联系人和来源备注，空联系人不影响导入", async () => {
  const u = await createUser();
  const companyId = await createTestBrand(u);
  const r = await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: {
    action: "import", companyId, rows: [
      { companyName: "Pet Buyer", contactName: "Alice", email: "alice@buyer.test", notes: "展会名单，历史资料待核实" },
      { companyName: "Other Buyer", contactName: "", email: "buyer@other.test" },
    ],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const rows = await tenant(u.id).customers.list();
  assert.equal(rows.find(c => c.companyName === "Pet Buyer")?.contactName, "Alice");
  assert.equal(rows.find(c => c.companyName === "Pet Buyer")?.notes, "展会名单，历史资料待核实");
  assert.equal(rows.find(c => c.companyName === "Other Buyer")?.contactName, "");
  assert.equal((await tenant(u.id).emails.list()).length, 0);
});

test("展会名单有说明行：自动找到表头，联系人可不映射，保留原始行号与未映射资料", () => {
  const rows = [["广交会宠物客户"], ["导出日期", "2026-11-26"], [], ["公司名称", "国家或地区", "联系人", "邮箱（原始）", "官网（原始）", "全部产品类目"],
    ["Pet Buyer", "美国", "Alice", "alice@buyer.test", "www.buyer.test", "宠物用品；玩具"]];
  const header = guessHeaderRow(rows);
  assert.equal(header, 3);
  const mapping = guessColumns(rows[header]);
  const [r] = mapImportRows(rows, header, mapping, "展会.xlsx");
  assert.equal(r.row, 5);
  assert.equal(r.input.contactName, "Alice");
  assert.equal(r.error, "");
  assert.match(r.input.notes, /全部产品类目：宠物用品；玩具/);
  assert.match(r.input.notes, /未经核实/);
  assert.equal(mapImportRows(rows, header, { ...mapping, contactName: -1 }, "名单")[0].input.contactName, "");
  assert.equal(normalizedCustomer({ companyName: "Buyer", email: "a@buyer.test；b@buyer.test" }).value, undefined);
  assert.equal(normalizedCustomer({ companyName: "Buyer", notes: "x".repeat(10001) }).value, undefined);
});

test("工作表第一行为空时仍按 Excel 实际行号预览和回执", () => {
  const sheet = { A2: { t: "s", v: "说明" }, A7: { t: "s", v: "公司名称" }, C7: { t: "s", v: "联系人" }, A8: { t: "s", v: "Buyer" }, C8: { t: "s", v: "Alice" }, "!ref": "A2:C8" };
  const rows = utils.sheet_to_json<unknown[]>(sheet, { header: 1, range: 0, defval: "", raw: false, blankrows: true });
  const h = guessHeaderRow(rows);
  assert.equal(h + 1, 7);
  const preview = mapImportRows(rows, h, guessColumns(rows[h]), "名单.xlsx");
  assert.equal(preview[0].row, 8); assert.equal(preview[0].input.contactName, "Alice");
});

test("UTF-8 中文 CSV 不丢表头和联系人，非法文件拒绝", async () => {
  const bytes = new TextEncoder().encode('公司名称,联系人,邮箱\n宠物采购商,张三,buyer@pet.test');
  const [sheet] = await readCustomerSheets(bytes, "客户.csv");
  const h = guessHeaderRow(sheet.rows);
  const [r] = mapImportRows(sheet.rows, h, guessColumns(sheet.rows[h]), "客户.csv");
  assert.equal(r.input.companyName, "宠物采购商"); assert.equal(r.input.contactName, "张三");
  await assert.rejects(readCustomerSheets(bytes, "客户.txt"), /xlsx/);
  await assert.rejects(readCustomerSheets(new Uint8Array(10 * 1024 * 1024 + 1), "客户.xlsx"), /10 MB/);
});

test("导入按邮箱或规范官网去重，重复行不覆盖联系人和备注，重试不重复创建", async () => {
  const u = await createUser(); const companyId = await createTestBrand(u);
  const post = (rows: Record<string, unknown>[]) => call(POST, "POST", "/api/customers", { cookie: u.cookie, body: { action: "import", companyId, rows } });
  const rows = [
    { companyName: "First", website: "www.client092.test/about", email: "buyer@client092.test", contactName: "Alice", notes: "original", rowNumber: 8 },
    { companyName: "Alias", website: "https://client092.test/contact", email: "other@client092.test", contactName: "Wrong" },
    { companyName: "Email Alias", website: "https://different.test", email: "BUYER@client092.test" },
    { companyName: "Invalid", email: "not-an-email", rowNumber: 11 },
  ];
  const r = await post(rows);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.added, 1); assert.equal(r.json.duplicate, 2); assert.equal(r.json.invalid, 1);
  const stored = await tenant(u.id).customers.list();
  assert.equal(stored.length, 1); assert.equal(stored[0].contactName, "Alice"); assert.equal(stored[0].notes, "original");
  assert.equal((await post(rows)).json.added, 0);
  assert.equal((await tenant(u.id).customerCompanyLinks.list()).length, 1);
});

test("并发重复导入只创建一条；其他账号不能关联品牌或更新联系人", async () => {
  const u = await createUser(); const companyId = await createTestBrand(u);
  const body = { action: "import", companyId, rows: [{ companyName: "Concurrent Buyer", email: "buyer@concurrent.test" }] };
  const responses = await Promise.all([0, 1].map(() => call(POST, "POST", "/api/customers", { cookie: u.cookie, body })));
  assert.equal(responses.reduce((n, r) => n + Number(r.json.added), 0), 1);
  const [c] = await tenant(u.id).customers.list();
  const other = await createUser();
  assert.equal((await call(POST, "POST", "/api/customers", { cookie: other.cookie, body })).status, 404);
  assert.equal((await call(POST, "POST", "/api/customers", { cookie: other.cookie, body: { action: "update", id: c.id, contactName: "wrong" } })).status, 404);
  assert.equal((await tenant(u.id).customers.get(c.id))?.contactName, "");
});

test("重复客户可关联另一个自有品牌，保留原资料；联系人可更新或清空", async () => {
  const u = await createUser(); const a = await createTestBrand(u); const b = await createTestBrand(u);
  const first = await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: { action: "create", companyId: a, companyName: "Buyer", email: "buyer@linked.test", contactName: "Alice" } });
  const id = (first.json.customer as { id: string }).id;
  const second = await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: { action: "import", companyId: b, rows: [{ companyName: "Buyer", email: "buyer@linked.test", contactName: "Bob" }] } });
  assert.equal(second.json.duplicate, 1);
  assert.equal((await tenant(u.id).customerCompanyLinks.list()).length, 2);
  assert.equal((await tenant(u.id).customers.get(id))?.contactName, "Alice");
  for (const contactName of ["Cathy", ""]) {
    assert.equal((await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: { action: "update", id, contactName } })).status, 200);
    assert.equal((await tenant(u.id).customers.get(id))?.contactName, contactName);
  }
});

test("2026-11-27 手工新增/改邮箱/批量导入都拦抓取垃圾地址", async () => {
  const u = await createUser();
  const companyId = await createTestBrand(u);

  const made = await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: {
    action: "create", companyId, companyName: "Junk Gate Co", email: "facebook@junkgate.test",
  } });
  assert.equal(made.status, 422, JSON.stringify(made.json));
  assert.match(String((made.json as { error?: string }).error || ""), /社媒|平台账号/);

  const ok = await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: {
    action: "create", companyId, companyName: "Junk Gate Co", email: "info@junkgate.test",
  } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const id = (ok.json as { customer: { id: string } }).customer.id;

  const edited = await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: {
    action: "update", id, email: "emailhello@junkgate.test",
  } });
  assert.equal(edited.status, 422, "改邮箱也要拦占位符地址");

  const imported = await call(POST, "POST", "/api/customers", { cookie: u.cookie, body: {
    action: "import", companyId, rows: [
      { companyName: "Clean Importer", email: "buyer@clean.test" },
      { companyName: "Junk Importer", email: "hello@tinyurl.com" },
    ],
  } });
  assert.equal(imported.status, 200, JSON.stringify(imported.json));
  /**
   * 导入路径的拦截点在下沉到 customerInputSchema（normalizedCustomer），
   * 所以垃圾行不会返回 error，而是被算成 invalid 行并带原因 —— 整批不失败，只剔掉那一行。
   */
  const summary = imported.json as { added?: number; invalid?: number; results?: { row: number; status: string; reason: string }[] };
  assert.equal(summary.invalid, 1, JSON.stringify(summary));
  assert.equal(summary.added, 1, JSON.stringify(summary));
  const why = summary.results?.find((r) => r.status === "invalid");
  assert.ok(why && why.reason.trim().length > 0, "垃圾行要给出被拦的原因");
  const all = await tenant(u.id).customers.list();
  assert.equal(all.some((c) => c.email === "hello@tinyurl.com"), false);
  assert.equal(all.some((c) => c.companyName === "Clean Importer"), true);
});
