import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanEmails, extract, hostOf, isCompanySite, isDirectorySite, confidenceOf } from "../lib/actors/leads";
import type { Channel } from "../lib/actors/catalog";

/**
 * 这一组钉的是「目录站不许当成客户官网」。
 * 起因（2026-11-24）：`Sample Coastal Supply` 的 website 字段是 `https://mapquest.com`，
 * 于是 ①它的邮箱被存成 `directory-example@mapquest.com` 并真的发出了一封开发信；
 * ②轮次判定把它当成「等官网正文」的一家，整轮卡到 30 分钟强制翻篇。
 */

const channel = { id: "maps", tags: ["maps"] } as unknown as Channel;

test("目录站 / 黄页域名被识别出来", () => {
  for (const host of ["mapquest.com", "www.mapquest.com", "yelp.com", "m.yelp.com", "yellowpages.com", "manta.com", "bbb.org", "thomasnet.com", "kompass.com", "europages.co.uk", "indiamart.com", "foursquare.com", "zoominfo.com", "dnb.com"]) {
    assert.equal(isDirectorySite(host), true, `${host} 应判为目录站`);
  }
});

test("公司官网不会被误判成目录站（宁可漏，不可错杀）", () => {
  for (const host of ["client016.test", "client070.test", "client066.test", "client051.test", "iancoastal.com", "mapquest-corp.com", "yelpinc.com", "myyellowpages.net"]) {
    assert.equal(isDirectorySite(host), false, `${host} 是公司域名，不该判目录站`);
    assert.equal(isCompanySite(host), true, `${host} 应能当官网`);
  }
});

test("目录站与平台站都进不了 isCompanySite", () => {
  assert.equal(isCompanySite(hostOf("https://mapquest.com")), false);
  assert.equal(isCompanySite(hostOf("https://www.yelp.com/biz/coastal")), false);
  assert.equal(isCompanySite(hostOf("https://facebook.com/coastalag")), false, "社交站原本就排除");
  assert.equal(isCompanySite(""), false);
  assert.equal(isCompanySite("localhost"), false);
});

test("官网字段是目录站时会被清空，但那家公司的真实域名邮箱仍然保留", () => {
  const [c] = extract(channel, {
    companyName: "Sample Coastal Supply",
    website: "https://mapquest.com",
    email: "ian@client016.test",
  });
  assert.equal(c.website, "", "目录站不能当官网留着");
  assert.deepEqual(c.emails, ["ian@client016.test"], "同行的真实邮箱不能因为清空官网被一起丢掉");
});

test("目录站自己的联系地址不进客户邮箱（这就是 directory-example@mapquest.com 那封的源头）", () => {
  const out = cleanEmails(["directory-example@mapquest.com", "ian@client016.test", "info@yelp.com", "info@client051.test"]);
  assert.deepEqual(out, ["ian@client016.test", "info@client051.test"]);
});

test("只剩目录站地址的行拿不到「有官网」加分，也不会评成高可信", () => {
  const [c] = extract(channel, { companyName: "Animal Magnetism", website: "https://client070.test", email: "info@client070.test" });
  // client070.test 是公司域名，这里只验证正常路径没被目录站规则误伤
  assert.equal(c.website, "https://client070.test");
  const r = confidenceOf({ ...c, website: "https://mapquest.com" }, channel, false);
  assert.equal(r.reasons.includes("有官网"), false, "目录站不给「有官网」");
  assert.notEqual(r.confidence, "high");
});

test("2026-11-27 短链不能当官网：tinyurl 那种跟下去是联盟跳转到黄页", () => {
  assert.equal(isCompanySite("tinyurl.com"), false);
  assert.equal(isCompanySite("bit.ly"), false);
  assert.equal(isCompanySite("linktr.ee"), false);
  assert.equal(isCompanySite("client047.test"), true);
  // 短链域名上的邮箱也不收
  assert.deepEqual(cleanEmails(["hello@tinyurl.com", "info@client047.test"]), ["info@client047.test"]);
});
