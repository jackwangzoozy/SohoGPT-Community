import assert from "node:assert/strict";
import { test } from "node:test";
import { buildChecks, type PreflightInput } from "../lib/autopilot/checks";
import { verifyOnSite } from "../lib/chat-web-find";
import { buildMarketPlan } from "../lib/market-plan";

test("托管预检允许只配置公司搜索服务的新账号拓客", () => {
  const input = {
    countries: ["Canada"], buyerTypes: ["Distributor"], mode: "fixed", balance: 100,
    reserveCredits: 0, capCredits: 100, goalQualifiedLeads: 0, creditsSpent: 0,
    pace: "balanced", autonomy: "draft", smtpId: "", mailboxes: [],
    companies: [{ id: "brand", name: "Brand", product: "Lighting" }], leadCount: 0,
    apifyConfigured: false, companySearchConfigured: true, dailyCapCredits: 0, dailyCapPerMailbox: 0,
  } satisfies PreflightInput & { companySearchConfigured: boolean };
  assert.equal(buildChecks(input).ready, true);
});

test("市场计划保留已检索的原文和出处，并标出资料缺口", async () => {
  const plan = await buildMarketPlan({ companyId: "brand", product: "Lighting", country: "Canada", buyerType: "Distributor" }, {
    cities: async () => ["Toronto"],
    queries: async () => ["lighting distributors Toronto"],
    search: async ({ query }) => ({ items: query.includes("trade statistics")
      ? [{ url: "https://example.test/trade", title: "2024 import figures", content: "2024 headline for lighting imports.", provider: "exa" }]
      : [], provider: "exa", fallback: false, attempts: [] }),
  });
  assert.deepEqual(plan.cities, ["Toronto"]);
  assert.deepEqual(plan.keywords, ["lighting distributors Toronto"]);
  assert.deepEqual(plan.evidence, [{ url: "https://example.test/trade", topic: "规模与进口", title: "2024 import figures", excerpt: "2024 headline for lighting imports." }]);
  assert.deepEqual(plan.gaps, ["买家与渠道暂无可引用材料", "准入暂无可引用材料"]);
});

test("官网替换邮箱时，新地址不能继承 Hunter 对旧地址的验证", async () => {
  const result = await verifyOnSite({
    companyName: "Buyer", website: "https://buyer.test", email: "old@buyer.test",
    emailConfidence: "verified", phone: "", whatsapp: "", contactName: "", contactTitle: "",
    type: "", city: "", summary: "", sources: [],
  }, async () => ({ ok: true, reason: "", items: [{ emails: ["new@buyer.test"] }] }));
  assert.equal(result.email, "new@buyer.test");
  assert.equal(result.emailConfidence, "public_found");
});
