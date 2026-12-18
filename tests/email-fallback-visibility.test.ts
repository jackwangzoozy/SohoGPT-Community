/**
 * 补邮箱「兜底可见性」的回归测试（0050）。
 *
 * 要守住两件事：
 *  1. 「本计费周期搜索次数用尽」必须被判成 quota，而不是限流 ——
 *     判错的代价是每个域名白重试 4 次，而且任务永远等不到“该充值”的提示；
 *  2. 主路成功 / 主路失败但兜底救回 / 两家都挂，必须能被分成三种，不能都塌成“没补到邮箱”。
 *
 * 1129：Hunter 已删除，补邮箱只剩 Tavily；这里的 provider 组合改用 exa + tavily 来守
 * `summarizeFallback` 这套机制本身（exa 不参与补邮箱，但机制与供应商无关）。
 * 全部用手工构造的 SearchOutcome，不打真实服务、不烧额度。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { looksLikeQuota } from "../lib/throttle";
import { summarizeFallback } from "../lib/search/index";
import { degradeText } from "../lib/autopilot/degrade";
import type { SearchOutcome } from "../lib/search/types";

test("「本计费周期搜索次数用尽」要判成额度不足，不能当限流重试", () => {
  assert.equal(
    looksLikeQuota("You've reached the limit for the number of searches per billing period included in your plan."),
    true,
  );
  // 旧写法仍然要认
  assert.equal(looksLikeQuota("You have reached your usage limit"), true);
  // 真·限流和 5xx 不能被误判成额度，否则用户被告知“要充值”
  assert.equal(looksLikeQuota("rate limit exceeded, retry later"), false);
  assert.equal(looksLikeQuota("internal server error"), false);
});

const outcome = (o: Partial<SearchOutcome<unknown>>): SearchOutcome<unknown> => ({
  items: [],
  provider: "",
  fallback: false,
  attempts: [],
  ...o,
});

test("主路直接成功：不算兜底、没有额度问题", () => {
  const s = summarizeFallback(
    outcome({
      items: [{ email: "a@boxdemo.test" }],
      provider: "tavily",
      attempts: [{ provider: "tavily", status: "ok", count: 1 }],
    }),
  );
  assert.equal(s.primaryFailed, false);
  assert.equal(s.fallbackUsed, false);
  assert.equal(s.deliveredBy, "tavily");
  assert.deepEqual(s.quotaProviders, []);
});

test("主路额度用尽、兜底救回：能看出是兜底那家给的", () => {
  const s = summarizeFallback(
    outcome({
      items: [{ email: "info@client093.test" }],
      provider: "tavily",
      fallback: true,
      attempts: [
        { provider: "exa", status: "error", count: 0, kind: "quota" },
        { provider: "tavily", status: "ok", count: 1 },
      ],
    }),
  );
  assert.equal(s.primaryFailed, true, "主路失败要能被单独识别出来（用于记“已启用兜底”）");
  assert.equal(s.primaryKind, "quota");
  assert.equal(s.fallbackUsed, true);
  assert.equal(s.fallbackOk, true);
  assert.equal(s.deliveredBy, "tavily");
  assert.deepEqual(s.quotaProviders, ["exa"], "额度耗尽的 provider 要能报给任务降级用");
});

test("主路和兜底都挂：要能区分于“这家确实没有邮箱”", () => {
  const s = summarizeFallback(
    outcome({
      attempts: [
        { provider: "exa", status: "error", count: 0, kind: "quota" },
        { provider: "tavily", status: "error", count: 0, kind: "upstream" },
      ],
      error: "搜索服务异常（exa / tavily），请稍后重试",
    }),
  );
  assert.equal(s.primaryFailed, true);
  assert.equal(s.fallbackOk, false);
  assert.equal(s.deliveredBy, "", "两家都没给结果");
  assert.equal(s.fallbackKind, "upstream");
  assert.match(s.error, /异常/);
});

test("降级文案认得出原因码，也兜得住未知码和历史码", () => {
  assert.match(degradeText("email_quota"), /Tavily/);
  assert.match(degradeText("email_quota"), /人工确认/);
  // Hunter 时代写进库的历史码仍要能显示一句正确的话
  assert.match(degradeText("hunter_quota"), /停用/);
  assert.equal(degradeText(""), "");
  assert.match(degradeText("something_new"), /需要人工确认/);
});
