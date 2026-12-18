import assert from "node:assert/strict";
import test from "node:test";
import { encodeProfileList, parseProfileList, withProfileArrays } from "../lib/company-profile";

test("每行一个 / 逗号 / 顿号 / 分号 / 已经拆好的数组，都认成同一个结果", () => {
  assert.deepEqual(parseProfileList("美国\n英国\n德国"), ["美国", "英国", "德国"]);
  assert.deepEqual(parseProfileList("美国,英国，德国"), ["美国", "英国", "德国"]);
  assert.deepEqual(parseProfileList("美国、英国；德国"), ["美国", "英国", "德国"]);
  assert.deepEqual(parseProfileList(["美国", " 英国 ", ""]), ["美国", "英国"]);
});

test("库里存的 JSON 字符串能读回数组，坏掉的 JSON 当普通文本处理不抛错", () => {
  assert.deepEqual(parseProfileList('["美国","英国"]'), ["美国", "英国"]);
  assert.deepEqual(parseProfileList("[不是 JSON 的一段话]"), ["[不是 JSON 的一段话]"]);
  assert.deepEqual(parseProfileList(""), []);
  assert.deepEqual(parseProfileList(null), []);
});

test("写库前编码成 JSON 字符串，和 GET 的还原对称", () => {
  assert.equal(encodeProfileList(["美国", "英国"]), '["美国","英国"]');
  assert.equal(encodeProfileList("美国、英国"), '["美国","英国"]');
  assert.equal(encodeProfileList(""), "[]");
});

test("withProfileArrays 只动四个列表字段，其余原样带出", () => {
  const row = {
    id: "c1",
    name: "DEMOFEED",
    tone: "高端定制",
    markets: '["美国"]',
    buyerPersonas: "进口商\n连锁店",
    applications: "[]",
    profileEvidence: '["行业｜官网｜宠物用品"]',
  };
  const out = withProfileArrays(row);
  assert.deepEqual(out.markets, ["美国"]);
  assert.deepEqual(out.buyerPersonas, ["进口商", "连锁店"]);
  assert.deepEqual(out.applications, []);
  assert.deepEqual(out.profileEvidence, ["行业｜官网｜宠物用品"]);
  assert.equal(out.name, "DEMOFEED");
  assert.equal(out.tone, "高端定制");
  // 原始行不被改写
  assert.equal(row.markets, '["美国"]');
});
