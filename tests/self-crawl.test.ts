import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { crawlSite, htmlText, imageUrlsFromHtml } from "../lib/actors/self-crawl";

// 用例打的是本地服务器；抓取器默认拦内网/示例地址（防 SSRF），这里显式放开。
// 「默认要拦」由 tests/self-crawl-cache.test.ts 里的一项用例守着。
process.env.SELF_CRAWL_ALLOW_LOCAL = "1";

test("正文提取去掉脚本、导航和页脚", () => {
  const t = htmlText("<nav>Menu</nav><h1>Al Majed</h1><p>Hotel &amp; linen</p><script>x()</script><footer>©</footer>");
  assert.equal(t, "Al Majed\nHotel & linen");
});

test("自建抓官网：首页+内页够长算成功；拦截页和太短的交回 Apify", async () => {
  const long = "We supply bed linen, towels and bathrobes to hotels across Riyadh and Jeddah. ".repeat(12);
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.headers.host?.startsWith("127.0.0.1") && req.url === "/") return res.end(`<title>Good Co</title><p>Welcome</p><a href="/about-us">About</a><a href="/blog">Blog</a>`);
    if (req.url === "/about-us") return res.end(`<p>${long}</p>`);
    if (req.url === "/blocked") return res.end("<title>Just a moment...</title>Checking your browser");
    if (req.url === "/short") return res.end("<p>Hello</p>");
    res.statusCode = 404;
    res.end("");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const ok = await crawlSite(`http://127.0.0.1:${port}/`);
    assert.equal(ok.ok, true);
    assert.equal(ok.items.length, 2);
    assert.equal(ok.items[0]!.metadata.title, "Good Co");
    assert.ok(ok.items.every((i) => i.originalStartUrl === `http://127.0.0.1:${port}/`));
    assert.equal((await crawlSite(`http://127.0.0.1:${port}/blocked`)).ok, false);
    assert.equal((await crawlSite(`http://127.0.0.1:${port}/short`)).ok, false);
    assert.equal((await crawlSite(`http://127.0.0.1:${port}/missing`)).ok, false);
  } finally {
    server.close();
  }
});

test("图片地址：相对路径绝对化、去重、跳过 data: 和 svg，优先惰性加载的真地址", () => {
  const html = `
    <img src="/assets/logo.svg">
    <img src="data:image/png;base64,AAA">
    <img data-src="/uploads/iso9001-cert.jpg" src="/img/placeholder.png">
    <img src="certs/ce.jpg">
    <img src="/uploads/iso9001-cert.jpg">
    <img src="https://cdn.client057.test/banner.webp">
  `;
  assert.deepEqual(imageUrlsFromHtml(html, "https://acme.com/about"), [
    "https://acme.com/uploads/iso9001-cert.jpg",
    // base 不带尾斜杠时相对路径落在根目录，这是 URL 语义，不是 bug
    "https://acme.com/certs/ce.jpg",
    "https://cdn.client057.test/banner.webp",
  ]);
  // 带尾斜杠就落在当前目录下
  assert.equal(imageUrlsFromHtml('<img src="certs/ce.jpg">', "https://acme.com/about/")[0], "https://acme.com/about/certs/ce.jpg");
});

test("图片地址数量有上限，避免首页几十张图全被当成候选", () => {
  const html = Array.from({ length: 30 }, (_, i) => `<img src="/p/${i}.jpg">`).join("");
  assert.equal(imageUrlsFromHtml(html, "https://acme.com/", 5).length, 5);
});
