import { test } from "node:test";
import assert from "node:assert/strict";
import { aiPickCompanies, aiSearchQueries, keepEmailForDomain, rankPeople } from "@/lib/actors/ai-discovery";

test("AI 挑公司：只认搜索结果里出现过的域名，去重，用官网首页", async () => {
  const hits = [
    { title: "Rolaco Hospitality", url: "https://www.client087.test/hospitality", description: "OS&E and linen" },
    { title: "Top 20 Hotel Linen Suppliers", url: "https://hotemax.com/top-20", description: "ranked list" },
    { title: "Rolaco again", url: "https://client087.test/contact", description: "" },
  ];
  const complete = async () =>
    JSON.stringify({
      companies: [
        { i: 0, companyName: "Rolaco Hospitality Supplies", website: "https://www.client087.test/hospitality", summary: "吉达酒店用品供应商", buyerType: "distributor" },
        { i: 2, companyName: "Rolaco", website: "client087.test", summary: "重复", buyerType: "" },
        { companyName: "Made Up Co", website: "https://invented.example", summary: "编的", buyerType: "" },
      ],
    });
  const picked = await aiPickCompanies({ hits, country: "Saudi Arabia", buyerType: "distributor", product: "hotel linen", complete });
  assert.equal(picked?.length, 1);
  assert.equal(picked?.[0]?.website, "https://client087.test");
  assert.equal(picked?.[0]?.summary, "吉达酒店用品供应商");
});

test("AI 挑公司：模型输出坏了返回 null，调用方退回规则抽取", async () => {
  const picked = await aiPickCompanies({ hits: [{ title: "x", url: "https://x.com", description: "" }], country: "", buyerType: "", product: "", complete: async () => "not json" });
  assert.equal(picked, null);
});

test("AI 搜索词：去掉前几轮搜过的", async () => {
  const complete = async () => JSON.stringify({ queries: ["hotel supplies distributor Riyadh", "OS&E supplier Jeddah", "x"] });
  const q = await aiSearchQueries({ country: "沙特", countryEn: "Saudi Arabia", cities: [], buyerType: "distributor", keywords: [], product: "", round: 1, used: ["Hotel supplies distributor Riyadh"], complete });
  assert.deepEqual(q, ["OS&E supplier Jeddah"]);
});

test("补邮箱：本公司域名/子域、同品牌不同后缀收；免费邮箱要有自家出处；别家域名不要", () => {
  assert.equal(keepEmailForDomain("inquiries@sa.samplelinen.com", "https://sa.samplelinen.com/about", "sa.samplelinen.com"), true, "子域同公司");
  assert.equal(keepEmailForDomain("info@client087.test", "https://client087.test/contact", "www.client087.test"), true, "裸域名");
  assert.equal(keepEmailForDomain("info@archi-site.test", "https://archisite.sa", "archisite.sa"), true, "同品牌不同后缀");
  assert.equal(keepEmailForDomain("sampleuser@gmail.com", "https://www.facebook.com/rolaco", "client087.test"), true, "自己 Facebook 上公布的 Gmail 收");
  assert.equal(keepEmailForDomain("sampleuser@gmail.com", "https://some-directory.example/x", "gentelle.com"), false, "名录上抄的 Gmail 不要");
  assert.equal(keepEmailForDomain("x@client057.test", "https://client087.test/contact", "client087.test"), false, "别家域名不要");
});

test("补资料：采购排在老板/总经理前，非决策岗直接剔除", () => {
  const ranked = rankPeople([
    { name: "Zeyad Ali", title: "General Manager", source: "https://client087.test/management" },
    { name: "Sara Noor", title: "Procurement Manager", source: "https://linkedin.com/in/sara" },
    { name: "Bob", title: "Accountant", source: "https://x.test" },
  ]);
  assert.deepEqual(ranked.map((p) => p.name), ["Sara Noor", "Zeyad Ali"]);
});

test("1129 补联系方式只剩 AI 查邮箱一级：试过即判耗尽", async () => {
  const { nextLookupStage, triedLookups } = await import("@/lib/autopilot/collect");
  const lead = { leadId: "a", companyName: "A", website: "https://a.com", phone: "+966500000000", country: "沙特" };
  const tried = triedLookups([]);
  assert.equal(nextLookupStage(lead, tried, ["contacts", "linkedin", "whatsapp"], () => false, true), "ai_email");
  tried.aiEmail.add("a");
  // 联系页 / 社媒 / WhatsApp 三级已下线，Tavily 试过就没有下一级了
  assert.equal(nextLookupStage(lead, tried, ["contacts", "linkedin", "whatsapp"], () => false, true), null);
});
