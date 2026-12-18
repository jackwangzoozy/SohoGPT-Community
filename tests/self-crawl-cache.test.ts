import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer, type Server } from "node:http";
import { and, eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser } from "./helpers";
import { crawlSite, decodeHtml, robotsStoreFor, selfCrawl } from "../lib/actors/self-crawl";
import { clearRobotsCache, parseRobots, robotsAllows } from "../lib/actors/robots";
import { schema } from "../lib/db";
import { tenant } from "../lib/tenancy";

// 这些用例打的是本地 http 服务器；抓取器默认把内网/示例地址拦掉（防 SSRF），这里显式放开。
// 「默认要拦」本身也有一项用例在测（它会临时把这个开关删掉）。
process.env.SELF_CRAWL_ALLOW_LOCAL = "1";

before(setupDb);
after(teardownDb);

const LONG = "Riyadh hotel supplies distributor of bed linen, towels and bathrobes for hotels. ".repeat(14);

type Hit = { path: string };
async function serve(routes: Record<string, { status?: number; body: string; type?: string }>) {
  const hits: Hit[] = [];
  const server: Server = createServer((req, res) => {
    const path = (req.url || "/").split("?")[0]!;
    hits.push({ path });
    const route = routes[path];
    if (!route) {
      res.statusCode = 404;
      res.end("");
      return;
    }
    res.statusCode = route.status ?? 200;
    res.setHeader("content-type", route.type ?? "text/html");
    res.end(route.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, base: `http://127.0.0.1:${port}`, hits, close: () => server.close() };
}

test("robots 解析：最长匹配优先、同长度 Allow 胜、取不到规则放行", () => {
  const rules = parseRobots("User-agent: *\nDisallow: /admin\nAllow: /admin/public\nDisallow: /*.pdf$\n");
  assert.equal(robotsAllows(rules, "/about"), true);
  assert.equal(robotsAllows(rules, "/admin"), false);
  assert.equal(robotsAllows(rules, "/admin/secret"), false);
  // /admin/public 比 /admin 长 → Allow 胜
  assert.equal(robotsAllows(rules, "/admin/public/x"), true);
  assert.equal(robotsAllows(rules, "/files/a.pdf"), false);
  // 拿不到规则 = 全放行
  assert.equal(robotsAllows(null, "/anything"), true);
  // 专门针对我们 bot 的组优先
  const bot = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: sohogptbot\nDisallow: /private\n");
  assert.equal(robotsAllows(bot, "/about", ["sohogptbot"]), true);
  assert.equal(robotsAllows(bot, "/private", ["sohogptbot"]), false);
  assert.equal(robotsAllows(bot, "/about", []), false);
});

test("同一个官网 24 小时内只抓一次：第二次走缓存，不再打对方服务器", async () => {
  const site = await serve({ "/": { body: `<title>Riyadh Supply</title><p>${LONG}</p>` } });
  try {
    const user = await createUser(100);
    const url = `${site.base}/`;
    const first = await selfCrawl(user.id, [url]);
    assert.equal(first.done.length, 1);
    // 首页 + robots.txt
    const afterFirst = site.hits.length;
    assert.equal(first.cached, 0);

    const second = await selfCrawl(user.id, [url]);
    assert.equal(second.done.length, 1);
    assert.equal(second.cached, 1);
    assert.equal(site.hits.length, afterFirst, "命中缓存后不应再发起请求");
  } finally {
    site.close();
  }
});

test("失败分类到底：站没了不再花钱、拦截页和正文太短才值得换浏览器重抓", async () => {
  const site = await serve({
    "/": { body: `<title>OK</title><p>${LONG}</p>` },
    "/blocked": { body: "<title>Just a moment...</title>Checking your browser" },
    "/thin": { body: "<p>Hello</p>" },
    "/pdf": { body: "%PDF-1.4 binary", type: "application/pdf" },
  });
  try {
    const user = await createUser(100);
    clearRobotsCache();
    const res = await selfCrawl(user.id, [`${site.base}/gone`, `${site.base}/blocked`, `${site.base}/thin`, `${site.base}/pdf`]);
    assert.deepEqual(res.done, []);
    assert.ok(res.dead.includes(`${site.base}/gone`), "404 应当归到 dead，不再交给平台花钱");
    assert.ok(res.dead.includes(`${site.base}/pdf`), "不是网页也归 dead");
    assert.ok(res.failed.includes(`${site.base}/blocked`), "拦截页要换浏览器重抓");
    assert.ok(res.failed.includes(`${site.base}/thin`), "正文太短要换浏览器重抓");
    assert.equal(res.reasons[`${site.base}/gone`], "dead");
    assert.equal(res.reasons[`${site.base}/blocked`], "blocked");
    assert.equal(res.reasons[`${site.base}/thin`], "too_short");
    assert.equal(res.reasons[`${site.base}/pdf`], "non_html");
  } finally {
    site.close();
  }
});

test("robots 明确禁止的站不抓，也不交给平台绕开", async () => {
  const site = await serve({
    "/robots.txt": { body: "User-agent: *\nDisallow: /\n", type: "text/plain" },
    "/": { body: `<title>Nope</title><p>${LONG}</p>` },
  });
  try {
    const user = await createUser(100);
    clearRobotsCache();
    const res = await selfCrawl(user.id, [`${site.base}/`]);
    assert.deepEqual(res.done, []);
    assert.deepEqual(res.failed, [], "禁止抓取的站不能进 failed，否则会被交给平台用代理绕开");
    assert.deepEqual(res.skipped, [`${site.base}/`]);
    assert.equal(res.reasons[`${site.base}/`], "robots_disallow");
    assert.equal(site.hits.filter((h) => h.path === "/").length, 0, "首页一次都不该请求");
    // 抓不成也要落一条运行记录：轮次判定只认「已抓完」的域名，
    // 不写进去这家会永远挂在 backlog 里，只能等 30 分钟强制翻篇（2026-11-22/24 都卡在这）
    assert.ok(res.runId, "robots 禁止的站也要留下运行记录");
    const run = await tenant(user.id).actorRuns.get(res.runId!);
    assert.deepEqual(JSON.parse(run!.params) as { urls: string[] }, { urls: [`${site.base}/`], limit: 3 });
  } finally {
    site.close();
  }
});

test("死站的结论也进缓存：第二次不再发请求，也不再多花一次平台的钱", async () => {
  const site = await serve({});
  try {
    const user = await createUser(100);
    clearRobotsCache();
    const url = `${site.base}/gone`;
    const first = await selfCrawl(user.id, [url]);
    assert.deepEqual(first.dead, [url]);
    assert.equal(first.cachedFailures, 0);
    const hitsAfterFirst = site.hits.length;

    const second = await selfCrawl(user.id, [url]);
    assert.deepEqual(second.dead, [url], "结论要能复用");
    assert.equal(second.cachedFailures, 1);
    assert.equal(second.reasons[url], "dead");
    assert.equal(site.hits.length, hitsAfterFirst, "命中失败缓存后不该再请求一次");
  } finally {
    site.close();
  }
});

test("瞬时故障不写缓存：超时的站下一轮还要再试", async () => {
  // 用一个没人监听的端口模拟连不上
  const user = await createUser(100);
  const url = "http://127.0.0.1:9/";
  const first = await selfCrawl(user.id, [url]);
  assert.equal(first.reasons[url], "network");
  const second = await selfCrawl(user.id, [url]);
  assert.equal(second.cachedFailures, 0, "连不上是瞬时故障，不能缓存成结论");
  assert.equal(second.reasons[url], "network");
});

test("默认拦内网/示例地址：这是 SSRF 的入口，不能只靠上游 planChannel 把关", async () => {
  const saved = process.env.SELF_CRAWL_ALLOW_LOCAL;
  delete process.env.SELF_CRAWL_ALLOW_LOCAL;
  try {
    const user = await createUser(100);
    clearRobotsCache();
    const res = await selfCrawl(user.id, [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:9/",
      "http://192.168.1.10/",
      "http://example.com/",
    ]);
    assert.deepEqual(res.done, []);
    assert.deepEqual(res.failed, [], "拦掉的地址不该进 failed（那样会被交给平台去抓）");
    for (const url of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:9/", "http://192.168.1.10/", "http://example.com/"]) {
      assert.equal(res.reasons[url], "invalid_url", `${url} 应该被拦`);
    }
  } finally {
    if (saved === undefined) delete process.env.SELF_CRAWL_ALLOW_LOCAL;
    else process.env.SELF_CRAWL_ALLOW_LOCAL = saved;
  }
});

test("编码：GBK/GB2312 页面按 meta 或响应头解码，不当成乱码正文", () => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 「中文」的 GBK 字节
  // 没声明编码 → 按 UTF-8 解，必然是乱码（这也是要修的原因）
  assert.doesNotMatch(decodeHtml(gbk, "text/html"), /中文/);
  // 响应头声明
  assert.match(decodeHtml(gbk, "text/html; charset=gb2312"), /中文/);
  // 只在 meta 里声明（中国工厂站最常见）
  assert.match(decodeHtml(Buffer.concat([Buffer.from('<meta charset="gbk">'), gbk]), "text/html"), /中文/);
  assert.match(decodeHtml(Buffer.concat([Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=gbk">'), gbk]), "text/html"), /中文/);
  // 认不出的编码名不能抛，退回 UTF-8
  assert.equal(typeof decodeHtml(gbk, "text/html; charset=x-unknown-thing"), "string");
});

test("robots 规则落库：清掉进程内缓存后不再重拉 robots.txt", async () => {
  const user = await createUser(100);
  const site = await serve({
    "/": { body: `<html><head><title>ACME</title></head><body>${LONG}</body></html>` },
    "/robots.txt": { body: "User-agent: *\nDisallow: /admin\n", type: "text/plain" },
  });
  const robotsHits = () => site.hits.filter((h) => h.path === "/robots.txt").length;
  try {
    clearRobotsCache();
    await crawlSite(`${site.base}/`, robotsStoreFor(user.id));
    assert.equal(robotsHits(), 1);

    // 模拟重启 / 换实例：一级缓存清空，但库里还有
    clearRobotsCache();
    await crawlSite(`${site.base}/`, robotsStoreFor(user.id));
    assert.equal(robotsHits(), 1, "二级缓存在，这一轮不该再请求 robots.txt");
  } finally {
    site.close();
  }
});

test("robots 行和抓取结果行共用 crawl_cache：kind 不同，同域名互不覆盖", async () => {
  const user = await createUser(100);
  const t = tenant(user.id);
  const items = JSON.stringify([{ url: "https://acme.de/", originalStartUrl: "https://acme.de/", text: "x".repeat(2000), metadata: { title: "ACME" } }]);
  await t.crawlCache.insert({
    id: "c1", kind: "crawl", domain: "acme.de", items, pageCount: 1, chars: 2000, code: "", body: "",
    fetchedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
  });

  const store = robotsStoreFor(user.id);
  await store.set!("https://acme.de", "User-agent: *\nDisallow: /admin\n", Date.now() + 3600_000);
  assert.match((await store.get!("https://acme.de"))?.text ?? "", /Disallow: \/admin/);

  // robots 写入不能把同域名的抓取结果覆盖掉（写错就会在清理时把抓取缓存冲掉）
  const crawl = await t.crawlCache.find(and(eq(schema.crawlCache.kind, "crawl"), eq(schema.crawlCache.domain, "acme.de"))!);
  assert.equal(crawl?.chars, 2000);
  assert.equal(crawl?.body, "");
  assert.equal(crawl?.items, items);

  // 再写一次是更新同一行，不是插入第二行（唯一键 (user_id, kind, domain)）
  await store.set!("https://acme.de", "User-agent: *\nDisallow: /\n", Date.now() + 3600_000);
  const robotsRow = await t.crawlCache.find(and(eq(schema.crawlCache.kind, "robots"), eq(schema.crawlCache.domain, "acme.de"))!);
  assert.match(robotsRow?.body ?? "", /Disallow: \/\n/);
});
