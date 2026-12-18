/**
 * 托管主路的域名工具。
 *
 * 1129：Hunter 全套已删除，这个文件原来还覆盖 domain-search / combined-find /
 * applyHarvest 的行为（免费预检、采购优先、verified 不被覆盖、配额约束），
 * 那些用例随接口一起移除。现在只剩 siteDomain —— 找人 / 补邮箱 / 抓取都要靠它。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { siteDomain } from "../lib/autopilot/sourcing";

test("官网地址取可注册域名；没有官网返回空串", () => {
  assert.equal(siteDomain("https://www.client087.test/contact"), "client087.test");
  assert.equal(siteDomain("client087.test"), "client087.test");
  assert.equal(siteDomain(""), "");
  assert.equal(siteDomain("not a url"), "");
});
