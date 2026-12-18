import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { clearRobotsCache, parseRobots, robotsAllows, robotsFor, type RobotsStore } from "../lib/actors/robots";

const RULES = "User-agent: *\nDisallow: /admin\n";

/** 内存版二级存储，键是 origin */
function memStore(): RobotsStore & { rows: Map<string, { text: string; expiresAt: number }> } {
  const rows = new Map<string, { text: string; expiresAt: number }>();
  return {
    rows,
    async get(origin) {
      return rows.get(origin) ?? null;
    },
    async set(origin, text, expiresAt) {
      rows.set(origin, { text, expiresAt });
    },
  };
}

/** 数调用次数的 fetcher，避免用例之间互相干扰（robots 缓存是进程级的） */
function counter(status: number, text: string) {
  const c = { n: 0 };
  const fetcher = async () => {
    c.n++;
    return { status, text };
  };
  return { c, fetcher };
}

beforeEach(() => clearRobotsCache());

test("一级缓存：同一个源站只拉一次 robots.txt", async () => {
  const { c, fetcher } = counter(200, RULES);
  const store = memStore();
  const first = await robotsFor("https://a.test", fetcher, { store });
  assert.equal(c.n, 1);
  assert.equal(robotsAllows(first, "/admin/x"), false);
  const again = await robotsFor("https://a.test", fetcher, { store });
  assert.equal(c.n, 1, "第二次应该命中进程内缓存");
  assert.equal(robotsAllows(again, "/admin/x"), false);
  // 二级也被写了一份（多实例 / 重启后还能用）
  assert.ok(store.rows.get("https://a.test")?.text.includes("Disallow: /admin"));
});

test("二级缓存：换一个进程（清掉一级）仍然不重新拉，直接用库里的规则", async () => {
  const store = memStore();
  const p1 = counter(200, RULES);
  await robotsFor("https://b.test", p1.fetcher, { store });
  assert.equal(p1.c.n, 1);

  clearRobotsCache(); // 模拟重启 / 换实例
  const p2 = counter(200, "User-agent: *\nDisallow:\n");
  const rules = await robotsFor("https://b.test", p2.fetcher, { store });
  assert.equal(p2.c.n, 0, "库里已有规则，不该再发请求");
  assert.equal(robotsAllows(rules, "/admin/x"), false, "应该用的是库里那份规则");
});

test("二级缓存过期后重新拉，并把新规则写回去", async () => {
  const store = memStore();
  let now = 1_000_000;
  const clock = () => now;
  const p1 = counter(200, "User-agent: *\nDisallow: /\n");
  await robotsFor("https://c.test", p1.fetcher, { store, now: clock });
  assert.equal(robotsAllows(await robotsFor("https://c.test", p1.fetcher, { store, now: clock }), "/"), false);

  clearRobotsCache();
  now += 2 * 60 * 60_000; // 过了 1 小时
  const p2 = counter(200, "User-agent: *\nDisallow: /admin\n");
  const fresh = await robotsFor("https://c.test", p2.fetcher, { store, now: clock });
  assert.equal(p2.c.n, 1, "过期了应该重新拉");
  assert.equal(robotsAllows(fresh, "/"), true);
  assert.equal(store.rows.get("https://c.test")?.text.includes("/admin"), true);
});

test("瞬时故障不写缓存：超时 / 5xx / 403 下次还要重新问", async () => {
  const store = memStore();
  for (const status of [0, 500, 503, 403]) {
    clearRobotsCache();
    const { c, fetcher } = counter(status, status === 403 ? "<html>blocked</html>" : "");
    const rules = await robotsFor(`https://d${status}.test`, fetcher, { store });
    assert.equal(rules, null, `status=${status} 应该放行`);
    assert.equal(store.rows.size, 0, `status=${status} 不该写进二级缓存`);
    // 也没进一级缓存：再问一次会重新发请求
    await robotsFor(`https://d${status}.test`, fetcher, { store });
    assert.equal(c.n, 2, `status=${status} 不该被缓存`);
  }
});

test("404 / 410 是明确的事实：记一条空规则，省掉重复请求", async () => {
  const store = memStore();
  const { c, fetcher } = counter(404, "not found");
  assert.equal(await robotsFor("https://e.test", fetcher, { store }), null);
  assert.equal(store.rows.get("https://e.test")?.text, "");
  clearRobotsCache();
  assert.equal(await robotsFor("https://e.test", fetcher, { store }), null);
  assert.equal(c.n, 1, "404 也该被记住");
});

test("抓取抛异常 / 存储读写失败都不能影响抓取本身", async () => {
  const boom = async () => {
    throw new Error("ECONNRESET");
  };
  assert.equal(await robotsFor("https://f.test", boom, { store: memStore() }), null);

  clearRobotsCache();
  const brokenStore: RobotsStore = {
    async get() {
      throw new Error("permission denied for table crawl_cache");
    },
    async set() {
      throw new Error("permission denied for table crawl_cache");
    },
  };
  const { c, fetcher } = counter(200, RULES);
  const rules = await robotsFor("https://g.test", fetcher, { store: brokenStore });
  assert.equal(c.n, 1);
  assert.equal(robotsAllows(rules, "/admin/x"), false, "二级坏了要退回自己拉");
});

test("解析口径没被改坏：同长度 Allow 胜，最长匹配优先，空规则放行", () => {
  const rules = parseRobots("User-agent: *\nDisallow: /shop\nAllow: /shop/public\n");
  assert.equal(robotsAllows(rules, "/shop/private"), false);
  assert.equal(robotsAllows(rules, "/shop/public/x"), true);
  assert.equal(robotsAllows(parseRobots(""), "/anything"), true);
  // 我们的 bot 有专门一组时优先用那一组
  const special = parseRobots("User-agent: sohogptbot\nDisallow: /\n\nUser-agent: *\nDisallow:\n");
  assert.equal(robotsAllows(special, "/", ["sohogptbot"]), false);
  assert.equal(robotsAllows(special, "/", []), true);
});
