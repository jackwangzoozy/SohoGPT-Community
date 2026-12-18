import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { channelById } from "../lib/actors/catalog";
import { clampCallBudget } from "../lib/actors/budget";
import { extract, importCandidates, matchCustomer, registrableDomain } from "../lib/actors/leads";
import { collectUnit, eventLaunchKey, launchKey, roundSummaryText } from "../lib/autopilot/collect";
import { eventInFeed } from "../lib/autopilot/feed";
import { enrichmentCalls, prospectCalls, type ProspectCall } from "../lib/autopilot/prospect";
import { DEFAULT_MIX, resolveChannelMix } from "../lib/markets";
import { scoreLead } from "../lib/lead-score";
import { reviewOutreachEmail } from "../lib/email-quality";
import { formatOutreachBody } from "../lib/write-email";
import { buildResearchReport, SHALLOW_NOTE } from "../lib/research-report";
import { schema } from "../lib/db";
import { tenant } from "../lib/tenancy";
import { createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

const seller = { name: "Guangdong Hemu Textile Co., Ltd.", products: ["bed linens", "duvet inserts", "pillows"] };
const lead = { company: "Al Noor Hospitality Supply", country: "Saudi Arabia", business: "Saudi hotel customers bedding assortment" };
const subjects = ["Bedding Options for Saudi Hotels", "A Hotel Bedding Range for Al Noor", "Bed Linens and Duvet Inserts"];

test("地图国家码用小写，中文国名变成英文地名", () => {
  const maps = channelById("maps")!;
  const input = maps.actors[0]!.build({ keywords: ["hotel linen"], location: "Saudi Arabia", country: "SA", limit: 5 });
  assert.equal(input.countryCode, "sa");
  assert.equal(maps.actors[1]!.build({ keywords: ["hotel linen"], location: "Saudi Arabia", country: "sa", limit: 5 }).countryCode, "sa");
  const calls = prospectCalls({ country: "沙特", buyerType: "连锁酒店" }, ["hotel linen"], 5);
  const mapsCall = calls.find((c) => c.actorId === "compass/crawler-google-places");
  assert.equal(mapsCall?.input.countryCode, "sa");
  assert.equal(mapsCall?.input.locationQuery, "Saudi Arabia");
  assert.equal(calls.some((c) => c.actorId === "clockworks/tiktok-scraper"), false);
});

test("只有官网的线索从物业首页用 cheerio 发现正文；联系方式采集器默认不跑，只在补联系方式时开", () => {
  const sites = [{ website: "https://samplepalace.com", email: "" }, { website: "https://client037.test", email: "a@client037.test" }];
  assert.deepEqual(enrichmentCalls(sites).map((c) => c.channel), ["content"]);
  const calls = enrichmentCalls(sites, { contacts: true });
  const contacts = calls.find((c) => c.actorId === "vdrmota/contact-info-scraper");
  const content = calls.find((c) => c.actorId === "apify/website-content-crawler");
  assert.ok(contacts);
  assert.ok(content);
  const start = contacts!.input.startUrls as { url: string }[];
  assert.deepEqual(start.map((s) => s.url), ["https://samplepalace.com/"]);
  assert.deepEqual(contacts!.input.proxyConfig, { useApifyProxy: true });
  assert.equal("maximumLeadsEnrichmentRecords" in contacts!.input, false);
  assert.equal(content!.input.maxCrawlDepth, 1);
  assert.equal(content!.input.crawlerType, "cheerio");
  assert.ok((content!.input.maxCrawlPages as number) <= 36);
  assert.equal(content!.input.htmlTransformer, "readableTextIfPossible");
  assert.deepEqual(content!.input.proxyConfiguration, { useApifyProxy: true });
  const pages = (content!.input.startUrls as { url: string }[]).map((s) => s.url);
  assert.deepEqual(pages, ["https://samplepalace.com/", "https://client037.test/"]);
  assert.ok((content!.input.includeUrlGlobs as string[]).some((g) => g.includes("about")));
  assert.ok(calls.every((c) => c.budgetUsd >= 0.5));
});

test("单次预算低于 0.50 会抬到 0.50 并说明原因", () => {
  const low = clampCallBudget(0.08);
  assert.equal(low.budgetUsd, 0.5);
  assert.match(low.note, /0\.50/);
  assert.match(low.note, /0\.08/);
  assert.equal(clampCallBudget(0.5).note, "");
  assert.equal(clampCallBudget(1).budgetUsd, 1);
});

test("子域并回可注册域名，保留原来的公司名；域名冲突不合并", async () => {
  assert.equal(registrableDomain("land.samplepalace.com"), "samplepalace.com");
  assert.equal(registrableDomain("sa.samplepalace.com"), "samplepalace.com");
  assert.equal(registrableDomain("www.acmelighting.sa"), "acmelighting.sa");
  const u = await createUser();
  const t = tenant(u.id);
  const maps = channelById("maps")!;
  const contacts = channelById("contacts")!;
  const [first] = extract(maps, {
    title: "Riyadh Palace Hotel",
    website: "https://www.samplepalace.com/",
    phone: "+966 50 000 0001",
    countryCode: "SA",
    categoryName: "Hotel",
  });
  await importCandidates(t, { id: "run-maps", actorId: maps.actors[0]!.actorId, channel: maps }, [first!], ["hotel"]);
  const created = (await t.customers.list())[0]!;
  assert.equal(created.companyName, "Riyadh Palace Hotel");
  assert.equal(created.email, "");
  assert.match(created.fitReason, /采集初判/);
  assert.equal(created.qualified, null, "缺邮箱是联系方式待补，不代表公司不合格");
  await t.customers.update(created.id, { fitScore: 85, qualified: true, qualifiedBy: "user", fitReason: "人工保留的正式判断" });

  const [enriched] = extract(contacts, {
    originalStartUrl: "https://land.samplepalace.com/",
    url: "https://land.samplepalace.com/contact",
    emails: ["sales@sa.samplepalace.com"],
  });
  const again = await importCandidates(t, { id: "run-contacts", actorId: contacts.actors[0]!.actorId, channel: contacts }, [enriched!], ["hotel"]);
  assert.equal(again.added, 0);
  assert.equal(again.updated, 1);
  const rows = await t.customers.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.companyName, "Riyadh Palace Hotel");
  assert.equal(rows[0]!.email, "sales@sa.samplepalace.com");
  assert.equal(rows[0]!.fitScore, 85, "采集初判不能覆盖正式评分");
  assert.equal(rows[0]!.qualified, true);
  assert.equal(rows[0]!.fitReason, "人工保留的正式判断");

  const [otherCity] = extract(maps, {
    title: "Riyadh Palace Hotel",
    website: "https://jeddah-palace.example/",
    country: "Germany",
  });
  const base = { ...created, website: "https://www.samplepalace.com/", email: "", country: "Saudi Arabia", companyName: "Riyadh Palace Hotel" };
  assert.equal(matchCustomer([base as typeof schema.customers.$inferSelect], otherCity!), undefined);
});

test("来源暴露和方括号占位不能靠 80 分过线", () => {
  const body = `Your Maps listing is listed as the source for your contact details at https://maps.example/place.

Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows.

Would you like a product list?

Sales Team
Guangdong Hemu Textile Co., Ltd.`;
  const leaked = reviewOutreachEmail({ subjects, body, seller, lead });
  assert.ok(leaked.final_score < 80);
  assert.equal(leaked.confirmable, false);
  assert.ok(leaked.hard_reasons.some((r) => r.includes("来源") || r.includes("网址")));

  const brackets = reviewOutreachEmail({
    subjects,
    body: `For Al Noor Hospitality Supply’s Saudi hotel customers, a bedding range could simplify planning.\n\n[缺少可引用的背调细节]\n\nWould you like a product list?\n\nSales Team\n${seller.name}`,
    seller,
    lead,
  });
  assert.ok(brackets.final_score < 80);
  assert.equal(brackets.confirmable, false);
  assert.ok(brackets.hard_fail);
});

test("没有姓名时用 Dear 公司 team，问候后空一行", () => {
  const body = formatOutreachBody("Hi there, We supply linen.", "Riyadh Palace Hotel", "He Mu", "https://hemu.example");
  assert.match(body, /^Dear Riyadh Palace team,\n\n/);
  // 0114：按业主要求删除退订句，新信不再出现（历史信里的那句仍可被识别和剥离）
  assert.doesNotMatch(body, /reply "stop"/i);
  assert.match(body, /He Mu/);
  assert.equal(scoreLead({ product: "hotel linen", business: "hotel", email: "" }).blocked, "缺邮箱");
});

test("一轮里同一渠道只启动一次，发现阶段只跑地图和正文", async () => {
  const seen: ProspectCall[] = [];
  const launched = new Set<string>();
  const launch = async (_userId: string, call: ProspectCall) => {
    seen.push(call);
    return { ok: true, runId: `run-${call.channel}` };
  };
  const opts = {
    userId: "u",
    campaignId: "c",
    unit: { id: "unit", country: "沙特", buyerType: "连锁酒店" },
    keywords: ["hotel linen"],
    // 老任务里存的 linkedin/facebook/whatsapp 已经不在 CHANNEL_IDS 里，parseChannelMix 会静默丢掉
    channels: ["maps", "linkedin", "facebook", "contacts", "content", "whatsapp"],
    launched,
    sites: [{ website: "https://samplepalace.com", email: "" }],
    phones: ["+966500000001"],
    launch,
    emit: async () => {},
  };
  const first = await collectUnit(opts);
  const second = await collectUnit(opts);
  assert.equal(second.started.length, 0);
  assert.equal(seen.filter((c) => c.channel === "maps").length, 1);
  assert.ok(first.started.includes("maps"));
  assert.ok(first.started.includes("content"));
  // 逐级查找：发现阶段不再对所有线索跑联系方式、领英、Facebook、WhatsApp
  assert.equal(first.started.includes("contacts"), false);
  assert.equal(first.started.includes("facebook"), false);
  assert.equal(first.started.includes("linkedin"), false);
  assert.equal(seen.some((c) => c.channel === "whatsapp"), false);
  assert.equal(launchKey(opts.unit, seen[0]!), [...launched][0]);
  assert.equal(eventLaunchKey({ key: launchKey(opts.unit, seen[0]!) }), launchKey(opts.unit, seen[0]!));
  const remembered = new Set<string>([launchKey(opts.unit, seen.find((c) => c.channel === "maps")!)]);
  const again = await collectUnit({ ...opts, launched: remembered });
  assert.equal(again.started.includes("maps"), false);
  // 显式选择一律照办，不做任何自动追加（旧实现在「恰好等于默认组合」时会偷偷追加 TikTok）
  assert.deepEqual(resolveChannelMix(["maps"]), ["maps"]);
  assert.deepEqual(resolveChannelMix([...DEFAULT_MIX]), [...DEFAULT_MIX]);
  // 空配置用默认组合；TikTok 已下线，默认组合里没有它
  assert.deepEqual(resolveChannelMix(undefined), [...DEFAULT_MIX]);
  // 老活动里存过的 "tiktok" 静默丢掉，不能变成一条要启动却找不到 actor 的采集
  assert.deepEqual(resolveChannelMix(["maps", "tiktok"]), ["maps"]);
});

test("不合格只留三段背调，活动流能按发现/背调/异常筛选", () => {
  const report = buildResearchReport({
    companyName: "Rival Mill",
    country: "沙特",
    buyerType: "制造商",
    website: "https://rival.example",
    sources: [{ channel: "maps", sourceUrl: "https://rival.example/about", evidence: { text: "we manufacture the same hotel linen" } }],
    score: 20,
    qualified: false,
    reasons: ["竞争对手或制造商"],
  });
  const deep = report.sections.find((s) => s.title === "经营状况");
  const basic = report.sections.find((s) => s.title === "企业基本信息");
  assert.equal(deep?.body, SHALLOW_NOTE);
  assert.match(basic?.body ?? "", /Rival Mill/);
  assert.ok(basic?.sources.includes("https://rival.example/about"));
  assert.match(report.text, /来源：/);
  assert.match(report.header, /匹配分 20/);
  assert.match(report.summary, /不合格 · 匹配分 20/);
  assert.match(roundSummaryText({
    country: "沙特",
    buyerType: "连锁酒店",
    discovered: 4,
    duplicates: 1,
    enriched: 2,
    researched: 3,
    qualified: 1,
    drafted: 1,
    queued: 0,
    competitors: 1,
    credits: 1,
    priority: ["Riyadh Palace Hotel"],
  }), /优先跟进：Riyadh Palace Hotel/);
  assert.equal(eventInFeed("prospect_started", "发现"), true);
  assert.equal(eventInFeed("prospect_failed", "发现"), false);
  assert.equal(eventInFeed("prospect_failed", "异常"), true);
  assert.equal(eventInFeed("researched", "背调"), true);
  assert.equal(eventInFeed("lead_drafted", "写信"), true);
  assert.equal(eventInFeed("email_queued", "发送"), true);
  assert.equal(eventInFeed("daily_cap", "发送"), true);
});
