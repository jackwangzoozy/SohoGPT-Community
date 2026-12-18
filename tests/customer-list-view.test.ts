import assert from "node:assert/strict";
import { test } from "node:test";
import { customerListPage, customerListCounts, sortCustomerList, customerCountryOptions } from "../lib/customer-list-view";

test("客户每页30位：4838位共162页，末页8位且无遗漏或重复", () => {
  const rows = Array.from({ length: 4838 }, (_, id) => ({ id }));
  const first = customerListPage(rows, 1), last = customerListPage(rows, 162);
  assert.equal(first.pages, 162); assert.equal(first.rows.length, 30);
  assert.deepEqual([last.first, last.last, last.rows.length], [4831, 4838, 8]);
  assert.deepEqual(Array.from({ length: first.pages }, (_, n) => customerListPage(rows, n + 1).rows).flat(), rows);
});
test("空结果和页码越界：筛选缩减后回到有效页，不生成空白末页", () => {
  assert.deepEqual(customerListPage([], 50), { total: 0, pages: 0, page: 0, first: 0, last: 0, rows: [] });
  assert.equal(customerListPage([1, 2], 9).page, 1);
  assert.equal(customerListPage([1, 2], -5).page, 1);
  assert.equal(customerListPage(Array(30).fill(0), 2).pages, 1);
  assert.equal(customerListPage([1], NaN).page, 1);
});
const row = (id: string, country: string, companyName = id) => ({ id, country, companyName, updatedAt: "2026-11-27T00:00:00Z" });
test("国家正反排序都把空国家放最后，同国顺序稳定且不修改原列表", () => {
  const rows = [row("c", "United States"), row("b", "Australia"), row("a", ""), row("d", "United States", "Able")];
  assert.deepEqual(sortCustomerList(rows, "country_asc").map(r => r.id), ["b", "d", "c", "a"]);
  assert.deepEqual(sortCustomerList(rows, "country_desc").map(r => r.id), ["d", "c", "b", "a"]);
  assert.deepEqual(rows.map(r => r.id), ["c", "b", "a", "d"]);
  assert.deepEqual(customerCountryOptions([...rows, row("x", "Australia")]), ["Australia", "United States"]);
});
test("原有更新时间与匹配度排序保留，客户总数与阶段总数同口径", () => {
  const rows = [{ ...row("a", "US"), fitScore: 70, stage: "新线索" }, { ...row("b", "AU"), fitScore: 90, stage: "已联系", updatedAt: "2026-11-28T00:00:00Z" }];
  assert.deepEqual(sortCustomerList(rows, "score").map(r => r.id), ["b", "a"]);
  assert.deepEqual(sortCustomerList(rows, "updated").map(r => r.id), ["b", "a"]);
  assert.deepEqual(customerListCounts(rows), { total: 2, stages: { 新线索: 1, 已联系: 1 } });
});
