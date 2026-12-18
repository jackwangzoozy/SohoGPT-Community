/**
 * 0121 · 第 1 步找公司 + 第 4 步补官网：**按官方文档的真实响应结构取证**。
 *
 * 依据（Codex 独立打开 https://docs.tavily.com/documentation/api-reference/endpoint/search）：
 * 200 响应的 results[] 只有 title / url / content / score / raw_content 这类普通网页字段，
 * 示例 url 是 britannica.com/facts/Lionel-Messi —— **没有** `knowledge/company/` 前缀，
 * 也**不保证**正文里有固定的 `Website:` / `Headquarters:` 行。
 *
 * 所以这两件事必须靠“普通网页 + 原文证据”来判断：
 *   - 找公司兜底：只收首页形态、且正文有企业自述证据的站点；
 *   - 补官网：公司名要能在标题/正文/域名里对上，地区明显不符要拒绝，目录站/社交/新闻一律不收。
 * 文章、目录、社交、同名异地、别家公司 —— 全部要有拒绝用例。
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, schema } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { createAccount } from "../lib/api-center/accounts";
import { ledgerSpend } from "../lib/api-center/quota";
import { searchCompanyWebsite, CompanyWebsiteError, searchCompanies } from "../lib/search";

before(setupDb);
after(teardownDb);

const originalFetch = globalThis.fetch;
beforeEach(async () => {
  globalThis.fetch = originalFetch;
  process.env.EXA_API_KEY = "test-exa";
  process.env.TAVILY_API_KEY = "test-tavily";
  await asSystem(async (tx) => {
    await tx.delete(schema.apiAccountLeases);
    await tx.delete(schema.apiUsageLedger);
    await tx.delete(schema.apiRequestAttempts);
    await tx.delete(schema.apiProviderAccounts).where(eq(schema.apiProviderAccounts.providerId, "tavily"));
  });
});

type Hit = { title: string; url: string; content: string };

/** 官方文档里的普通网页结果，没有 knowledge 前缀、没有固定字段 */
const HOME: Hit = {
  title: "Doha Linens WLL | Linen Suppliers in Qatar",
  url: "https://dohalinens.qa/",
  content: "Doha Linens WLL is a wholesale supplier of hotel bed linen and towels. We are based in Doha, Qatar and have supplied hotels since 1998. Contact us for quotations.",
};
const ARTICLE: Hit = {
  title: "Qatar's linen imports rose 12% this year",
  url: "https://textile-news.example/story/qatar-linen-2026",
  content: "Analysts said Qatar's linen imports rose 12% this year, driven by hotel construction. Doha Linens WLL was mentioned in the report.",
};
const DIRECTORY: Hit = {
  title: "Doha Linens WLL - Yellow Pages Qatar",
  url: "https://www.yellowpages-qatar.example/company/doha-linens",
  content: "Company listing: Doha Linens WLL, Doha, Qatar. Phone and address.",
};
const SOCIAL: Hit = {
  title: "Doha Linens WLL | LinkedIn",
  url: "https://www.linkedin.com/company/doha-linens",
  content: "Doha Linens WLL — 51-200 employees — Hospitality. Headquarters: Doha, Qatar.",
};
const OTHER_COMPANY: Hit = {
  title: "Gulf Textiles Trading",
  url: "https://gulftextiles.test/",
  content: "Gulf Textiles Trading is a family-run importer of fabrics based in Dubai, United Arab Emirates. We are a distributor since 2005.",
};
const SAME_NAME_ELSEWHERE: Hit = {
  title: "Doha Linens LLC",
  url: "https://dohalinens-usa.test/",
  content: "Doha Linens LLC is a linen rental company based in Chicago, United States. We are a local laundry service.",
};
const HOME_ALT: Hit = {
  title: "Doha Linens WLL - Home",
  url: "https://dohalinens.qa/en/home",
  content: "Doha Linens WLL, wholesale linen supplier in Doha, Qatar. Our company has served hotels since 1998.",
};

function mockTavily(results: Hit[], opts: { status?: number } = {}) {
  const seen: { url: string; body: string }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url: String(url), body: String(init?.body ?? "") });
    if (opts.status && opts.status >= 400) {
      return new Response(JSON.stringify({ detail: { error: "upstream says no" } }), { status: opts.status });
    }
    return new Response(JSON.stringify({ results, query: "x", response_time: 0.3 }), { status: 200 });
  }) as typeof fetch;
  return seen;
}

function mockExaDownTavilyUp(results: Hit[]) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (/exa/i.test(String(url))) return new Response(JSON.stringify({ error: "invalid api key" }), { status: 401 });
    void init;
    return new Response(JSON.stringify({ results }), { status: 200 });
  }) as typeof fetch;
}

/* ---------------- 第 4 步：补官网 ---------------- */

test("0121 补官网：普通网页结构的官方首页能认出来，并留原文证据", async () => {
  await createAccount({ providerId: "tavily", name: `evidence-${crypto.randomUUID()}`, apiKey: `key-${crypto.randomUUID()}`, priority: 1, quotaTotal: null, maxConcurrency: 2, verifyNow: false });
  mockTavily([HOME, ARTICLE, DIRECTORY, SOCIAL]);
  const p = await searchCompanyWebsite({ companyName: "Doha Linens WLL", country: "Qatar" });
  assert.ok(p, "官方首页就在结果里，却没有认出来");
  assert.equal(p!.domain, "dohalinens.qa");
  assert.equal(p!.website, "https://dohalinens.qa");
  assert.match(p!.name, /Doha Linens/i);
  assert.equal(p!.sourceUrl, "https://dohalinens.qa/", "必须把来源页面留给调用方做证据");
  const spend = await ledgerSpend({ providerId: "tavily" });
  assert.equal(spend.units, 1, "补官网仍应走账号池记 1 次请求");
  const [lease] = await asSystem((tx) => tx.select().from(schema.apiAccountLeases));
  assert.equal(lease.state, "settled");
});

test("0121 补官网：同名但地区对不上必须拒绝，不能当成本地那家", async () => {
  mockTavily([SAME_NAME_ELSEWHERE]);
  await assert.rejects(
    searchCompanyWebsite({ companyName: "Doha Linens WLL", country: "Qatar" }),
    (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "unverified",
    "把美国芝加哥的同名公司当成了卡塔尔那家",
  );
});

test("0121 补官网：别家公司、目录站、社交、新闻都要拒绝（不能落永久 miss）", async () => {
  for (const [label, hit] of [["别家公司", OTHER_COMPANY], ["目录站", DIRECTORY], ["社交", SOCIAL], ["新闻", ARTICLE]] as const) {
    mockTavily([hit]);
    await assert.rejects(
      searchCompanyWebsite({ companyName: "Doha Linens WLL", country: "Qatar" }),
      (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "unverified",
      `${label}被当成了官网；而且这种“证据不足”不能返回 null（null 会被落成永久 miss）`,
    );
  }
});

test("0121 补官网：供应商零结果才算明确没有；服务失败必须抛可区分错误", async () => {
  mockTavily([]);
  assert.equal(await searchCompanyWebsite({ companyName: "不存在的公司名 XYZ" }), null, "零结果应返回 null");

  mockTavily([], { status: 500 });
  await assert.rejects(
    searchCompanyWebsite({ companyName: "Doha Linens WLL" }),
    (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "upstream",
    "服务故障不能变成 null（否则会写永久 miss）",
  );
});

test("0121 补官网：域名只从结果 URL 取，同一域名多页只算一家", async () => {
  mockTavily([HOME, HOME_ALT]);
  const p = await searchCompanyWebsite({ companyName: "Doha Linens WLL", country: "Qatar" });
  assert.equal(p!.domain, "dohalinens.qa");
  assert.equal(p!.website, "https://dohalinens.qa", "官网地址取 URL 的 origin，不要拼路径");
});

/* ---------------- 第 1 步：找公司兜底 ---------------- */

test("0121 找公司兜底：普通网页的官方首页+企业自述能成为候选，文章/目录/社交不进", async () => {
  mockExaDownTavilyUp([HOME, ARTICLE, DIRECTORY, SOCIAL]);
  const outcome = await searchCompanies({ query: "linen importers in Qatar", count: 3, country: "Qatar" });
  assert.deepEqual(outcome.attempts.map((a) => a.provider), ["exa", "tavily"]);
  assert.equal(outcome.items.length, 1, `文章/目录/社交混进来了：${outcome.items.map((c) => c.domain).join(",")}`);
  assert.equal(outcome.items[0]!.domain, "dohalinens.qa");
  assert.equal(outcome.items[0]!.provider, "tavily");
  assert.ok(outcome.items[0]!.description.length > 20, "描述要来自原文，不能是拼出来的");
});

test("0121 找公司兜底：同一域名只出一条", async () => {
  mockExaDownTavilyUp([HOME, HOME_ALT]);
  const outcome = await searchCompanies({ query: "linen importers in Qatar", count: 5 });
  assert.equal(outcome.items.length, 1, `同一域名出了 ${outcome.items.length} 条`);
  assert.equal(outcome.items[0]!.domain, "dohalinens.qa");
});

test("0121 找公司兜底：没有企业自述证据的普通网页（纯介绍/目录）不出候选", async () => {
  mockExaDownTavilyUp([{ title: "Best linen suppliers 2026", url: "https://blog.example/linen-suppliers", content: "A list of the best linen suppliers in the Middle East, ranked by editors." }]);
  const outcome = await searchCompanies({ query: "linen importers in Qatar", count: 3 });
  assert.equal(outcome.items.length, 0, "把博客列表页当成了公司");
});

/* ---------------- 第三轮：国家证据 / 响应结构 / 身份辨识度 ---------------- */

const QATAR_PAGE: Hit = {
  title: "Doha Linens WLL",
  url: "https://dohalinens.qa/",
  content: "Doha Linens WLL is a wholesale supplier based in Doha, Qatar. Contact us for quotations.",
};

function mockRaw(body: unknown) {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
}

function mockExaDownTavilyRaw(body: unknown) {
  globalThis.fetch = (async (url: string) =>
    /exa/i.test(String(url))
      ? new Response(JSON.stringify({ error: "invalid api key" }), { status: 401 })
      : new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
}

test("0121 地区：US 不能靠 Contact us 里的 us 命中，卡塔尔同名页必须拒绝", async () => {
  for (const country of ["US", "United States"]) {
    mockTavily([QATAR_PAGE]);
    await assert.rejects(
      searchCompanyWebsite({ companyName: "Doha Linens WLL", country }),
      (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "unverified",
      `country=${country} 把卡塔尔公司认成了美国（"Contact us" 里的 us 被当成国家）`,
    );
  }
});

test("0121 地区：Qatar / QA 都能认成卡塔尔，in 这种普通词不能当印度", async () => {
  mockTavily([QATAR_PAGE]);
  assert.equal((await searchCompanyWebsite({ companyName: "Doha Linens WLL", country: "Qatar" }))?.domain, "dohalinens.qa");

  mockTavily([QATAR_PAGE]);
  assert.equal((await searchCompanyWebsite({ companyName: "Doha Linens WLL", country: "QA" }))?.domain, "dohalinens.qa", "QA 没有映射成 Qatar");

  mockTavily([QATAR_PAGE]);
  await assert.rejects(
    searchCompanyWebsite({ companyName: "Doha Linens WLL", country: "IN" }),
    (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "unverified",
    `"based in" 里的 in 被当成了印度`,
  );
});

test("0121 地区：找公司兜底也按国家证据核对", async () => {
  mockExaDownTavilyUp([QATAR_PAGE]);
  const us = await searchCompanies({ query: "linen importer", count: 3, country: "US" });
  assert.equal(us.items.length, 0, "找公司把卡塔尔站点算成了美国");

  mockExaDownTavilyUp([QATAR_PAGE]);
  const qa = await searchCompanies({ query: "linen importer", count: 3, country: "QA" });
  assert.equal(qa.items.length, 1, "QA 没有命中卡塔尔站点");
});

test("0121 响应结构：缺 results / 非数组必须抛 upstream，不能当“明确没有”", async () => {
  for (const body of [{ query: "x", unexpected: "schema changed" }, { results: null }, { results: "nope" }, {}]) {
    mockRaw(body);
    await assert.rejects(
      searchCompanyWebsite({ companyName: "Doha Linens WLL" }),
      (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "upstream",
      `响应 ${JSON.stringify(body)} 被当成了“明确没有”，会让调用方落永久 miss`,
    );
  }
});

test("0121 响应结构：只有合法空数组才是 none；元素全畸形算证据不足", async () => {
  mockRaw({ results: [] });
  assert.equal(await searchCompanyWebsite({ companyName: "Doha Linens WLL" }), null);

  mockRaw({ results: [null, 42, "x"] });
  await assert.rejects(
    searchCompanyWebsite({ companyName: "Doha Linens WLL" }),
    (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "unverified",
    "畸形元素被当成了“零结果”",
  );
});

test("0121 响应结构：找公司兜底遇到未知响应要报错，不能安静返回 0 条", async () => {
  mockExaDownTavilyRaw({ query: "x", unexpected: "schema changed" });
  const out = await searchCompanies({ query: "linen importer", count: 3 });
  assert.equal(out.items.length, 0);
  assert.equal(
    out.attempts.some((a) => a.provider === "tavily" && a.status === "error"),
    true,
    `未知响应被当成了“确实没有”：${JSON.stringify(out.attempts)}`,
  );
});

test("0121 身份：只共享 Trading/International/Supplies 这类通用词，不算同一家", async () => {
  const other: Hit = {
    title: "Doha Trading International Supplies",
    url: "https://doha-trading.test/",
    content: "Doha Trading International Supplies is a wholesale supplier based in Doha, Qatar. Contact us for quotations.",
  };
  mockTavily([other]);
  await assert.rejects(
    searchCompanyWebsite({ companyName: "Gulf Trading International Supplies", country: "Qatar" }),
    (e: unknown) => e instanceof CompanyWebsiteError && e.kind === "unverified",
    "只有通用词重叠就被认成同一家",
  );
});

test("0121 调用记录真的能落库（ON CONFLICT 不能因为缺唯一索引报 42P10）", async () => {
  const { recordAttempt } = await import("../lib/api-center/attempts");
  await recordAttempt({ providerId: "tavily", status: "empty", stepId: "attempt-probe-0121" });
  const rows = await asSystem((tx) => tx.select().from(schema.apiRequestAttempts));
  assert.equal(rows.filter((r) => r.stepId === "attempt-probe-0121").length, 1, "调用记录没落库，监控表永远是空的");
});
