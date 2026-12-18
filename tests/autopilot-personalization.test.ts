import {seedVerifiedContact} from "./verified-contact-fixture";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { buildChecks } from "../lib/autopilot/checks";
import { applyCampaignAction } from "../lib/autopilot/actions";
import { decideCampaign } from "../lib/autopilot/budget";
import { prospectCalls, whatsappVerifyCall } from "../lib/autopilot/prospect";
import { mailboxUsedToday, resumeDailyCaps, runCampaigns } from "../lib/autopilot/tick";
import { startOfZonedDay } from "../lib/autopilot/send-time";
import { STYLE_VERSION, assembleWriteMessages, degradedWrite, hasPlaceholder, parseModelEmail, sameTemplate, shouldAutoQueue, tooSimilar, wordCount, writePersonalized } from "../lib/write-email";
import { applyWhatsappChecks } from "../lib/actors/leads";
import { advantageClause, mockEmailFromMessages } from "../scripts/mock-email.mjs";
import type { ChatMessage } from "../lib/ai";

before(setupDb);
after(teardownDb);

async function complete(messages: ChatMessage[]) {
  const email = mockEmailFromMessages(messages);
  assert.ok(email, "mock 应识别写信请求");
  const parsed = parseModelEmail(JSON.stringify(email), JSON.stringify(messages));
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.reason);
  return JSON.stringify(email);
}

const mailbox = { id: "box", email: "sales@dohi.test", configured: true, dailyLimit: 50 };

test("三封信的开场和卖点不同，占位符不会自动发", () => {
  const samples = [
    { name: "Riyadh Palace Hotel", business: "luxury hotel rooms in Riyadh" },
    { name: "Dubai Marina Trading", business: "marina equipment importing" },
    { name: "Berlin Home Linens", business: "wholesale home textiles" },
  ].map((s) =>
    mockEmailFromMessages([
      {
        role: "user",
        content: JSON.stringify({
          company: { product: "hotel linen", advantage: "short hotel runs" },
          lead: { companyName: s.name },
          research: { business: s.business },
        }),
      },
    ]),
  );
  assert.equal(new Set(samples.map((s) => s!.body)).size, 3);
  assert.equal(new Set(samples.map((s) => s!.body.split(".")[0])).size, 3);
  for (const s of samples) {
    assert.equal(wordCount(s!.body) <= 120, true);
    assert.equal(hasPlaceholder(s!.body), false);
    assert.match(s!.body, /we can handle short hotel runs/);
    assert.doesNotMatch(s!.body, /because short hotel runs/);
    assert.doesNotMatch(s!.body, /I noticed your focus on/);
  }
  assert.equal(advantageClause("short hotel runs"), "we can handle short hotel runs");
  assert.equal(tooSimilar(samples[0]!.body, [samples[1]!.body, samples[2]!.body]), false);
  const gap = mockEmailFromMessages([
    { role: "user", content: JSON.stringify({ company: {}, lead: { companyName: "X" }, research: {} }) },
  ])!;
  assert.equal(hasPlaceholder(gap.body), true);
  assert.equal(shouldAutoQueue(gap.body, false), false);

  const down = degradedWrite(
    {
      company: { name: "禾木", product: "hotel linen", advantage: "short hotel runs", description: "", website: "", signature: "" },
      lead: { companyName: "No Facts", country: "沙特", website: "", email: "a@b.co" },
      research: { business: "", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: ["客户主营业务"], status: "partial" },
    },
    "未配置 AI_API_KEY",
  );
  assert.equal(down.degraded, true);
  assert.match(down.subject, /AI 未生成/);
  assert.match(down.body, /^AI 未生成/);
  assert.doesNotMatch(down.body, /Would that be useful|I noticed your focus on|because short/);
  assert.equal(shouldAutoQueue(down.body, down.degraded), false);

  const prompt = assembleWriteMessages({
    company: { name: "禾木", product: "linen", advantage: "short runs", description: "", website: "", signature: "" },
    lead: { companyName: "Hotel", country: "沙特", website: "", email: "a@b.co" },
    research: { business: "rooms", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "partial" },
  });
  assert.match(prompt[0]!.content, /I noticed your focus on/);
  assert.match(prompt[0]!.content, /禁止固定开场/);
  assert.match(prompt[0]!.content, /Would you be open to/);
  assert.match(prompt[0]!.content, /page says/);

  const same = "The hotel replaces 280 room towels every 18 months. Our mill can dye small lots. May I send one spec?";
  assert.equal(tooSimilar(same, [same]), true);
  assert.equal(tooSimilar(same, ["A wholesaler in Berlin buys duvet covers by the container. We pack mixed colors. Can I send the packing list?"]), false);

  const pageA = "Your rooms page says towels are replaced every 18 months. The mill dyes navy hems in lots under 500. Should I send the king-room spec?";
  const pageB = "Your wholesale page says cartons hold 200 mixed sets. Shops in the north ask for duvet covers. May I send one line sheet?";
  assert.equal(sameTemplate(pageA.split(".")[0]!, pageB.split(".")[0]!), true);
  assert.equal(tooSimilar(pageA, [pageB]), true);

  const closeA = "Nora retendered the king-room program for 2027 at 600gsm. Lots under 500 can be dyed navy. Would you be open to a one-page spec?";
  const closeB = "Klaus lists paperwork on the vendor form for 40 shops. Mixed cartons hold 200 sets. Would you be open to a dyeing note?";
  assert.equal(sameTemplate("Would you be open to a one-page spec?", "Would you be open to a dyeing note?"), true);
  assert.equal(tooSimilar(closeA, [closeB]), true);
  assert.equal(sameTemplate("Should I send that spec?", "May I send one cut sheet for a single line?"), false);
  assert.equal(sameTemplate("Is a marked spec useful?", "Should I send that spec?"), false);
});

const sampleInput = {
  company: { name: "禾木", product: "hotel linen", advantage: "lots under 500", description: "", website: "", signature: "He Mu" },
  lead: { companyName: "Riyadh Palace Hotel", country: "沙特", website: "", email: "a@b.co" },
  research: { business: "280 rooms", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "partial" as const },
};

test("模型只给了 1 个标题时补齐 3 个", async () => {
  let calls = 0;
  const out = await writePersonalized(sampleInput, {
    complete: async (messages) => {
      calls++;
      const last = messages[messages.length - 1]?.content ?? "";
      if (last.includes("existingSubjects")) {
        return JSON.stringify({ subjects: ["Navy hem for king rooms", "Retender the 600gsm spec"] });
      }
      return JSON.stringify({
        subjects: ["Nora retender 2027 linen"],
        body: "Nora Al-Faisal is retendering the king-room linen program for 2027. Lots under 500 pieces can be dyed with a navy hem. Should I send the 600gsm spec?",
        personalization: "引用了 Nora 与 2027 年 king-room 招标。",
      });
    },
  });
  assert.equal(calls, 2);
  assert.equal(out.degraded, false);
  if (!out.degraded) {
    assert.deepEqual([...out.subjects], ["Nora retender 2027 linen", "Navy hem for king rooms", "Retender the 600gsm spec"]);
    // 0112 起三个标题按客户轮换：实际发出去的是第 subjectVariant 个，不再固定第一个
    assert.equal(out.subject, out.subjects[out.subjectVariant]);
  }
});

test("补标题失败时整封降级，不带着 1 个标题发出", async () => {
  const out = await writePersonalized(sampleInput, {
    complete: async (messages) => {
      const last = messages[messages.length - 1]?.content ?? "";
      if (last.includes("existingSubjects")) return JSON.stringify({ subjects: ["free towels now"] });
      return JSON.stringify({
        subjects: ["Nora retender 2027 linen"],
        body: "Nora Al-Faisal is retendering the king-room linen program for 2027. Lots under 500 pieces can be dyed with a navy hem. Should I send the 600gsm spec?",
        personalization: "引用了 Nora 与 2027 年 king-room 招标。",
      });
    },
  });
  assert.equal(out.degraded, true);
  if (out.degraded) assert.match(out.reason, /不足 3 个标题/);
});

test("开头句式或结尾问句重复时重写一次，并带上禁用句", async () => {
  const prior = "Your rooms page says towels last 18 months. We dye navy hems. Would you be open to a spec?";
  const seen: string[] = [];
  const out = await writePersonalized(sampleInput, {
    priorBodies: [prior],
    complete: async (messages) => {
      seen.push(messages.map((m) => m.content).join("\n"));
      if (seen.length === 1) {
        return JSON.stringify({
          subjects: ["Rooms page towel note", "Navy hem retender", "King room linen spec"],
          body: "Your wholesale page says cartons hold 200 sets. Shops ask for duvets. Would you be open to a note?",
          personalization: "这是第一稿，句式重复。",
        });
      }
      return JSON.stringify({
        subjects: ["40 shops carton spec", "Duvet cover for Berlin", "Mixed color mill note"],
        body: "Klaus Berger asks mills for mixed-color cartons of 200 sets. We dye lots under 500 pieces. May I send the carton sheet?",
        personalization: "改成了 Klaus 的箱规和另一种问法。",
      });
    },
  });
  assert.equal(seen.length, 2);
  assert.match(seen[1]!, /Your rooms page says towels last 18 months/);
  assert.match(seen[1]!, /Would you be open to a spec/);
  assert.match(seen[1]!, /不要再用 Would you be open to/);
  assert.equal(out.degraded, false);
  if (!out.degraded) assert.equal(out.similar, false);
});

test("无 Apify 时已有线索可以启动，未选邮箱会阻塞", () => {
  const base = {
    countries: ["沙特"],
    buyerTypes: ["连锁酒店"],
    mode: "fixed" as const,
    balance: 1000,
    reserveCredits: 0,
    capCredits: 20,
    goalQualifiedLeads: 0,
    creditsSpent: 0,
    pace: "balanced" as const,
    autonomy: "send" as const,
    smtpId: "box",
    mailboxes: [mailbox],
    companies: [{ id: "co", name: "宁波禾木", product: "hotel linen" }],
    leadCount: 2,
    apifyConfigured: false,
    dailyCapCredits: 0,
    dailyCapPerMailbox: 20,
  };
  const ready = buildChecks(base);
  assert.equal(ready.ready, true);
  assert.ok(ready.warnings.some((w) => w.includes("APIFY_TOKEN")));
  assert.equal(ready.blocks.length, 0);

  const blocked = buildChecks({ ...base, smtpId: "", mailboxes: [mailbox, { ...mailbox, id: "box2" }] });
  assert.equal(blocked.ready, false);
  assert.ok(blocked.blocks.some((b) => b.includes("未选择发信邮箱")));

  const noLeads = buildChecks({ ...base, leadCount: 0 });
  assert.equal(noLeads.ready, false);
});

test("拓客渠道使用付费 actor，并带费用上限；发现只跑地图和搜索，领英/Facebook 已不是发现渠道", () => {
  const calls = prospectCalls({ country: "沙特", buyerType: "连锁酒店" }, ["hotel linen"], 5);
  assert.deepEqual(calls.map((c) => c.actorId), [
    "compass/crawler-google-places",
    "apify/google-search-scraper",
  ]);
  /**
   * 2026-11-29 12 步对齐：linkedin / facebook 已从 `CHANNEL_IDS` 删除（旧的「补联系方式二级」下线），
   * 所以老任务里只勾了这两个渠道的组合会被 `parseChannelMix` 静默丢掉 —— 组合空 → 落回默认组合，
   * 用地图 + 网页搜索继续发现。无论是哪种情况，都**不能**再把领英/Facebook 当发现渠道启动。
   */
  const onlyRetired = prospectCalls({ country: "沙特", buyerType: "连锁酒店" }, ["hotel linen"], 5, ["linkedin", "facebook"]);
  assert.deepEqual(onlyRetired.map((c) => c.channel), ["maps", "search"], "已下线的渠道不能回流成发现渠道");
  for (const c of calls) {
    assert.ok(c.budgetUsd >= 0.5);
    assert.ok(c.budgetUsd <= 2);
    assert.ok(c.estimatedUsd > 0);
  }
  const mapInput = calls.find((c) => c.actorId === "compass/crawler-google-places")!.input as { countryCode?: string; locationQuery?: string };
  assert.equal(mapInput.countryCode, "sa");
  assert.equal(mapInput.locationQuery, "Saudi Arabia");
  // TikTok 渠道已整体下线：买家类型/关键词里提到 tiktok 也不再产生任何调用
  const social = prospectCalls({ country: "沙特", buyerType: "电商卖家" }, ["tiktok shop"], 5);
  assert.ok(social.every((c) => !c.actorId.includes("tiktok")));
  // WhatsApp 号码核验：第 12 步之外的能力，函数还在（历史 run 与人工核验用），但不进任何自动链路
  const wa = whatsappVerifyCall(["+966500000001"]);
  assert.equal(wa?.actorId, "devscrapper/whatsapp-number-validator");
  assert.deepEqual(wa?.input.phoneNumbers, ["966500000001"]);
});

test("日额度按用户时区零点切天，默认上海", () => {
  const eveningUtc = new Date("2026-10-18T16:30:00.000Z");
  assert.equal(startOfZonedDay(eveningUtc, "Asia/Shanghai").toISOString(), "2026-10-18T16:00:00.000Z");
  assert.equal(startOfZonedDay(eveningUtc, "UTC").toISOString(), "2026-10-18T00:00:00.000Z");
  assert.equal(startOfZonedDay(eveningUtc, "Not/AZone").toISOString(), startOfZonedDay(eveningUtc, "Asia/Shanghai").toISOString());
});

test("日额度会暂停，次日额度恢复后继续", () => {
  const over = decideCampaign({
    mode: "fixed",
    autonomy: "send",
    pace: "balanced",
    balance: 100,
    reserveCredits: 0,
    capCredits: 50,
    goalQualifiedLeads: 0,
    creditsSpent: 1,
    qualifiedCount: 0,
    dailyCapCredits: 0,
    creditsSpentToday: 0,
    dailyCapPerMailbox: 1,
    mailboxSentToday: 1,
    mailboxDailyLimit: 50,
    failureStreak: 0,
    hasCompany: true,
  });
  assert.deepEqual(over, { type: "pause", reason: "daily_mailbox_cap" });
});

test("背调后的三封信不同，占位信留草稿，blocked 不再写，跳过单元生效", async (ctx) => {
  const user = await createUser(1000);
  const t = tenant(user.id);
  await t.companies.insert({
    id: "co1",
    name: "示例家纺有限公司",
    product: "hotel linen",
    advantage: "short hotel runs",
    description: "",
    website: "https://hemu.test",
    signature: "He Mu",
    createdAt: new Date(),
  });
  await t.smtpAccounts.insert({
    id: "box",
    name: "",
    email: "sales@dohi.test",
    host: "127.0.0.1",
    port: 587,
    user: "sales@dohi.test",
    secretEnv: "MAIL_AUTH",
    companyIds: JSON.stringify(["co1"]),
    dailyLimit: 50,
  });
  const leads = [
    ["l1", "Riyadh Palace Hotel", "casey@riyadh-palace.test", "沙特", "luxury hotel linen rooms in Riyadh for a documented palace purchasing program"],
    ["l2", "Dubai Marina Trading", "casey@dubai-marina.test", "阿联酋", "marina equipment importing for documented palace buyers across the gulf coast region hotel linen 连锁酒店"],
    ["l3", "Berlin Home Linens", "casey@berlin-linen.test", "德国", "wholesale home textiles for documented palace shops across the northern region today hotel linen 连锁酒店"],
    ["l4", "No Facts Co", "buyer@nofacts.test", "沙特", ""],
  ] as const;
  for (const [id, companyName, email, country, notes] of leads) {
    await t.customers.insert({
      id, companyName, email, country, notes, website: "", phone: "", stage: "新线索", source: "manual", updatedAt: new Date(),
    });
  }
  for(const [id,name,email] of leads.slice(0,3)){await seedVerifiedContact(ctx,user,email,id);await t.customers.update(id,{companyName:name});}
  await t.campaigns.insert({
    id: "camp",
    status: "running",
    countries: JSON.stringify(["沙特", "阿联酋", "德国"]),
    buyerTypes: JSON.stringify(["连锁酒店"]),
    keywords: "hotel linen",
    excluded: "",
    budgetMode: "fixed_credits",
    budgetValue: 200,
    pace: "balanced",
    automation: "full",
    smtpId: "box",
    dailyCap: 20,
    createdAt: new Date(),
    autonomy: "send",
    capCredits: 200,
    companyId: "co1",
  });

  for (let i = 0; i < 4; i++) await runCampaigns(new Date("2026-10-19T12:00:00Z"), complete);
  const queued = await t.emails.list({ where: eq(schema.emails.status, "queued") });
  assert.equal(queued.length, 3, JSON.stringify(await t.campaignEvents.list({limit:40})));
  // 托管写出的信要记品牌和任务：退回原因按品牌汇总给后续写信，靠的就是这两个字段
  assert.ok(queued.every((m) => m.companyId === "co1" && m.campaignId === "camp"), JSON.stringify(queued.map((m) => [m.companyId, m.campaignId])));
  // 写作标准 v2：托管写的每封信记 style_version，复盘时按版本比回复率
  assert.ok(queued.every((m) => m.styleVersion === STYLE_VERSION), JSON.stringify(queued.map((m) => m.styleVersion)));
  const bodies = queued.map((m) => m.text);
  assert.equal(new Set(bodies).size, 3);
  assert.ok(bodies.some((b) => b.includes("Riyadh")));
  assert.ok(bodies.some((b) => b.includes("marina equipment")));
  assert.ok(bodies.some((b) => b.includes("home textiles")));
  assert.ok(queued.every((m) => !m.text.includes("[客户主营业务]")));
  for (const mail of queued) {
    const titles = JSON.parse(mail.subjects) as string[];
    assert.equal(titles.length, 3);
    // 0112：发出去的是三个标题里按客户稳定轮换的那一个，落库的 subject_variant 必须和它一致
    assert.equal(titles[mail.subjectVariant], mail.subject);
    assert.ok(mail.subjectVariant >= 0 && mail.subjectVariant <= 2);
    assert.ok(titles.every((title) => wordCount(title) <= 8));
  }
  const gap = await t.emails.list({ where: eq(schema.emails.to, "buyer@nofacts.test") });
  assert.equal(gap.length, 0);
  const gapJob = await t.campaignJobs.find(eq(schema.campaignJobs.customerId, "l4"));
  assert.equal(gapJob?.qualified, false);
  assert.match(gapJob?.reason ?? "", /^低分/);
  assert.equal((await t.customers.get("l4"))?.qualified, false);

  await t.emails.insert({
    id: "blocked1",
    smtpId: "box",
    to: "buyer@blocked.test",
    subject: "x",
    text: "x",
    status: "blocked",
    error: "该邮箱今日发送上限已达到",
    createdAt: new Date(),
  });
  await t.customers.insert({
    id: "lb",
    companyName: "Blocked Buyer",
    email: "buyer@blocked.test",
    country: "沙特",
    notes: "hotel buyer already blocked",
    website: "",
    phone: "",
    stage: "新线索",
    source: "manual",
    updatedAt: new Date(),
  });
  await runCampaigns(new Date("2026-10-19T12:00:00Z"), complete);
  const again = await t.emails.list({ where: eq(schema.emails.to, "buyer@blocked.test") });
  assert.equal(again.length, 1);

  const skipped = await applyCampaignAction(t, user.id, "camp", "skip", { country: "德国", buyerType: "连锁酒店" });
  assert.equal(skipped.status, 200);
  const units = await t.campaignUnits.list({ where: eq(schema.campaignUnits.campaignId, "camp") });
  const germany = units.find((u) => u.country === "德国");
  assert.equal(germany?.status, "skipped");

  await t.campaigns.update("camp", { status: "paused", pauseReason: "daily_mailbox_cap" });
  await resumeDailyCaps(new Date("2026-10-20T08:00:00Z"));
  const resumed = await t.campaigns.get("camp");
  assert.equal(resumed?.status, "running");
  assert.equal(resumed?.pauseReason, "");

  await t.atomic(async (s) => {
    await s.customers.insert({
      id: "wa1",
      companyName: "Phone Buyer",
      email: "buyer@phone.test",
      phone: "",
      country: "沙特",
      stage: "新线索",
      source: "manual",
      notes: "",
      website: "",
      updatedAt: new Date(),
    });
    const n = await applyWhatsappChecks(s, { id: "run1", actorId: "devscrapper/whatsapp-number-validator" }, [
      { phone: "+12025550110", email: "buyer@phone.test", isWhatsapp: true },
    ]);
    assert.equal(n, 1);
  });
  const phoneLead = await t.customers.get("wa1");
  assert.equal(phoneLead?.phone, "+12025550110");
});

test("每邮箱日发送按上海零点计数", async () => {
  const user = await createUser(10);
  const t = tenant(user.id);
  await t.smtpAccounts.insert({
    id: "box-tz",
    name: "",
    email: "sales@dohi.test",
    host: "127.0.0.1",
    port: 587,
    user: "sales@dohi.test",
    secretEnv: "MAIL_AUTH",
    companyIds: JSON.stringify(["co-wait"]),
    dailyLimit: 50,
  });
  await t.emails.insert({
    id: "before-midnight",
    smtpId: "box-tz",
    to: "before@dohi.test",
    subject: "a",
    text: "a",
    status: "queued",
    createdAt: new Date("2026-10-18T15:00:00.000Z"),
  });
  await t.emails.insert({
    id: "after-midnight",
    smtpId: "box-tz",
    to: "after@dohi.test",
    subject: "b",
    text: "b",
    status: "queued",
    createdAt: new Date("2026-10-18T16:30:00.000Z"),
  });
  const now = new Date("2026-10-18T16:30:00.000Z");
  assert.equal(await mailboxUsedToday(user.id, "box-tz", now, "Asia/Shanghai"), 1);
  assert.equal(await mailboxUsedToday(user.id, "box-tz", now, "UTC"), 2);
});

test("waiting 和未拓客只在状态变化时记一次", async () => {
  delete process.env.APIFY_TOKEN;
  const user = await createUser(100);
  const t = tenant(user.id);
  await t.companies.insert({
    id: "co-wait",
    name: "示例家纺有限公司",
    product: "hotel linen",
    advantage: "short hotel runs",
    description: "",
    website: "",
    signature: "",
    createdAt: new Date(),
  });
  await t.campaigns.insert({
    id: "camp-wait",
    status: "running",
    countries: JSON.stringify(["德国"]),
    buyerTypes: JSON.stringify(["连锁酒店"]),
    keywords: "hotel linen",
    excluded: "",
    budgetMode: "fixed_credits",
    budgetValue: 20,
    pace: "balanced",
    automation: "draft_only",
    smtpId: "",
    dailyCap: 20,
    createdAt: new Date(),
    autonomy: "draft",
    capCredits: 20,
    companyId: "co-wait",
  });
  const now = new Date("2026-10-19T12:00:00Z");
  await runCampaigns(now);
  await runCampaigns(new Date(now.getTime() + 10_000));
  const events = await t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, "camp-wait") });
  assert.equal(events.filter((e) => e.type === "waiting").length, 1);
  assert.equal(events.filter((e) => e.type === "prospect_skipped").length, 1);
});

test("2026-11-27 行业限定词必须进提示词：标题不能只写裸产品名", () => {
  const base = {
    lead: { companyName: "Off the Leash", country: "美国", website: "https://client095.test", email: "a@b.co" },
    research: { business: "pet food and gear", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "partial" as const },
  };
  const withIndustry = assembleWriteMessages({
    ...base,
    company: {
      name: "DEMOFEED", product: "Slow feeder bowls & plates", advantage: "", description: "",
      website: "https://demo-pet.example", signature: "Jordan", industry: "Pet feeding and enrichment products",
    },
  });
  const text = withIndustry.map((m) => m.content).join("\n");
  assert.match(text, /Pet feeding and enrichment products/, "industry 值要真的出现在提示词里");
  assert.match(text, /pet water fountains/, "要有「产品名词带行业限定」的规则，并给出正例");

  const without = assembleWriteMessages({
    ...base,
    company: { name: "DEMOFEED", product: "Slow feeder bowls & plates", advantage: "", description: "", website: "", signature: "Jordan" },
  });
  assert.doesNotMatch(without.map((m) => m.content).join("\n"), /"industry":/, "档案没填 industry 时不要塞空字段");
});

test("r45 首封无 SKU 的起订量被拒后，纠正指令明确移除无型号条件并保留客户事实", async () => {
  const { ProductFactSchema } = await import("../lib/product-catalog");
  const catalog = [ProductFactSchema.parse({
    sku: "MS021", name: "Hotel linen", productLine: "hotel linen", aliases: ["hotel linen", "linen"],
    material: "cotton", wholesaleMoq: 48, customMoq: null, leadTimeDays: 30, price: null, certifications: [],
    sourceDocument: "handbook.pdf", sourcePage: 1, sourceQuote: "MS021 wholesale 48 pcs", status: "verified",
    productUrl: "", linkStatus: "unresolved",
  })];
  const prompts: string[] = [];
  let call = 0;
  const completeRw = async (messages: ChatMessage[]) => {
    call++;
    const last = messages[messages.length - 1]!.content;
    prompts.push(last);
    if (call === 1) {
      return JSON.stringify({ subjects: ["Hotel linen for Riyadh", "Linen supply for 280 rooms", "Spec sheet for review"], body: "Our hotel linen for Riyadh Palace Hotel starts from 30 pcs with dependable quality and repeatable supply. Should I send the specification sheet for review?", personalization: "引用了 280 间客房。" });
    }
    return JSON.stringify({ subjects: ["Hotel linen for Riyadh", "Linen supply for 280 rooms", "Spec sheet for review"], body: "Riyadh Palace Hotel's 280-room program needs dependable linen supply. Our hotel linen supports small trial orders with repeatable quality. Should I send the specification sheet for review?", personalization: "引用了 280 间客房。" });
  };
  const out = await writePersonalized({ ...sampleInput, company: { ...sampleInput.company, productCatalog: catalog }, lead: { ...sampleInput.lead, companyName: "Riyadh Palace Hotel" } } as never, { complete: completeRw as never });
  assert.equal(prompts.length, 2, JSON.stringify({ degraded: out.degraded, reason: out.degraded ? out.reason : "", first: prompts[0]?.slice(-200) }));
  assert.match(prompts[1]!, /SKU/);
  assert.match(prompts[1]!, /small trial|small wholesale/);
  assert.equal(out.degraded, false);
  if (!out.degraded) {
    assert.equal(/30\s*pcs/i.test(out.body), false);
    assert.match(out.body, /Riyadh Palace Hotel/);
    assert.equal((out.body.match(/\?/g) ?? []).length, 1);
  }

  let again = 0;
  const stillBad = async () => {
    again++;
    return JSON.stringify({ subjects: ["Hotel linen for Riyadh", "Linen supply for 280 rooms", "Spec sheet for review"], body: "Our hotel linen for Riyadh Palace Hotel starts from 30 pcs with dependable quality and repeatable supply. Should I send the specification sheet for review?", personalization: "引用了 280 间客房。" });
  };
  const bad = await writePersonalized({ ...sampleInput, company: { ...sampleInput.company, productCatalog: catalog } } as never, { complete: stillBad as never });
  assert.equal(bad.degraded, true, "修正后仍带无型号起订量必须继续拒绝");
});

test("r45b 合法 verified SKU + 对应 MOQ 不被误删", async () => {
  const { ProductFactSchema } = await import("../lib/product-catalog");
  const catalog = [ProductFactSchema.parse({
    sku: "MS021", name: "Hotel linen", productLine: "hotel linen", aliases: ["hotel linen"],
    material: "cotton", wholesaleMoq: 48, customMoq: null, leadTimeDays: 30, price: null, certifications: [],
    sourceDocument: "handbook.pdf", sourcePage: 1, sourceQuote: "MS021 wholesale 48 pcs", status: "verified",
    productUrl: "", linkStatus: "unresolved",
  })];
  let calls = 0;
  const out = await writePersonalized({
    ...sampleInput,
    company: { ...sampleInput.company, productCatalog: catalog },
    lead: { ...sampleInput.lead, companyName: "Riyadh Palace Hotel" },
  } as never, {
    complete: (async () => {
      calls++;
      return JSON.stringify({ subjects: ["MS021 linen for Riyadh", "Cotton linen supply", "Spec sheet for MS021"], body: "MS021 cotton linen starts at 48 pcs for Riyadh Palace Hotel's 280-room programme. Should I send the specification sheet for review?", personalization: "引用了 280 间客房与 MS021。" });
    }) as never,
  });
  assert.equal(calls, 1, "有 SKU 的合法条件不应触发重写");
  assert.equal(out.degraded, false);
  if (!out.degraded) assert.match(out.body, /48 pcs/);
});
