import assert from "node:assert/strict";
import { test } from "node:test";
import { WHATSAPP_VERIFY } from "../lib/actors/catalog";
import { extractResearch } from "../lib/research";
import { applyNarration, buildResearchReport, joinCustomerNotes, narrateReport, screenLead } from "../lib/research-report";
import { collectUnit, keysToRemember, tallyRound } from "../lib/autopilot/collect";
import { freshSites, prospectCalls, type ProspectCall } from "../lib/autopilot/prospect";
import { brandName, isJunkPage, judgeFit, propertyUrl } from "../lib/lead-fit";
import { formatOutreachBody, parseModelEmail, wordCount } from "../lib/write-email";

const linen = "We distribute hotel linen and bedding to hotels across Saudi Arabia for more than two hundred rooms.";

function distributor(extra: { notes?: string; business?: string; buyerTypes?: string[]; website?: string; email?: string; crawlAttempted?: boolean; pageText?: string }) {
  return screenLead({
    companyName: "Al Noor Linen",
    business: extra.business ?? linen,
    notes: extra.notes ?? "",
    product: "酒店布草",
    buyerTypes: extra.buyerTypes ?? ["连锁酒店"],
    email: extra.email ?? "sales@alnoor.example",
    website: extra.website ?? "https://alnoor.example",
    evidenceExcerpts: 2,
    crawlAttempted: extra.crawlAttempted ?? true,
    pageText: extra.pageText ?? linen,
  });
}

test("报告里的「没有发现竞争对手」和 no competitors found 不会把分销商打成竞争对手", () => {
  const report = buildResearchReport({
    companyName: "Al Noor Linen",
    country: "沙特",
    buyerType: "分销商",
    website: "https://alnoor.example",
    business: linen,
    product: "酒店布草",
    sources: [{ channel: "content", sourceUrl: "https://alnoor.example/", evidence: { text: linen } }],
    score: 90,
    qualified: true,
    reasons: [],
  });
  assert.match(report.text, /没有发现竞争对手/);
  const fromReport = distributor({ notes: joinCustomerNotes(report.text, "采购酒店布草") });
  assert.equal(fromReport.reasons.includes("竞争对手或制造商"), false);
  assert.equal(fromReport.qualified, true);

  const english = distributor({
    notes: "Research report: no competitors found in this market.",
    business: `${linen} We distribute products from leading manufacturers.`,
    pageText: `${linen} We distribute products from leading manufacturers.`,
  });
  assert.equal(english.scored.competitor, false);
  assert.equal(english.reasons.includes("竞争对手或制造商"), false);
  assert.equal(english.qualified, true);

  const maker = distributor({
    notes: "我们是竞争对手",
    business: "we manufacture hotel linen in our factory and sell bedding",
    pageText: "we manufacture hotel linen in our factory and sell bedding",
  });
  assert.equal(maker.scored.competitor, true);
  assert.ok(maker.reasons.includes("竞争对手或制造商"));
  assert.equal(maker.qualified, false);
});

test("中文品类能对上英文页面，联系方式抓取不会写成官网无法核验", () => {
  const englishPage = distributor({
    business: "Bed linen and towels for hotel groups in the Gulf.",
    pageText: "Bed linen and towels for hotel groups in the Gulf, with a showroom.",
  });
  assert.equal(englishPage.reasons.includes("产品不是核心采购品类"), false);

  const contactsOnly = distributor({ crawlAttempted: false, pageText: "", website: "https://alnoor.example" });
  assert.equal(contactsOnly.reasons.includes("官网无法核验"), false);

  const crawledEmpty = distributor({ crawlAttempted: true, pageText: "", business: "", notes: "" });
  assert.ok(crawledEmpty.reasons.includes("官网无法核验"));
  // 爬虫没抓到正文，但搜索摘要/AI 介绍里有业务描述：不算无法核验
  const crawlBlocked = distributor({ crawlAttempted: true, pageText: "", business: "利雅得酒店用品分销商，供应酒店床品、毛巾和浴袍给连锁酒店" });
  assert.equal(crawlBlocked.reasons.includes("官网无法核验"), false);
});

test("进口商战役里的酒店物业降分，连锁酒店采购布草仍然保留", () => {
  const property = "https://www.client040.test/hotels/us/en/riyadh/example";
  assert.ok(propertyUrl(property).includes("/hotels/"));
  assert.equal(propertyUrl(property).replace(/\/$/, "").endsWith("client040.test"), false);
  const importer = distributor({
    buyerTypes: ["importer"],
    website: property,
    email: "reservations@client040.test",
    business: "Guest booking desk for this hotel property.",
    pageText: "Guest booking desk for this hotel property. reservations@client040.test",
  });
  assert.ok(importer.reasons.includes("买家类型不符"));
  const hotelBuyer = distributor({
    buyerTypes: ["连锁酒店"],
    website: property,
    business: linen,
    pageText: linen,
  });
  assert.equal(hotelBuyer.reasons.includes("买家类型不符"), false);
  assert.equal(hotelBuyer.qualified, true);
});

test("404 和导航页不作为业务证据", () => {
  assert.equal(isJunkPage("404 Page not found"), true);
  const menu = Array.from({ length: 8 }, (_, i) => `[Link ${i}](https://alnoor.example/${i})`).join(" ");
  assert.equal(isJunkPage(menu), true);
  const draft = extractResearch({
    customer: { companyName: "Al Noor Linen", website: "https://alnoor.example", email: "sales@alnoor.example" },
    sources: [
      { channel: "content", sourceUrl: "https://alnoor.example/missing", evidence: { text: "404 Page not found" } },
      { channel: "content", sourceUrl: "https://alnoor.example/menu", evidence: { markdown: menu } },
      { channel: "content", sourceUrl: "https://alnoor.example/about", evidence: { text: linen } },
    ],
  });
  assert.doesNotMatch(draft.business, /404|Link 0/);
  assert.match(draft.business, /hotel linen/);
  assert.equal(draft.evidence.some((e) => /404/.test(e.excerpt)), false);
});

test("七天内抓过的域名跳过，酒店路径单独保留", () => {
  const sites = [{ website: "https://www.samplepalace.com/hotels/a", email: "" }];
  assert.equal(freshSites(sites, [{ domain: "samplepalace.com", at: Date.now() - 1000 }]).length, 0);
  assert.equal(freshSites(sites, [{ domain: "samplepalace.com", at: Date.now() - 8 * 24 * 60 * 60 * 1000 }]).length, 1);
  const calls = prospectCalls({ country: "沙特", buyerType: "分销商" }, ["酒店布草"], 5, ["search"]);
  const search = calls.find((c) => c.actorId === "apify/google-search-scraper");
  assert.match(String(search?.input.queries), /hotel linen/);
  assert.equal(search?.input.countryCode, "sa");
  /**
   * 2026-11-29 12 步对齐：领英 / Facebook 已从发现渠道删除（旧的「只剩社媒时退回去做发现」也没有了），
   * 所以不管组合里写什么，都不该再产出 `harvestapi/linkedin-company-search` 这种公司搜索调用。
   * 第 7 步找人走的是独立 actor（decisionMakerCall → memo23），见 tests/channel-mix-12step.test.ts。
   */
  const retired = prospectCalls({ country: "沙特", buyerType: "分销商" }, ["酒店布草"], 5, ["linkedin", "facebook"]);
  assert.equal(retired.some((c) => c.actorId === "harvestapi/linkedin-company-search"), false);
  assert.equal(WHATSAPP_VERIFY.actorId, "devscrapper/whatsapp-number-validator");
  assert.deepEqual(WHATSAPP_VERIFY.build({ phones: ["+966 50 000 0001"], limit: 5 }).phoneNumbers, ["966500000001"]);
});

test("并发被拒会在退避后重试（0050：以前退避键不落盘，这一轮永远重跑）", async () => {
  const seen: string[] = [];
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const launch = async (_userId: string, call: ProspectCall) => {
    seen.push(call.channel);
    if (call.channel === "maps" && seen.filter((c) => c === "maps").length === 1) {
      return { ok: false, error: "the actor run was rejected by the concurrency limit" };
    }
    return { ok: true, runId: `run-${call.channel}` };
  };
  const opts = {
    userId: "u",
    campaignId: "c",
    unit: { id: "unit", country: "沙特", buyerType: "分销商" },
    keywords: ["酒店布草"],
    channels: ["maps"],
    sites: [] as { website: string }[],
    phones: [] as string[],
    launch,
    emit: async (type: string, payload: Record<string, unknown>) => {
      events.push({ type, payload });
    },
  };
  const first = await collectUnit({ ...opts, launched: new Set() });
  assert.equal(first.started.includes("maps"), false);
  assert.equal(events.some((e) => e.type === "prospect_failed" && /concurrency/i.test(String(e.payload.reason))), true);
  assert.equal([...keysToRemember(events)].some((k) => k.includes("|maps|")), true);
  const later = keysToRemember(events, Date.now() + 3 * 60 * 1000);
  assert.equal([...later].some((k) => k.includes("|maps|")), false);
  const second = await collectUnit({ ...opts, launched: new Set(later) });
  assert.ok(second.started.includes("maps"));
  assert.equal(seen.filter((c) => c === "maps").length, 2);

  const stuck = keysToRemember(
    [{ type: "prospect_failed", payload: { key: "沙特|分销商|maps||", reason: "actor was not found", at: new Date().toISOString() } }],
    Date.now() + 10 * 60 * 1000,
  );
  assert.equal([...stuck].some((k) => k.includes("|maps|")), true);
});

test("轮次摘要按导入和背调计数，不把渠道数当成发现数", () => {
  const quiet = tallyRound({
    importedResearched: 0,
    importedUnqualified: 0,
    duplicateEvents: 0,
    competitorReasons: 1,
    drafted: 1,
    queued: 0,
    channelsStarted: ["maps", "search", "linkedin", "facebook"],
    screened: 3,
    qualifiedDrafts: 1,
  });
  assert.equal(quiet.discovered, 0);
  assert.equal(quiet.competitors, 1);
  assert.equal(quiet.researched, 3);
  assert.equal(quiet.qualified, 1);
  const landed = tallyRound({
    importedResearched: 2,
    importedUnqualified: 1,
    duplicateEvents: 4,
    competitorReasons: 1,
    drafted: 1,
    queued: 0,
    channelsStarted: ["maps", "contacts", "content"],
    screened: 0,
    qualifiedDrafts: 0,
  });
  assert.equal(landed.discovered, 7);
  assert.equal(landed.duplicates, 4);
  assert.equal(landed.enriched, 2);
  assert.equal(landed.researched, 3);
  assert.equal(landed.qualified, 2);
});

test("2026-11-27 品牌名裁完不留悬空标点，团队称呼不出现「Dear Petique, team,」", () => {
  assert.equal(brandName("Petique, LLC"), "Petique");
  assert.equal(brandName("Wabash Feed & Garden Store"), "Wabash Feed");
  assert.equal(brandName("Pet Food Depot, Inc."), "Pet Food Depot");
  assert.equal(brandName("Cold Spot Feeds, LLC"), "Cold Spot Feeds");
  assert.equal(brandName("AFCO Distribution Co"), "AFCO Distribution");
  // 原有口径不变
  assert.equal(brandName("Riyadh Palace Hotel | Official Site"), "Riyadh Palace");
  // 全是后缀时回退成清洗后的原名，不能返回空
  assert.equal(brandName("LLC"), "LLC");
  assert.equal(brandName(""), "the");
});

test("问候用短品牌名，签名里的网址只出现一次；超长正文先要求重写，重写后仍超才裁到 120 词（v2）", () => {
  assert.equal(brandName("Riyadh Palace Hotel | Official Site"), "Riyadh Palace");
  const body = formatOutreachBody("Hi there, We supply linen for hotels.", "Riyadh Palace Hotel | Official Site", "He Mu\nhttps://hemu.example", "https://hemu.example");
  assert.match(body, /^Dear Riyadh Palace team,\n\n/);
  assert.equal((body.match(/https:\/\/hemu\.example/g) ?? []).length, 1);
  const words = Array.from({ length: 130 }, (_, i) => `linen${i}`).join(" ");
  const parsed = parseModelEmail(
    JSON.stringify({
      subjects: ["Hotel linen for buyers", "Bedding for hotel teams", "A linen note"],
      body: `${words}.`,
      personalization: "They buy hotel linen.",
    }),
    words,
  );
  assert.equal(parsed.ok, false, "第一次超长：退回去要求重写");
  assert.equal(!parsed.ok && parsed.fixable, true);
  const lenient = parseModelEmail(
    JSON.stringify({ subjects: ["Hotel linen for buyers", "Bedding for hotel teams", "A linen note"], body: `${words}.`, personalization: "They buy hotel linen." }),
    words,
    { lenient: true },
  );
  assert.equal(lenient.ok, true);
  if (lenient.ok) assert.ok(wordCount(lenient.body) <= 120);
});

test("没有模型密钥时背调保持规则稿，丢掉来源的改写会被退回", async () => {
  const report = buildResearchReport({
    companyName: "Al Noor Linen",
    website: "https://alnoor.example/about",
    sources: [{ channel: "content", sourceUrl: "https://alnoor.example/about", evidence: { text: linen } }],
    score: 90,
    qualified: true,
    reasons: [],
  });
  const section = report.sections.find((s) => s.body.includes("https://alnoor.example/about"));
  if (section) {
    const kept = applyNarration(report.sections, { [section.title]: "改写后丢掉了网址" });
    assert.equal(kept.find((s) => s.title === section.title)?.body, section.body);
    const cited = applyNarration(report.sections, { [section.title]: `改写后仍引用 ${section.sources[0]}` });
    assert.match(cited.find((s) => s.title === section.title)?.body ?? "", /alnoor\.example\/about/);
  }
  if (!process.env.AI_API_KEY) {
    const same = await narrateReport(report);
    assert.equal(same.text, report.text);
    const fit = await judgeFit({ companyName: "Al Noor Linen", business: "no competitors found", product: "酒店布草" });
    assert.equal(fit.competitor, null);
    assert.equal(fit.categoryFit, null);
  }
});
