import assert from "node:assert/strict";
import { test } from "node:test";
import { contactsFromHtml } from "../lib/actors/self-crawl";
import { lookupSettled, LOOKUP_SETTLE_MS } from "../lib/autopilot/tick";

test("复现（0069）：邮箱在页脚或只在 mailto 链接里，以前正文提取会丢掉；现在从原始网页里找", () => {
  const html = `<html><body><main>We supply hotel linen in Riyadh.</main>
    <footer>Contact: sales&#64;client087.test | <a href="mailto:procurement@client087.test?subject=Hi">Email us</a>
    <a href="tel:+1 202 555 0111">Call</a> <a href="https://wa.me/966500000001">WhatsApp</a>
    Website by <a href="mailto:hello@client103.test">WebAgency</a></footer></body></html>`;
  const c = contactsFromHtml(html, "www.client087.test");
  assert.deepEqual(c.emails.sort(), ["procurement@client087.test", "sales@client087.test"], "建站公司的邮箱不要");
  assert.equal(c.phone, "+12025550111");
});

test("小公司自己官网上写的 Gmail/Hotmail 也收；只有 WhatsApp 时号码当电话", () => {
  const c = contactsFromHtml(`<p>Email: sampleuser@gmail.com</p><a href="https://api.whatsapp.com/send?phone=12025550114">chat</a>`, "inrest.sa");
  assert.deepEqual(c.emails, ["sampleuser@gmail.com"]);
  assert.equal(c.phone, "+12025550114");
});

test("复现（0069）：补邮箱最后一步刚发起，结果没回来前不判“各渠道都查不到”", () => {
  const now = Date.now();
  assert.equal(lookupSettled(now - 60_000, now), false, "1 分钟前才发起：再等等");
  assert.equal(lookupSettled(now - LOOKUP_SETTLE_MS, now), true);
  assert.equal(lookupSettled(undefined, now), true, "从没发起过（各步都不适用）：直接判");
});

test("自建抓官网的结果导入时，页脚里找到的邮箱和电话会进客户资料", async () => {
  const { extract } = await import("../lib/actors/leads");
  const { channelById } = await import("../lib/actors/catalog");
  const [c] = extract(channelById("content")!, {
    url: "https://www.client087.test/contact",
    originalStartUrl: "https://www.client087.test",
    text: "Contact us. Riyadh.",
    metadata: { title: "Contact" },
    emails: ["procurement@client087.test"],
    phone: "+12025550111",
  });
  assert.deepEqual(c!.emails, ["procurement@client087.test"]);
  assert.equal(c!.phone, "+12025550111");
});

test("复现（0070）：官网联系页公开的 outlook.sa 邮箱要收（Supply Solutions：test-contact@outlook.sa）", async () => {
  const { FREE_MAIL } = await import("../lib/actors/leads");
  const c = contactsFromHtml(`<div>Email: <a href="mailto:test-contact@outlook.sa">test-contact@outlook.sa</a></div>`, "sstred.com");
  assert.deepEqual(c.emails, ["test-contact@outlook.sa"]);
  for (const d of ["outlook.sa", "hotmail.co.uk", "yahoo.com.sa", "live.com", "gmail.com"]) assert.equal(FREE_MAIL.has(d), true, d);
  for (const d of ["outlookhotels.com", "sstred.com", "client103.test"]) assert.equal(FREE_MAIL.has(d), false, d);
});

test("2026-11-27 官网上的社媒账号名和拼接垃圾不能当收件邮箱收进来", () => {
  const html = `<html><body><footer>
    <a href="mailto:facebook@client047.test">Facebook</a>
    <a href="mailto:emailhello@client047.test">Email us</a>
    <a href="mailto:yourname@client047.test">Join our list</a>
    <a href="mailto:info@client047.test">Contact</a>
    <a href="mailto:hello@tinyurl.com">Short link</a>
    </footer></body></html>`;
  const c = contactsFromHtml(html, "client047.test");
  assert.deepEqual(c.emails, ["info@client047.test"], "只留真正在用的公司信箱");
});
