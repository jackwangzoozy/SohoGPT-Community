import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeEmail, normalizeEmails } from "../lib/email-normalize";
import { cleanEmails } from "../lib/actors/leads";

/**
 * 这一组钉的是「采集来的脏地址不许进发信队列」。
 * 起因：曾将 `%20support@client066.test` 排进了队列（页面里的 URL 编码被当成用户名），
 * 这种地址照发必退，而一封硬退就可能把预热期的发件邮箱逼停。
 */
test("URL 编码的地址先还原再判：%20 / %40 / 双编码", () => {
  assert.equal(normalizeEmail("%20support@client066.test"), "support@client066.test");
  assert.equal(normalizeEmail("support%40client066.test"), "support@client066.test");
  assert.equal(normalizeEmail("%2520support@client066.test"), "support@client066.test", "双编码解两次");
  assert.equal(normalizeEmail("mailto:%20info@client051.test"), "info@client051.test");
});

test("空白、零宽字符、包裹符号、大小写都要抹平", () => {
  assert.equal(normalizeEmail("  Info@client066.test  "), "info@client066.test");
  assert.equal(normalizeEmail("support @ client066.test"), "support@client066.test", "解码出来的空格直接去掉");
  assert.equal(normalizeEmail("sup\u200bport@client066.test"), "support@client066.test");
  assert.equal(normalizeEmail("<sales@client066.test>"), "sales@client066.test");
  assert.equal(normalizeEmail("(sales@client066.test)"), "sales@client066.test");
  assert.equal(normalizeEmail('"sales@client066.test"'), "sales@client066.test");
  assert.equal(normalizeEmail("sales@client066.test."), "sales@client066.test");
  assert.equal(normalizeEmail("mailto:sales@client066.test?subject=Hello"), "sales@client066.test");
});

test("解不干净的、结构不成立的一律返回空，不猜原意", () => {
  assert.equal(normalizeEmail("%E0%A4%A@client066.test"), "", "编码坏了就别猜");
  assert.equal(normalizeEmail("support@petedge"), "", "缺顶级域");
  assert.equal(normalizeEmail("support@@client066.test"), "");
  assert.equal(normalizeEmail("@client066.test"), "");
  assert.equal(normalizeEmail("client066.test"), "");
  assert.equal(normalizeEmail(""), "");
  assert.equal(normalizeEmail(null), "");
  assert.equal(normalizeEmail(undefined), "");
  assert.equal(normalizeEmail(`${"a".repeat(250)}@client066.test`), "", "超过 254 字符不收");
});

test("正常地址原样保留（不能因为洗数据把好地址弄丢）", () => {
  for (const email of [
    "sales@client066.test",
    "first.last+tag@sub.domain.co.uk",
    "o'brien@example-trade.com",
    "info@x.io",
    "ian@client016.test",
  ]) {
    assert.equal(normalizeEmail(email), email.toLowerCase());
  }
});

test("一批地址去重且保序", () => {
  assert.deepEqual(
    normalizeEmails(["%20support@client066.test", "SALES@client066.test", "sales@client066.test", "<a@boxdemo.test>"]),
    ["support@client066.test", "sales@client066.test", "a@boxdemo.test"],
  );
});

test("线索入库走 cleanEmails 时同样洗掉脏地址", () => {
  const out = cleanEmails(["%20support@client066.test", "info@client051.test", "noreply@client051.test", "broken@@xdemo.test", "logo@x.png"]);
  assert.deepEqual(out, ["support@client066.test", "info@client051.test"], "脏地址洗完=正常地址；noreply 与坏结构照旧滤掉");
});
