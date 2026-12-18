import { test } from "node:test";
import assert from "node:assert/strict";
import { contactFallbackCalls, phoneInMarket, type NeedContact } from "@/lib/autopilot/prospect";
import { nextLookupStage, runContactFallback, triedLookups } from "@/lib/autopilot/collect";
import { extract } from "@/lib/actors/leads";
import { channelById } from "@/lib/actors/catalog";
import { scoreLead } from "@/lib/lead-score";
import { screenLead } from "@/lib/research-report";
import type { ProspectCall } from "@/lib/autopilot/prospect";

// 2026-11-29：linkedin / facebook / whatsapp 已从 CHANNEL_IDS 删除，渠道组合只剩这四条
const MIX = ["maps", "search", "content", "contacts"] as const;
const empty = () => ({
  aiEmail: new Set<string>(),
  contacts: new Set<string>(),
  social: new Set<string>(),
  whatsapp: new Set<string>(),
  hunterContacts: new Set<string>(),
});
const lead = (id: string, extra: Partial<NeedContact> = {}): NeedContact => ({
  leadId: id,
  companyName: `${id} Hotel Supplies Co.`,
  website: `https://${id}.com.sa`,
  phone: "+1 202 555 0115",
  country: "沙特",
  ...extra,
});

test("1129 补齐只剩 Tavily：联系页 / 社媒 / WhatsApp 三级都不再发起", () => {
  // 三级 Apify 采集下线后，无论渠道怎么配、试过多少次，都不该再产生采集调用
  const plan = contactFallbackCalls([lead("a"), lead("b"), lead("c")], empty(), { mix: [...MIX], country: "沙特" });
  assert.deepEqual(plan, [], "联系页 / 领英 / Facebook / WhatsApp 全部不发起");

  const tried = empty();
  // 瀑布只剩 ai_email（Tavily 联网查公开邮箱）
  assert.equal(nextLookupStage(lead("a"), tried, [...MIX], () => false, true), "ai_email");
  tried.aiEmail.add("a");
  assert.equal(nextLookupStage(lead("a"), tried, [...MIX], () => false, true), null, "Tavily 试过就判耗尽，落 no_email");

  // 号码市场判定（WhatsApp 核验下线，但这个纯函数仍被其它地方用到）
  assert.equal(phoneInMarket("+86 138 0000 0000", "SA"), false);
  assert.equal(phoneInMarket("+966 50 000 0001", "SA"), true);
});

test("已尝试从活动流还原，失败的不算已尝试；补联系方式不再启动任何采集", async () => {
  const tried = triedLookups([
    { type: "contact_lookup_started", payload: { stage: "contacts", leadIds: ["a"] } },
    { type: "contact_lookup_failed", payload: { stage: "contacts", leadIds: ["b"] } },
  ]);
  assert.equal(tried.contacts.has("a"), true);
  assert.equal(tried.contacts.has("b"), false);
  // 1129：Hunter 段的独立桶已删，只剩四个阶段桶
  assert.deepEqual(Object.keys(tried).sort(), ["aiEmail", "contacts", "social", "whatsapp"]);
  const seen: ProspectCall[] = [];
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const launched = new Set<string>();
  const opts = {
    userId: "u",
    campaignId: "c",
    country: "沙特",
    leads: [lead("b")],
    channels: [...MIX],
    buyerType: "进口商/分销商",
    keywords: ["hotel linen"],
    tried,
    launched,
    launch: async (_u: string, call: ProspectCall) => {
      seen.push(call);
      return { ok: true, runId: "r1" };
    },
    emit: async (type: string, payload: Record<string, unknown>) => {
      events.push({ type, payload });
    },
  };
  await runContactFallback(opts);
  await runContactFallback(opts);
  // 三级 Apify 采集下线：跑两轮也不该发起任何一次调用，更不能产生 contact_lookup_started
  assert.equal(seen.length, 0, "不再启动联系页 / 社媒 / WhatsApp 采集");
  assert.equal(events.filter((e) => e.type === "contact_lookup_started").length, 0);
});

test("官网正文里同域邮箱直接入库，别家域名的邮箱不收", () => {
  const content = channelById("content")!;
  const [c] = extract(content, {
    url: "https://www.client087.test/contact",
    text: "Contact us: sales@client087.test or partner@client058.test",
  });
  assert.deepEqual(c!.emails, ["sales@client087.test"]);
});

test("逐级查找时缺邮箱不判不合格：合格看匹配度，联系方式后补", () => {
  const base = {
    companyName: "Rolaco Hospitality Supplies",
    business: "hotel linen bed linen towels distributor for hotels, OS&E pre-opening packages",
    product: "hotel linen, towels, bathrobes",
    buyerTypes: ["distributor"],
    evidenceExcerpts: 3,
    threshold: 80,
  };
  assert.equal(scoreLead({ ...base, email: "" }).blocked, "缺邮箱");
  const pending = scoreLead({ ...base, email: "", allowNoEmail: true, phone: "+1 202 555 0115" });
  assert.equal(pending.blocked, "");
  assert.ok(pending.score >= 80, `score ${pending.score}`);
  const screened = screenLead({ ...base, email: "", allowNoEmail: true, phone: "+1 202 555 0115", website: "https://client087.test", pageText: base.business, fit: { competitor: false, categoryFit: true } as never });
  assert.equal(screened.qualified, true);
  assert.equal(screened.reasons.includes("缺邮箱"), false);
});

test("采集器对账按渠道汇总，未回报花费不拿预算冒充", async () => {
  const { summarizeCollectorUsage } = await import("@/lib/autopilot/dashboard");
  const sum = summarizeCollectorUsage([
    { channel: "maps", actorId: "compass/crawler-google-places", status: "SUCCEEDED", actualUsd: 0.04, budgetUsd: 0.5, itemCount: 10 },
    { channel: "content", actorId: "apify/website-content-crawler", status: "SUCCEEDED", actualUsd: 0.12, budgetUsd: 0.5, itemCount: 28 },
    { channel: "content", actorId: "apify/website-content-crawler", status: "RUNNING", actualUsd: null, budgetUsd: 0.5, itemCount: 0 },
  ]);
  assert.equal(sum.runs, 3);
  assert.equal(sum.totalUsd, 0.16);
  assert.equal(sum.unknown, 1);
  assert.equal(sum.channels[0]!.channel, "content");
  assert.equal(sum.channels[0]!.runs, 2);
});

test("搜索结果里的榜单/名录/PDF 不当公司，SEO 标题取品牌段", async () => {
  const { listingResult, brandFromTitle } = await import("@/lib/actors/leads");
  assert.equal(listingResult("Hotel Linen Suppliers Saudi Arabia — Top 20 Ranked 2026", "", "https://x.com/a"), true);
  assert.equal(listingResult("Hotel Linen Suppliers in Saudi Arabia | PDF", "", "https://x.com/a"), true);
  assert.equal(listingResult("Directory Best hotel supplies companies in Saudi", "", "https://x.com/"), true);
  assert.equal(listingResult("Rolaco Hospitality Supplies", "Hotel OS&E and linen", "https://client087.test/hospitality"), false);
  assert.equal(brandFromTitle("Hotel Linen | Hotel Supplies Saudi Arabia | Al Ikhlas", "alikhlas.com.sa"), "Al Ikhlas");
  assert.equal(brandFromTitle("Rolaco Hospitality Supplies", "client087.test"), "Rolaco Hospitality Supplies");
});

test("发现按轮换城市和关键词，翻完为止；启动键带轮次", async () => {
  const { discoveryParams, prospectCalls } = await import("@/lib/autopilot/prospect");
  const { discoveryRoundOf, launchKey } = await import("@/lib/autopilot/collect");
  const unit = { country: "沙特", buyerType: "distributor" };
  const kws = ["hotel linen supplier", "hotel supplies distributor", "hotel textiles"];
  assert.equal(discoveryParams(unit, kws, 5, 0)?.location, "Saudi Arabia");
  assert.equal(discoveryParams(unit, kws, 5, 1)?.location, "Riyadh, Saudi Arabia");
  assert.equal(discoveryParams(unit, kws, 5, 2)?.location, "Jeddah, Saudi Arabia");
  assert.ok((discoveryParams(unit, kws, 5, 1)?.keywords ?? []).length <= 2);
  assert.equal(discoveryParams(unit, kws, 5, 999), null);
  const r0 = prospectCalls(unit, kws, 5, ["maps"], 0)[0]!;
  const r3 = prospectCalls(unit, kws, 5, ["maps"], 3)[0]!;
  assert.notEqual(launchKey(unit, r0), launchKey(unit, r3));
  assert.equal(
    discoveryRoundOf(
      [
        { type: "prospect_started", payload: { unitId: "u1", channel: "maps", round: 0 } },
        { type: "prospect_started", payload: { unitId: "u1", channel: "maps", round: 2 } },
        { type: "prospect_started", payload: { unitId: "u2", channel: "maps", round: 5 } },
        { type: "prospect_started", payload: { unitId: "u1", channel: "content", round: 9 } },
      ],
      "u1",
    ),
    2,
  );
});

test("问候单独成行；签名里有官网就不再重复贴网址", async () => {
  const { formatOutreachBody } = await import("@/lib/write-email");
  const out = formatOutreachBody(
    "Dear Najd team, Supplying hotels is your business.\n\nWe can help.\n\nIf this isn't relevant, just reply \"unsubscribe\" and I won't follow up.",
    "Najd",
    "HEMU Hotel Textiles\nwww.client039.test",
    "https://www.client039.test",
  );
  assert.match(out, /^Dear Najd team,\n\nSupplying/);
  assert.equal((out.match(/client039\.test/g) ?? []).length, 1);
});

test("国家子域名不当品牌名", async () => {
  const { brandFromTitle } = await import("@/lib/actors/leads");
  assert.equal(brandFromTitle("Hotel Supplies Saudi | Linen & Amenities", "sa.samplelinen.com"), "Samplelinen");
});
