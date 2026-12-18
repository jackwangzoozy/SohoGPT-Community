/**
 * 第 1 步「AI 联网找公司」的兜底（用户表格第 1 步：Exa 公司库为主，**Tavily 兜底**）。
 *
 * 2026-11-29 复核时这里还是 `withFallback("exa","exa")`，第二棒永远不跑 —— 本用例当时断言
 * 「Tavily 一次都不会被调用」，作为**缺口证据**。0121 已把第二棒换成 `tavily`，
 * 所以现在按表格要求改写为**回归测试**：Exa 故障时必须真的退到 Tavily，并把结果带回来。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";
import { searchCompanies } from "../lib/search";

before(setupDb);
after(teardownDb);

test("第 1 步兜底：Exa 挂了会退到 Tavily，并把公司带回来（表格要求）", async () => {
  const saved = { exa: process.env.EXA_API_KEY, tavily: process.env.TAVILY_API_KEY, provider: process.env.SOHOGPT_COMPANY_SEARCH_PROVIDER };
  process.env.EXA_API_KEY = "test-exa";
  process.env.TAVILY_API_KEY = "test-tavily";
  process.env.SOHOGPT_COMPANY_SEARCH_PROVIDER = "exa";
  const hosts: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const href = String(url);
    hosts.push(href);
    if (/exa/i.test(href)) {
      return new Response(JSON.stringify({ error: "invalid api key" }), { status: 401, headers: { "content-type": "application/json" } });
    }
    // Tavily：一条普通的网页结果，正文里有企业自述证据
    return new Response(JSON.stringify({
      results: [{
        title: "Acme Linen Trading",
        url: "https://acmelinen.com/",
        content: "Acme Linen Trading is a supplier of hotel linen and towels. founded in 1999. Headquarters: United States",
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const outcome = await searchCompanies({ query: "hotel linen importer", count: 3 });
    assert.ok(hosts.some((h) => /tavily/i.test(h)), "Exa 失败后必须真的去问 Tavily");
    assert.equal(outcome.fallback, true, "这一轮是兜底救回来的");
    assert.equal(outcome.provider, "tavily");
    assert.ok(outcome.items.length > 0, "兜底要带回公司");
    assert.equal(outcome.items[0]!.domain, "acmelinen.com");
  } finally {
    globalThis.fetch = original;
    if (saved.exa === undefined) delete process.env.EXA_API_KEY; else process.env.EXA_API_KEY = saved.exa;
    if (saved.tavily === undefined) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved.tavily;
    if (saved.provider === undefined) delete process.env.SOHOGPT_COMPANY_SEARCH_PROVIDER; else process.env.SOHOGPT_COMPANY_SEARCH_PROVIDER = saved.provider;
  }
});
