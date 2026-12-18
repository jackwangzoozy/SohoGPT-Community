import {seedVerifiedContact} from "./verified-contact-fixture";
/**
 * PR #3 真机试跑的回归。每条对应用户报告里的一个缺陷。
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { AiUnavailableError, type ChatMessage } from "../lib/ai";
import { schema } from "../lib/db";
import { runFollowUps } from "../lib/followup";
import { classifyByRules, needsReply, reconcileAiIntent } from "../lib/intent";
import { sendEmailNow, smtpDelivery } from "../lib/mail";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { extractResearch } from "../lib/research";
import { runAutoOutreach, runDailyBriefing, runDailyInbox } from "../lib/scheduled-templates";
import { zonedTimeToUtc } from "../lib/autopilot/send-time";
import { asSystem, tenant } from "../lib/tenancy";
import { assembleWriteMessages, hasPlaceholder, PERSONALIZATION_MARK, shouldAutoQueue, writePersonalized } from "../lib/write-email";
import { hasOptOut } from "../lib/email-closing";
import { createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

const RICH = "hotel linen for 200 rooms, documented purchasing need for the palace program";
const subjects = ["Bedding Options for Saudi Hotels", "A Hotel Bedding Range for Al Noor", "Bed Linens and Duvet Inserts"];
const goodBody = `For Al Noor Hospitality Supply’s Saudi hotel customers, a consolidated bedding range could simplify assortment planning.

Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows.

Would you like a product list for your Saudi hotel range?

Sales Team
Guangdong Hemu Textile Co., Ltd.`;

function shanghai(y: number, m: number, d: number, hh: number, mm: number) {
  return zonedTimeToUtc(y, m, d, hh, mm, "Asia/Shanghai");
}

async function company(userId: string, patch: { name?: string; product?: string; signature?: string } = {}) {
  const id = crypto.randomUUID();
  await tenant(userId).companies.insert({
    id,
    name: patch.name ?? "禾木",
    product: patch.product ?? "hotel linen",
    buyerPersonas: JSON.stringify(["酒店采购"]),
    advantage: "",
    description: "",
    website: "",
    signature: patch.signature ?? "",
    createdAt: new Date(),
  });
  return id;
}

async function lead(
  userId: string,
  patch: { email: string; country?: string; companyName?: string; notes?: string; stage?: string; contactName?: string },
) {
  const id = crypto.randomUUID();
  await tenant(userId).customers.insert({
    id,
    companyName: patch.companyName ?? "Buyer",
    email: patch.email,
    country: patch.country ?? "沙特",
    notes: patch.notes ?? RICH,
    stage: patch.stage ?? "新线索",
    contactName: patch.contactName ?? "",
    updatedAt: new Date(),
  });
  return id;
}

describe("PR #3 试跑缺陷", { concurrency: 1 }, () => {
  test("1 发送时去掉内部个性化说明，库存正文仍保留", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    const smtpId = crypto.randomUUID();
    await t.smtpAccounts.insert({
      id: smtpId,
      name: "",
      email: "sales@wei.test",
      host: "127.0.0.1",
      port: 587,
      user: "sales@wei.test",
      secretEnv: "UNSET_SMTP_SECRET",
      companyIds: "[]",
      dailyLimit: 50,
    });
    const id = crypto.randomUUID();
    const note = `${PERSONALIZATION_MARK}这是内部备注，不要发给客户。`;
    await t.emails.insert({
      id,
      smtpId,
      to: "buyer@wei.test",
      subject: "towels",
      text: `Hi there,\n\nA short note about towels.${note}`,
      personalization: "这是内部备注，不要发给客户。",
      status: "queued",
      createdAt: new Date(),
    });
    const original = smtpDelivery.open;
    let sent = "";
    smtpDelivery.open = async () => ({
      async sendMail(message) {
        sent = message.text;
        return { accepted: [message.to], messageId: "mid-strip" };
      },
      close() {},
    });
    try {
      await sendEmailNow(u.id, id);
    } finally {
      smtpDelivery.open = original;
    }
    assert.equal(sent, "Hi there,\n\nA short note about towels.");
    assert.doesNotMatch(sent, /个性化说明|内部备注/);
    assert.match((await t.emails.get(id))?.text ?? "", /个性化说明/);
    assert.match((await t.emails.get(id))?.personalization ?? "", /内部备注/);
  });

  test("2 全托管无论质量和暂停状态都不产生自动跟进", async () => {
    const pausedUser = await createUser();
    const pt = tenant(pausedUser.id);
    const pausedBrand = await company(pausedUser.id, { name: "Guangdong Hemu Textile Co., Ltd.", product: "bed linens", signature: "Sales Team\nGuangdong Hemu Textile Co., Ltd." });
    await lead(pausedUser.id, {
      email: "buyer@alnoor.test",
      companyName: "Al Noor Hospitality Supply",
      country: "Saudi Arabia",
      stage: "已联系",
      notes: "Saudi hotel customers bedding assortment",
      contactName: "Nora",
    });
    const smtpId = "smtp-follow";
    await pt.smtpAccounts.insert({
      id: smtpId,
      name: "",
      email: "sales@wei.test",
      host: "127.0.0.1",
      port: 587,
      user: "sales@wei.test",
      secretEnv: "UNSET_SMTP_SECRET",
      companyIds: JSON.stringify([pausedBrand]),
      dailyLimit: 50,
    });
    await pt.campaigns.insert({
      id: "camp-paused",
      status: "paused",
      autonomy: "send",
      automation: "full",
      smtpId,
      createdAt: new Date(),
    });
    const sentAt = new Date(Date.now() - 4 * 24 * 60 * 60_000);
    await pt.emails.insert({
      id: "orig-paused", companyId: pausedBrand, smtpId,
      to: "buyer@alnoor.test",
      subject: "linen for al noor",
      text: goodBody,
      status: "sent",
      createdAt: sentAt,
      sendingAt: sentAt,
      followUpN: 0,
      campaignId: "camp-paused",
    });
    const fake = async () =>
      JSON.stringify({
        subjects,
        body: `For Al Noor Hospitality Supply’s Saudi hotel customers, a bedding range could simplify planning.\n\nOur OEKO-TEX certified bedding has helped 200 hotel clients cut purchasing costs by 30%. Prices start at $2 per set.\n\nWould you like a product list?\n\nSales Team\nGuangdong Hemu Textile Co., Ltd.`,
        personalization: "这封编造了认证和价格。",
      });
    await runFollowUps(new Date(), fake);
    const pausedMail = (await pt.emails.list()).find((m) => m.followUpN === 1);
    assert.equal(pausedMail, undefined);

    const live = await createUser();
    const t = tenant(live.id);
    const liveBrand = await company(live.id, { name: "Guangdong Hemu Textile Co., Ltd.", product: "bed linens, duvet inserts, pillows", signature: "Sales Team\nGuangdong Hemu Textile Co., Ltd." });
    await lead(live.id, {
      email: "buyer@live.test",
      companyName: "Al Noor Hospitality Supply",
      country: "Saudi Arabia",
      stage: "已联系",
      notes: "Saudi hotel customers bedding assortment",
      contactName: "Nora",
    });
    await t.smtpAccounts.insert({
      id: "smtp-live",
      name: "",
      email: "sales@live.test",
      host: "127.0.0.1",
      port: 587,
      user: "sales@live.test",
      secretEnv: "UNSET_SMTP_SECRET",
      companyIds: JSON.stringify([liveBrand]),
      dailyLimit: 50,
    });
    await t.campaigns.insert({
      id: "camp-live", companyId: liveBrand,
      status: "running",
      autonomy: "send",
      automation: "full",
      smtpId: "smtp-live",
      createdAt: new Date(),
    });
    await t.emails.insert({
      id: "orig-live", companyId: liveBrand, smtpId: "smtp-live",
      to: "buyer@live.test",
      subject: "linen for al noor",
      text: goodBody,
      status: "sent",
      createdAt: sentAt,
      sendingAt: sentAt,
      followUpN: 0,
      campaignId: "camp-live",
      subjects: JSON.stringify(subjects),
    });
    await runFollowUps(new Date(), fake);
    const blocked = (await t.emails.list()).find((m) => m.followUpN === 1);
    assert.equal(blocked, undefined);
    const good = async () => JSON.stringify({ subjects, body: goodBody, personalization: "引用了沙特酒店客户的床品组合。" });
    await runFollowUps(new Date(), good);
    const queued = (await t.emails.list()).find((m) => m.followUpN === 1);
    assert.equal(queued, undefined);
  });

  test("3 停止或暂停的全托管任务不能给开发信排队", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    await company(u.id);
    const smtpId = "smtp-stopped";
    await t.smtpAccounts.insert({
      id: smtpId,
      name: "",
      email: "sales@stop.test",
      host: "127.0.0.1",
      port: 587,
      user: "sales@stop.test",
      secretEnv: "UNSET_SMTP_SECRET",
      companyIds: "[]",
      dailyLimit: 50,
    });
    await t.campaigns.insert({
      id: "camp-done",
      status: "done",
      autonomy: "send",
      automation: "full",
      smtpId,
      countries: JSON.stringify(["沙特"]),
      createdAt: new Date(),
    });
    await lead(u.id, { email: "fresh@stop.test", notes: RICH });
    const taskId = crypto.randomUUID();
    await t.scheduledTasks.insert({
      id: taskId,
      title: "自动客户开发",
      prompt: "找客户",
      scheduleLabel: "按对方工作时间",
      scheduledTime: "",
      runAt: new Date(),
      status: "active",
      createdAt: new Date(),
      scoreThreshold: 80,
    });
    const task = await t.scheduledTasks.get(taskId);
    const summary = await runAutoOutreach(task!, { country: "沙特" });
    const mail = (await t.emails.list()).find((m) => m.to === "fresh@stop.test");
    assert.notEqual(mail?.status, "queued");
    assert.doesNotMatch(summary.summary, /已按当地时间排队/);
  });

  test("4 背调能抽出联系人，没有姓名时不再要求占位符", async () => {
    const named = extractResearch({
      customer: { companyName: "Palace", email: "a@b.test", notes: "" },
      sources: [{ channel: "apify", sourceUrl: "https://palace.test", evidence: { text: "Contact: Fahad Al Nouri runs purchasing." } }],
      product: "hotel linen",
    });
    assert.equal(named.contacts.some((c) => c.name === "Fahad Al Nouri"), true);
    assert.equal(named.gaps.includes("联系人姓名"), false);

    const anon = extractResearch({
      customer: { companyName: "Palace", email: "a@b.test", contactName: "", notes: "hotel linen buying team" },
      sources: [],
      product: "hotel linen",
    });
    assert.equal(anon.gaps.includes("联系人姓名"), false);

    const out = await writePersonalized(
      {
        company: { name: "禾木", product: "hotel linen", advantage: "short runs", description: "", website: "", signature: "He Mu" },
        lead: { companyName: "Palace", country: "沙特", website: "", email: "a@b.test" },
        research: { business: "280 rooms", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "partial" },
      },
      {
        complete: async () =>
          JSON.stringify({
            subjects: ["Palace towel program", "Navy hem for rooms", "One spec for purchasing"],
            body: "Hi [联系人姓名],\n\nThe palace replaces 280 towels every season. Lots under 500 can be dyed. May I send one spec?\n\nBest regards,\nSomeone Else",
            personalization: "没有联系人姓名，改成通用问候。",
          }),
      },
    );
    assert.equal(out.degraded, false);
    if (!out.degraded) {
      assert.doesNotMatch(out.body, /联系人姓名|\[/);
      assert.match(out.body, /Dear Palace team,/);
      assert.match(out.body, /Dear Palace team,\n\n/);
      // 2026-11-27 已上线：新生成正文不再自动添加退订句。
      // 历史退订句的识别与剥离继续由 email-standard-rules 用例覆盖。
      assert.equal(hasOptOut(out.body), false);
      assert.doesNotMatch(out.body, /Someone Else/);
      assert.match(out.body, /He Mu/);
      assert.equal(hasPlaceholder(out.body), false);
      assert.equal(shouldAutoQueue(out.body, false), true);
    }
  });

  test("5 已写过的前 5 条不会挡住第 6 条，缺少采集密钥时说明且不抛错", async () => {
    const previous = process.env.APIFY_TOKEN;
    delete process.env.APIFY_TOKEN;
    try {
      const u = await createUser();
      const t = tenant(u.id);
      await company(u.id);
      for (let i = 0; i < 5; i++) {
        const email = `old${i}@stall.test`;
        await lead(u.id, { email, companyName: `Old ${i}` });
        await t.emails.insert({
          id: `old-mail-${i}`,
          to: email,
          subject: "already",
          text: "already",
          status: "draft",
          createdAt: new Date(),
        });
      }
      await lead(u.id, { email: "sixth@stall.test", companyName: "Sixth Buyer" });
      const taskId = crypto.randomUUID();
      await t.scheduledTasks.insert({
        id: taskId,
        title: "自动客户开发",
        prompt: "找客户",
        scheduleLabel: "按对方工作时间",
        scheduledTime: "",
        runAt: new Date(),
        status: "active",
        createdAt: new Date(),
        scoreThreshold: 70,
      });
      const summary = await runAutoOutreach((await t.scheduledTasks.get(taskId))!, { country: "沙特" });
      assert.equal((await t.emails.list({ where: eq(schema.emails.to, "sixth@stall.test") })).length, 1);
      assert.equal((await t.emails.list({ where: eq(schema.emails.to, "old0@stall.test") })).length, 1);
      assert.match(summary.summary, /未配置 APIFY_TOKEN/);
      assert.match(summary.summary, /未处理线索 1/);
    } finally {
      if (previous === undefined) delete process.env.APIFY_TOKEN;
      else process.env.APIFY_TOKEN = previous;
    }
  });

  test("6 建议回复用 Re: 和人名，内部说明只留在个性化栏", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    await lead(u.id, { email: "nora@reply.test", companyName: "Al Noor Hospitality Supply", contactName: "Nora", stage: "已联系" });
    await lead(u.id, { email: "team@reply.test", companyName: "Al Noor Hospitality Supply", contactName: "", stage: "已联系" });
    await t.emails.insert({
      id: "in-quote",
      to: "sales@wei.test",
      from: "nora@reply.test",
      subject: "Price for towels",
      text: "Please quote 500 sets.",
      status: "received",
      replyIntent: "询价",
      createdAt: new Date(),
    });
    await t.emails.insert({
      id: "in-other",
      to: "sales@wei.test",
      from: "news@reply.test",
      subject: "Weekly digest",
      text: "Newsletter",
      status: "received",
      replyIntent: "其他",
      createdAt: new Date(),
    });
    await t.emails.insert({
      id: "in-team",
      to: "sales@wei.test",
      from: "team@reply.test",
      subject: "Catalog please",
      text: "Please send the catalogue.",
      status: "received",
      replyIntent: "要目录",
      createdAt: new Date(),
    });
    const taskId = crypto.randomUUID();
    await t.scheduledTasks.insert({
      id: taskId,
      title: "每日收信",
      prompt: "收信",
      preset: "daily-inbox",
      scheduleLabel: "每天",
      scheduledTime: "09:30",
      runAt: new Date(),
      status: "active",
      createdAt: new Date(),
    });
    await runDailyInbox((await t.scheduledTasks.get(taskId))!);
    const quote = (await t.emails.list()).find((m) => m.to === "nora@reply.test" && m.origin === "scheduled");
    assert.ok(quote);
    assert.equal(quote?.subject, "Re: Price for towels");
    assert.match(quote?.text ?? "", /^Hi Nora,/);
    assert.doesNotMatch(quote?.text ?? "", /Al Noor|Nothing here is sent automatically|I will not invent|建议回复草稿|This draft is for you to edit|This is a draft only/);
    assert.match(quote?.personalization ?? "", /建议回复草稿/);
    const team = (await t.emails.list()).find((m) => m.to === "team@reply.test" && m.origin === "scheduled");
    assert.match(team?.text ?? "", /^Hi there,/);
    assert.equal(team?.subject, "Re: Catalog please");
    assert.equal((await t.emails.list()).some((m) => m.to === "news@reply.test" && m.origin === "scheduled"), false);
    assert.equal(needsReply("其他"), false);
  });

  test("8 和 10 全托管但没有排队时不声称已排队，低分不发信", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    const companyId = await company(u.id);
    await t.campaigns.insert({
      id: "camp-send", companyId,
      status: "running",
      autonomy: "send",
      automation: "full",
      smtpId: "smtp-send",
      countries: JSON.stringify(["沙特"]),
      createdAt: new Date(),
    });
    await t.smtpAccounts.insert({
      id: "smtp-send",
      name: "",
      email: "sales@send.test",
      host: "127.0.0.1",
      port: 587,
      user: "sales@send.test",
      secretEnv: "UNSET_SMTP_SECRET",
      companyIds: JSON.stringify([companyId]),
      dailyLimit: 50,
    });
    await lead(u.id, { email: "low@send.test", notes: "linen only", companyName: "Low Hotel" });
    const taskId = crypto.randomUUID();
    await t.scheduledTasks.insert({
      id: taskId,
      title: "自动客户开发",
      prompt: "找客户",
      scheduleLabel: "按对方工作时间",
      scheduledTime: "",
      runAt: new Date(),
      status: "active",
      createdAt: new Date(),
      scoreThreshold: 80,
    });
    const summary = await runAutoOutreach((await t.scheduledTasks.get(taskId))!, { country: "沙特" });
    assert.match(summary.summary, /低分或不合格跳过 1/);
    assert.match(summary.summary, /本轮没有可排队的信/);
    assert.doesNotMatch(summary.summary, /已按当地时间排队/);
    assert.equal((await t.emails.list({ where: eq(schema.emails.to, "low@send.test") })).length, 0);
  });

  test("9 没有活动 id 时仍和最近的信比较相似度", async (ctx) => {
    const u = await createUser();
    const companyId = await company(u.id);
    const body = "The palace replaces 280 room towels every 18 months. Lots under 500 can be dyed navy. May I send one spec?";
    const complete = async (_messages: ChatMessage[]) =>
      JSON.stringify({
        subjects: ["Palace towel cycle", "Navy dye for 280 rooms", "One spec for the buyer"],
        body,
        personalization: "引用了 280 间客房的毛巾更换周期。",
      });
    const firstId = await lead(u.id, { email: "casey@onesim.test", companyName: "Palace One" });
    await tenant(u.id).leadSources.insert({
      id: crypto.randomUUID(),
      customerId: firstId,
      channel: "apify",
      sourceUrl: "https://one.test/about",
      evidence: JSON.stringify({ description: RICH }),
      createdAt: new Date(),
    });
    await seedVerifiedContact(ctx,u,"casey@onesim.test",firstId);
    const first = await draftPersonalized(u.id, firstId, "", "scheduled", complete, { companyId, threshold: 80 });
    assert.equal(first?.held, false, JSON.stringify(first));
    const secondId = await lead(u.id, { email: "casey@twosim.test", companyName: "Palace Two" });
    await tenant(u.id).leadSources.insert({
      id: crypto.randomUUID(),
      customerId: secondId,
      channel: "apify",
      sourceUrl: "https://two.test/about",
      evidence: JSON.stringify({ description: RICH }),
      createdAt: new Date(),
    });
    await seedVerifiedContact(ctx,u,"casey@twosim.test",secondId);
    const second = await draftPersonalized(u.id, secondId, "", "scheduled", complete, { companyId, threshold: 80 });
    assert.equal(second?.held, true);
    assert.equal((await tenant(u.id).emails.get(second!.id))?.status, "draft");
  });

  test("11 邮箱日上限按用户时区的发送时间计算", async () => {
    const u = await createUser();
    await asSystem((tx) => tx.update(schema.users).set({ timezone: "Asia/Shanghai" }).where(eq(schema.users.id, u.id)));
    const t = tenant(u.id);
    const smtpId = "smtp-cap-bug";
    await t.smtpAccounts.insert({
      id: smtpId,
      name: "",
      email: "sales@cap.test",
      host: "127.0.0.1",
      port: 587,
      user: "sales@cap.test",
      secretEnv: "UNSET_SMTP_SECRET",
      companyIds: "[]",
      dailyLimit: 1,
    });
    const now = new Date();
    await t.emails.insert({
      id: "sent-today",
      smtpId,
      to: "old@cap.test",
      subject: "s",
      text: "s",
      status: "sent",
      createdAt: new Date(now.getTime() - 3 * 24 * 60 * 60_000),
      sendingAt: now,
    });
    await t.emails.insert({
      id: "queued-cap",
      smtpId,
      to: "next@cap.test",
      subject: "s",
      text: "s",
      status: "queued",
      createdAt: now,
    });
    const original = smtpDelivery.open;
    let opens = 0;
    smtpDelivery.open = async () => {
      opens += 1;
      return { async sendMail() { return { accepted: ["x"], messageId: "m" }; }, close() {} };
    };
    try {
      await assert.rejects(sendEmailNow(u.id, "queued-cap"), /今日发送上限/);
      assert.equal(opens, 0);
      assert.equal((await t.emails.get("queued-cap"))?.status, "queued");

      await t.emails.update("sent-today", { sendingAt: new Date(now.getTime() - 3 * 24 * 60 * 60_000), createdAt: now });
      await sendEmailNow(u.id, "queued-cap");
      assert.equal(opens, 1);
      assert.equal((await t.emails.get("queued-cap"))?.status, "sent");
    } finally {
      smtpDelivery.open = original;
    }
  });

  test("12 首封无论创建和发送时间都不产生跟进", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    await lead(u.id, { email: "recent@follow.test", stage: "已联系", companyName: "Recent" });
    await lead(u.id, { email: "due@follow.test", stage: "已联系", companyName: "Due" });
    const companyId = await company(u.id, { signature: "Sender" });
    const smtpId = await createTestMailbox(u, companyId);
    const created = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    await t.campaigns.insert({
      id: "camp-age",
      status: "running",
      autonomy: "draft",
      automation: "draft_only",
      createdAt: new Date(),
    });
    await t.emails.insert({
      id: "recent-sent", companyId, smtpId,
      to: "recent@follow.test",
      subject: "first",
      text: "first email\n\nSender",
      status: "sent",
      createdAt: created,
      sendingAt: new Date(Date.now() - 24 * 60 * 60_000),
      followUpN: 0,
      campaignId: "camp-age",
    });
    await t.emails.insert({
      id: "due-sent", companyId, smtpId,
      to: "due@follow.test",
      subject: "first",
      text: "first email\n\nSender",
      status: "sent",
      createdAt: new Date(),
      sendingAt: new Date(Date.now() - 4 * 24 * 60 * 60_000),
      followUpN: 0,
      campaignId: "camp-age",
    });
    await runFollowUps(new Date(), async () => {
      throw new AiUnavailableError();
    });
    assert.equal((await t.emails.list()).some((m) => m.to === "recent@follow.test" && (m.followUpN || 0) > 0), false);
    const due = (await t.emails.list()).find((m) => m.to === "due@follow.test" && m.followUpN === 1);
    assert.equal(due, undefined);
  });

  test("15 简报按发送时间统计昨日已发", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    const briefAt = shanghai(2026, 1, 16, 8, 30);
    const yesterday = shanghai(2026, 1, 15, 12, 0);
    const today = shanghai(2026, 1, 16, 9, 0);
    await t.emails.insert({
      id: "brief-y",
      to: "y@brief.test",
      subject: "y",
      text: "y",
      status: "sent",
      createdAt: yesterday,
    });
    await t.emails.insert({
      id: "brief-moved",
      to: "t@brief.test",
      subject: "t",
      text: "t",
      status: "sent",
      createdAt: yesterday,
      sendingAt: today,
    });
    const taskId = crypto.randomUUID();
    await t.scheduledTasks.insert({
      id: taskId,
      title: "每日简报",
      prompt: "简报",
      preset: "daily-briefing",
      scheduleLabel: "每天",
      scheduledTime: "08:30",
      timezone: "Asia/Shanghai",
      runAt: briefAt,
      status: "active",
      createdAt: yesterday,
    });
    const summary = await runDailyBriefing((await t.scheduledTasks.get(taskId))!, briefAt);
    assert.match(summary.summary, /已发信 1/);
  });

  test("16 样品加价格归询价，没有报价词的交期不归询价", () => {
    assert.equal(classifyByRules("sample", "Can you send a sample?").intent, "要样品");
    assert.equal(classifyByRules("sample", "Can you send a sample and a price?").intent, "询价");
    assert.equal(classifyByRules("hi", "Sounds good, let's talk about lead time").intent, "感兴趣");
    assert.equal(reconcileAiIntent("询价", "hi", "Sounds good, let's talk about lead time"), "感兴趣");
    assert.equal(reconcileAiIntent("要样品", "quote", "Please send a sample and the price"), "询价");
  });

  test("17 写信提示要求问候、第二人称，并且不把酒店布草套到所有客户", () => {
    const prompt = assembleWriteMessages({
      company: { name: "禾木", product: "bed linens", advantage: "short runs", description: "", website: "", signature: "He Mu" },
      lead: { companyName: "Retail Buyer", country: "德国", website: "", email: "a@b.test" },
      research: { business: "shops", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "partial" },
    });
    const text = prompt.map((m) => m.content).join("\n");
    // 问候示例跟着客户国家走：这条线索在德国 → 德语默认称呼（以前只写死的「Dear <公司名> team,」）
    assert.match(text, /Sehr geehrtes Team von ACME/);
    assert.match(text, /德语/);
    assert.match(text, /第二人称/);
    assert.match(text, /hotel linen/);
    assert.match(text, /不要在正文里写签名/);
    assert.match(text, /I noticed your focus on/);
    assert.match(text, /Would you be open to/);
    assert.match(text, /page says/);
  });
});
