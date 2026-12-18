/**
 * 五处外部能力的「限流排队 vs 额度不足」行为验证。
 *
 * 要守住的界限只有一条：**正常跑却撞上速率/并发上限 → 排队等，继续把活干完；额度确实没了 → 立刻停并说清楚**。
 * 判反的代价不对称：
 *  - 把限流当额度 → 用户以为要充值，其实等 3 秒就好；
 *  - 把额度当限流 → 白等几十秒再报一句「请求过于频繁」，真实原因（该充值/等下个周期）被埋掉。
 *
 * 全用注入的假响应，不打真实服务，也不烧任何额度。退避间隔通过 THROTTLE_* 环境变量压到 1ms，
 * 测的是分类和次数，不是真的等。
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import { ProviderError, jsonRequest } from "../lib/search/http";
import { ImageGenError, generateImage } from "../lib/image-gen";
import { ProviderError as ActorError, clearActorCache, searchActors } from "../lib/actors/provider";
import { crawlSite } from "../lib/actors/self-crawl";
import { searchCompanies } from "../lib/search/index";

// 退避压到 1ms：下面每个用例都只关心「打了几次、判成什么」
for (const key of ["SEARCH", "ACTORS", "IMAGE", "CRAWL"]) {
  process.env[`THROTTLE_${key}_BASE_MS`] = "1";
  process.env[`THROTTLE_${key}_CAP_MS`] = "1";
  process.env[`THROTTLE_${key}_MAX_WAIT_MS`] = "5000";
}
// 各家密钥只是为了让「已配置」成立，请求全部被假 fetch 拦下
process.env.HUNTER_API_KEY = "test-key";
process.env.CLOUDFLARE_ACCOUNT_ID = "acc-test";
process.env.CLOUDFLARE_AI_TOKEN = "tok-test";
process.env.APIFY_API_TOKEN = "test-token";
process.env.APIFY_API_BASE = "https://actors.test/v2";
process.env.SELF_CRAWL_ALLOW_LOCAL = "1";

/* ---------------- 假响应 ---------------- */

type Step = { status: number; body?: unknown; headers?: Record<string, string> };

/**
 * 按顺序吐预设响应，用完之后一直重复最后一条。
 * 顺便记下每次请求的 URL，后面用来断言「到底打了几次」。
 */
function fakeFetch(steps: Step[]) {
  const calls: string[] = [];
  const fn = (async (url: string | URL | Request) => {
    calls.push(String(url));
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]!;
    const text = typeof step.body === "string" ? step.body : JSON.stringify(step.body ?? {});
    return new Response(text, {
      status: step.status,
      headers: { "content-type": "application/json", ...(step.headers ?? {}) },
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

/** 只有文件头 + SOF0 段的 JPEG，够 imageSize 读出宽高 */
function fakeJpeg(width = 1024, height = 1024): Buffer {
  const b = Buffer.alloc(32);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  b[3] = 0xc0;
  b[4] = 0x00;
  b[5] = 0x11;
  b[6] = 0x08;
  b.writeUInt16BE(height, 7);
  b.writeUInt16BE(width, 9);
  b[30] = 0xff;
  b[31] = 0xd9;
  return b;
}

const realFetch = globalThis.fetch;
const patch = (fn: typeof fetch) => {
  globalThis.fetch = fn;
};
after(() => {
  globalThis.fetch = realFetch;
});

/* ---------------- 1. 搜索层（Exa / Tavily 共用） ---------------- */

const searchUrl = "https://search.test/query";

test("搜索：429 限流 → 排队重试，第 3 次成功", async () => {
  const { fn, calls } = fakeFetch([
    { status: 429, body: { error: "rate limit exceeded" } },
    { status: 429, body: { error: "too many requests" } },
    { status: 200, body: { results: ["ok"] } },
  ]);
  patch(fn);
  const out = await jsonRequest("exa", searchUrl, { method: "POST", body: "{}" });
  assert.deepEqual(out, { results: ["ok"] });
  assert.equal(calls.length, 3, "两次限流之后第三次应继续，而不是直接失败");
});

test("搜索：429 给了 Retry-After 就按它等，不自己乱猜", async () => {
  const { fn, calls } = fakeFetch([
    { status: 429, body: {}, headers: { "retry-after": "1" } },
    { status: 200, body: { ok: 1 } },
  ]);
  patch(fn);
  const started = Date.now();
  await jsonRequest("exa", searchUrl, {});
  assert.equal(calls.length, 2);
  assert.ok(Date.now() - started >= 900, "应该真的等了约 1 秒（Retry-After 优先于退避基数）");
});

test("搜索：402 → 额度不足，一次都不重试", async () => {
  const { fn, calls } = fakeFetch([{ status: 402, body: { error: "no more credits" } }]);
  patch(fn);
  await assert.rejects(jsonRequest("exa", searchUrl, {}), (e: unknown) => {
    assert.ok(e instanceof ProviderError);
    assert.equal(e.kind, "quota");
    assert.equal(e.throttled, false, "额度不足不能被当成「等一会儿就好」");
    assert.equal(e.retryable, false, "换服务也没用，别去兜底烧另一份额度");
    assert.match(e.message, /额度不足/);
    return true;
  });
  assert.equal(calls.length, 1);
});

test("搜索：429 但文案是 usage limit → 判成额度不足，不重试", async () => {
  const { fn, calls } = fakeFetch([
    { status: 429, body: { errors: [{ id: "usage_limit", details: "You have reached your usage limit." }] } },
  ]);
  patch(fn);
  await assert.rejects(jsonRequest("tavily", searchUrl, {}), (e: unknown) => {
    assert.equal((e as ProviderError).kind, "quota");
    return true;
  });
  assert.equal(calls.length, 1, "同一个 429 码，靠文案分出来，不能白等");
});

test("搜索：供应商 403 带速率文案 → 当限流重试，不是密钥错", async () => {
  const { fn, calls } = fakeFetch([
    { status: 403, body: { errors: [{ details: "Rate limit exceeded, please try again later" }] } },
    { status: 200, body: { data: { emails: [] } } },
  ]);
  patch(fn);
  await jsonRequest("tavily", searchUrl, {});
  assert.equal(calls.length, 2, "403 带速率文案必须重试（Hunter 曾经就是这么返回超速率的）");
});

test("搜索：403 但没有速率文案 → 鉴权问题，不重试", async () => {
  const { fn, calls } = fakeFetch([{ status: 403, body: { errors: [{ details: "invalid api key" }] } }]);
  patch(fn);
  await assert.rejects(jsonRequest("tavily", searchUrl, {}), (e: unknown) => {
    assert.equal((e as ProviderError).kind, "auth");
    return true;
  });
  assert.equal(calls.length, 1);
});

// 1129：Hunter 业务层（200 响应里藏 429 / restricted_account）已随 Hunter 删除

/* ---------------- 3. Cloudflare 生图 ---------------- */

test("生图：429 限流 → 排队重试，第 2 次成功", async () => {
  const { fn, calls } = fakeFetch([
    { status: 429, body: { errors: [{ message: "too many requests" }] } },
    { status: 200, body: { result: { image: fakeJpeg().toString("base64") } } },
  ]);
  const img = await generateImage({ prompt: "a linen shop" }, { fetchImpl: fn });
  assert.equal(img.width, 1024);
  assert.equal(calls.length, 2);
});

test("生图：429 + 每日 neurons 用完 → 额度不足，立刻停", async () => {
  const { fn, calls } = fakeFetch([
    { status: 429, body: { errors: [{ message: "you have used up your daily free allocation of 10000 neurons" }] } },
  ]);
  await assert.rejects(generateImage({ prompt: "a linen shop" }, { fetchImpl: fn }), (e: unknown) => {
    assert.ok(e instanceof ImageGenError);
    assert.match(e.message, /额度不足/);
    return true;
  });
  assert.equal(calls.length, 1, "额度没了当天不会再成功，别浪费请求");
});

test("生图：402 → 额度不足，不重试", async () => {
  const { fn, calls } = fakeFetch([{ status: 402, body: { errors: [{ message: "payment required" }] } }]);
  await assert.rejects(generateImage({ prompt: "a linen shop" }, { fetchImpl: fn }), /额度不足/);
  assert.equal(calls.length, 1);
});

test("生图：5xx 冷启动抖动 → 重试一次就好了", async () => {
  const { fn, calls } = fakeFetch([
    { status: 503, body: { errors: [{ message: "service unavailable" }] } },
    { status: 200, body: { result: { image: fakeJpeg(768, 768).toString("base64") } } },
  ]);
  const img = await generateImage({ prompt: "a linen shop" }, { fetchImpl: fn });
  assert.equal(img.width, 768);
  assert.equal(calls.length, 2);
});

test("生图：一直 5xx 只再试一次就报错（对方坏了，多试只是让用户干等）", async () => {
  const { fn, calls } = fakeFetch([{ status: 500, body: { errors: [{ message: "internal error" }] } }]);
  await assert.rejects(generateImage({ prompt: "a linen shop" }, { fetchImpl: fn }), /Cloudflare 侧出错/);
  assert.equal(calls.length, 2, "限流才值得多等几轮，5xx 不值得");
});

test("生图：参数错误（400）不该重试", async () => {
  const { fn, calls } = fakeFetch([{ status: 400, body: { errors: [{ message: "invalid prompt" }] } }]);
  await assert.rejects(generateImage({ prompt: "a linen shop" }, { fetchImpl: fn }));
  assert.equal(calls.length, 1);
});

/* ---------------- 4. 采集平台（Apify） ---------------- */

test("Apify：429 限流 → 排队重试后成功", async () => {
  const { fn, calls } = fakeFetch([
    { status: 429, body: { error: { type: "rate-limit-exceeded", message: "slow down" } } },
    { status: 200, body: { data: { items: [{ id: "a1", username: "acme", name: "maps", title: "Maps" }] } } },
  ]);
  patch(fn);
  const out = await searchActors("maps");
  assert.equal(out.length, 1);
  assert.equal(calls.length, 2);
});

test("Apify：并发名额满了 → 也排队重试（免费版每账户 5 个并发 run）", async () => {
  const { fn, calls } = fakeFetch([
    { status: 400, body: { error: { type: "concurrent-runs-limit", message: "too many runs running" } } },
    { status: 200, body: { data: { items: [] } } },
  ]);
  patch(fn);
  await searchActors("maps");
  assert.equal(calls.length, 2, "并发占满属于「等前面结束就好」，必须重试");
});

/**
 * 402 的两种含义要分开判，这组用例把「对账」这一步钉死。
 *
 * 背景：402 曾经一律等于「余额不足」，可 Apify 也会因为「这次请求的预算太小」「内存池排不下」
 * 回 402，而账户还剩一大半额度。判错的代价是不对称的：把好账户当没钱，它会一路被踢出调度，
 * 接着它先前建的 run 谁都读不到（403），任务永远收不了尾。
 * 现在 402 一律先打 `/users/me/limits` 对账，账单说了算。
 */
test("Apify：402 + 账单确认额度用满 → 判额度不足，立刻停", async () => {
  const { fn, calls } = fakeFetch([
    { status: 402, body: { error: { type: "not-enough-usage", message: "monthly usage exceeded" } } },
    { status: 200, body: { data: { current: { monthlyUsageUsd: 9.99 }, limits: { maxMonthlyUsageUsd: 10 } } } },
  ]);
  patch(fn);
  await assert.rejects(searchActors("maps"), (e: unknown) => {
    const err = e as ActorError;
    assert.equal(err.code, "insufficient_funds");
    assert.equal(err.retryable, false);
    return true;
  });
  assert.equal(calls.length, 2, "一次发起 + 一次对账，不对同一个请求重试");
  clearActorCache();
});

test("Apify：402 但账单还有余量 → 只算这一次请求被拒，不冤枉账户", async () => {
  const { fn, calls } = fakeFetch([
    { status: 402, body: { error: { type: "actor-memory-limit-exceeded", message: "requested 8192MB over limit" } } },
    { status: 200, body: { data: { current: { monthlyUsageUsd: 3.7 }, limits: { maxMonthlyUsageUsd: 10 } } } },
  ]);
  patch(fn);
  await assert.rejects(searchActors("maps"), (e: unknown) => {
    const err = e as ActorError;
    assert.notEqual(err.code, "insufficient_funds", "账户还剩 $6.3，绝不能报余额不足");
    assert.equal(err.code, "resource_limit", "内存池排不下是资源问题，不是余额问题");
    return true;
  });
  assert.equal(calls.length, 1, "资源类 402 不需要对账，直接换账户/退出");
  clearActorCache();
});

test("Apify：402 报余额不足但账单显示头部还有空间 → 判 call_rejected，账户不动", async () => {
  const { fn, calls } = fakeFetch([
    { status: 402, body: { error: { type: "not-enough-usage", message: "budget too small for this run" } } },
    { status: 200, body: { data: { current: { monthlyUsageUsd: 3.7 }, limits: { maxMonthlyUsageUsd: 10 } } } },
  ]);
  patch(fn);
  await assert.rejects(searchActors("maps"), (e: unknown) => {
    const err = e as ActorError;
    assert.equal(err.code, "call_rejected");
    assert.match(err.message, /还剩 \$6\.30/);
    return true;
  });
  assert.equal(calls.length, 2, "一次发起 + 一次对账");
  clearActorCache();
});

test("Apify：鉴权失败不重试", async () => {
  const { fn, calls } = fakeFetch([{ status: 401, body: { error: { type: "user-or-token-not-found", message: "bad token" } } }]);
  patch(fn);
  await assert.rejects(searchActors("maps"), (e: unknown) => {
    assert.equal((e as ActorError).code, "auth");
    return true;
  });
  assert.equal(calls.length, 1);
  clearActorCache();
});

/* ---------------- 5. 自建抓取（self-crawl） ---------------- */

test("自建抓取：429 → 排队重试，等到站点放行就抓下来", async () => {
  // 这条走真实网络栈（本地假站），必须先把上面的假 fetch 还原
  globalThis.fetch = realFetch;
  const long = "We supply bed linen, towels and bathrobes to hotels across Riyadh and Jeddah. ".repeat(12);
  let hits = 0;
  const server = createServer((req, res) => {
    if (req.url === "/robots.txt") {
      res.statusCode = 404;
      return res.end("");
    }
    hits++;
    res.setHeader("content-type", "text/html");
    if (hits <= 2) {
      res.statusCode = 429;
      return res.end("<title>Slow down</title>");
    }
    return res.end(`<title>Good Co</title><p>${long}</p>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const out = await crawlSite(`http://127.0.0.1:${port}/`);
    assert.equal(out.ok, true, "两次 429 之后应继续抓，而不是把站判给付费平台");
    assert.ok(out.items.length >= 1);
    assert.equal(hits, 3);
  } finally {
    server.close();
  }
});

/* ---------------- 6. 兜底层：额度不足不能被说成「稍后重试」 ---------------- */

test("两家都额度不足 → outcome.error 要说额度不足，不是「服务异常，请稍后重试」", async () => {
  const savedTavily = process.env.TAVILY_API_KEY;
  process.env.EXA_API_KEY = "test-exa";
  process.env.TAVILY_API_KEY = "test-tavily";
  const { fn } = fakeFetch([{ status: 402, body: { error: "no more credits" } }]);
  patch(fn);
  try {
    const out = await searchCompanies({ query: "linen importers in Qatar", keywords: ["linen"], count: 3 });
    // 1129 起找公司是 Exa 主 + Tavily 兜底：两家都真的被尝试，才有资格说「两家都额度不足」
    assert.deepEqual(out.attempts.map((a) => a.provider), ["exa", "tavily"], "兜底没上场，就不能说「两家」");
    assert.deepEqual(out.items, []);
    const err = String(out.error ?? "");
    assert.match(err, /额度不足/, "真实原因是额度，说成「稍后重试」会让人一直重试到天亮");
    assert.match(err, /Exa/);
    assert.match(err, /Tavily/, "两家都额度不足，文案要都点名");
    assert.equal(out.attempts.every((a) => a.kind === "quota"), true);
  } finally {
    if (savedTavily === undefined) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = savedTavily;
  }
});
