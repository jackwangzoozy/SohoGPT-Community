import {seedVerifiedContact} from "./verified-contact-fixture";
/**
 * Mac 复测和代码审查的回归。每条对应一个发现。
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { POST as draftsPost } from "../app/api/drafts/route";
import { applyCampaignAction } from "../lib/autopilot/actions";
import { plannedSendAt } from "../lib/send-gate";
import { runCampaigns } from "../lib/autopilot/tick";
import { applyBounces } from "../lib/bounce";
import { schema } from "../lib/db";
import { runFollowUps } from "../lib/followup";
import { greetingName } from "../lib/greeting";
import { applyReplies } from "../lib/inbox";
import { classifyByRules, reconcileAiIntent } from "../lib/intent";
import { imapInbox, sendEmailNow, smtpDelivery, syncInbox } from "../lib/mail";
import { runMailQueue } from "../lib/engine";
import { runDueScheduledTasks } from "../lib/scheduler";
import { runAutoOutreach, runDailyInbox } from "../lib/scheduled-templates";
import { tenant } from "../lib/tenancy";
import { findUnsendable } from "../lib/write-email";
import { call, createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

const subjects = ["Bedding Options for Saudi Hotels", "A Hotel Bedding Range for Al Noor", "Bed Linens and Duvet Inserts"];
const goodBody = `For Al Noor Hospitality Supply’s Saudi hotel customers, a consolidated bedding range could simplify assortment planning.

Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows.

Would you like a product list for your Saudi hotel range?

Sales Team
Guangdong Hemu Textile Co., Ltd.`;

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

async function smtp(userId: string, id = crypto.randomUUID()) {
  await tenant(userId).smtpAccounts.insert({
    id,
    name: "",
    email: "sales@wei.test",
    host: "127.0.0.1",
    port: 587,
    user: "sales@wei.test",
    secretEnv: "UNSET_SMTP_SECRET",
    companyIds: "[]",
    dailyLimit: 50,
  });
  return id;
}

describe("审查与复测", { concurrency: 1 }, () => {
  test("S1 收信即使预写了意图，也会改阶段、拉黑并取消排队", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    const imapId = crypto.randomUUID();
    process.env.IMAP_REVIEW_SECRET = "secret";
    await t.imapAccounts.insert({
      id: imapId,
      name: "",
      email: "sales@wei.test",
      host: "imap.test",
      port: 993,
      user: "sales@wei.test",
      secretEnv: "IMAP_REVIEW_SECRET",
    });
    const customerId = crypto.randomUUID();
    await t.customers.insert({
      id: customerId,
      companyName: "Mill",
      email: "buyer@mill.test",
      country: "葡萄牙",
      stage: "已联系",
      updatedAt: new Date(),
    });
    const queued = crypto.randomUUID();
    await t.emails.insert({
      id: queued,
      to: "buyer@mill.test",
      subject: "linen",
      text: "hello",
      status: "queued",
      createdAt: new Date(),
    });
    imapInbox.read = async () => ({
      maxUid: 8,
      messages: [
        {
          uid: 8,
          from: "buyer@mill.test",
          subject: "stop",
          text: "Please unsubscribe me from this list.",
          bounce: null,
          auto: false,
          replyFrom: "buyer@mill.test",
        },
      ],
    });
    try {
      const synced = await syncInbox(u.id, imapId);
      assert.equal(synced.added, 1);
      assert.equal((await t.customers.get(customerId))?.stage, "失败");
      assert.equal(await t.suppressed.count(eq(schema.suppressed.email, "buyer@mill.test")), 1);
      assert.equal((await t.emails.get(queued))?.status, "cancelled");
      const received = (await t.emails.list()).find((m) => m.status === "received");
      assert.equal(received?.replyIntent, "退订");
      assert.ok(received?.replyProcessedAt);
      const again = await syncInbox(u.id, imapId);
      assert.equal(again.added, 0);
      assert.equal((await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, customerId) })).filter((e) => e.type === "stage_changed").length, 1);
    } finally {
      imapInbox.read = null;
      delete process.env.IMAP_REVIEW_SECRET;
    }
  });

  test("S2 暂停或停止会退回排队信，发送前再查任务状态", async (ctx) => {
    const u = await createUser();
    const t = tenant(u.id);
    await seedVerifiedContact(ctx,u,"casey@s2.test");
    const smtpId = await smtp(u.id, "smtp-s2");
    const companyId=await company(u.id);
    await t.smtpAccounts.update(smtpId,{companyIds:JSON.stringify([companyId])});
    await t.campaigns.insert({
      id: "camp-s2", companyId,
      status: "running",
      autonomy: "send",
      automation: "full",
      smtpId,
      createdAt: new Date(),
    });
    await t.emails.insert({
      id: "queued-s2", companyId,
      smtpId,
      to: "casey@s2.test",
      subject: subjects[0]!,
      subjects: JSON.stringify(subjects),
      text: goodBody,
      status: "queued",
      origin: "autopilot",
      campaignId: "camp-s2",
      createdAt: new Date(),
    });
    const paused = await applyCampaignAction(t, u.id, "camp-s2", "pause");
    assert.equal(paused.status, 200);
    assert.equal((await t.emails.get("queued-s2"))?.status, "draft");
    assert.match((await t.emails.get("queued-s2"))?.error ?? "", /暂停/);

    await t.campaigns.update("camp-s2", { status: "running", pauseReason: "" });
    await t.emails.update("queued-s2", { status: "queued", error: "" });
    const stopped = await applyCampaignAction(t, u.id, "camp-s2", "stop");
    assert.equal(stopped.status, 200);
    assert.equal((await t.emails.get("queued-s2"))?.status, "draft");

    await t.emails.update("queued-s2", { status: "queued", error: "" });
    const original = smtpDelivery.open;
    let opens = 0;
    smtpDelivery.open = async () => {
      opens += 1;
      return { async sendMail() { return { accepted: ["x"], messageId: "m" }; }, close() {} };
    };
    try {
      await assert.rejects(sendEmailNow(u.id, "queued-s2"), /未在运行|不是全托管/);
      assert.equal(opens, 0);
      assert.equal((await t.emails.get("queued-s2"))?.status, "draft");
    } finally {
      smtpDelivery.open = original;
    }
  });

  test("S3 和复测 2：编造业绩的自动信不排队也不发送", async (ctx) => {
    const u = await createUser();
    const t = tenant(u.id);
    const companyId = await company(u.id, { name: "禾木", product: "hotel linen" });
    const smtpId = await smtp(u.id, "smtp-s3");
    await t.smtpAccounts.update(smtpId, { companyIds: JSON.stringify([companyId]) });
    await t.campaigns.insert({
      id: "camp-s3",
      status: "running",
      autonomy: "send",
      automation: "full",
      smtpId,
      countries: JSON.stringify(["沙特"]),
      buyerTypes: JSON.stringify(["连锁酒店"]),
      pace: "balanced",
      dailyCap: 20,
      companyId,
      createdAt: new Date(),
    });
    await t.customers.insert({
      id: "lead-s3",
      companyName: "Palace Hotel",
      email: "casey@palace-s3.test",
      country: "沙特",
      notes: "hotel linen for 200 rooms, documented purchasing need for the palace program",
      stage: "新线索",
      updatedAt: new Date(),
    });
    await seedVerifiedContact(ctx,u,"casey@palace-s3.test","lead-s3");
    for (let round=0;round<4;round++) await runCampaigns(new Date("2026-06-02T10:00:00.000Z"), async () =>
      JSON.stringify({
        subjects: ["A note for Palace", "Linen for the rooms", "One spec to review"],
        body: "Palace Hotel runs a hotel linen program for 200 rooms. Our clients saw a 30% cut in purchasing time. May I send one spec?",
        personalization: "引用了客房数量，但业绩数字是编的。",
      }),
    );
    const drafted = (await t.emails.list()).find((m) => m.to === "casey@palace-s3.test");
    assert.ok(drafted,JSON.stringify(await t.campaignEvents.list()));
    assert.equal(drafted?.status, "draft");
    assert.equal(drafted?.qualityScore, 0);

    await t.emails.update(drafted!.id, { status: "queued", origin: "autopilot", campaignId: "camp-s3", smtpId });
    const original = smtpDelivery.open;
    smtpDelivery.open = async () => {
      throw new Error("不应该打开发送连接");
    };
    try {
      await assert.rejects(sendEmailNow(u.id, drafted!.id), /未核实|质量分|不能发送/);
      assert.equal((await t.emails.get(drafted!.id))?.status, "draft");
    } finally {
      smtpDelivery.open = original;
    }
  });

  test("H1 占位符、花括号和内部说明在标题和正文里都拦", () => {
    assert.equal(findUnsendable("{{company}} towels", "Hi Nora, a note."), "花括号占位");
    assert.equal(findUnsendable("Hello", "Hi {姓名}, a note."), "花括号占位");
    assert.equal(findUnsendable("Hello", "Hi <Name>, a note."), "尖括号占位");
    assert.equal(findUnsendable("TODO send", "Hi Nora, a note."), "占位词");
    assert.equal(findUnsendable("Hello", "请核对后再发"), "内部说明");
    assert.equal(findUnsendable("Hello", "See [your\nproduct] soon."), "方括号占位");
    assert.equal(findUnsendable(subjects[0]!, goodBody), null);
  });

  test("H2 模板回退不把内部说明写进正文，并改成手动来源", async () => {
    const previous = process.env.AI_API_KEY;
    const mock = process.env.AI_MOCK;
    delete process.env.AI_API_KEY;
    process.env.AI_MOCK = "1";
    try {
      const u = await createUser();
      const t = tenant(u.id);
      const companyId = await company(u.id, { product: "hotel linen" });
      const leadId = crypto.randomUUID();
      await t.customers.insert({
        id: leadId,
        companyName: "Palace",
        email: "buyer@fallback.test",
        country: "沙特",
        notes: "hotel linen for 200 rooms, documented purchasing need for the palace program",
        stage: "新线索",
        updatedAt: new Date(),
      });
      const res = await call(draftsPost, "POST", "/api/drafts", { cookie: u.cookie, body: { customerId: leadId, companyId } });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.fallback, true);
      const mail = await t.emails.get(String(res.json.id));
      assert.equal(mail?.origin, "manual");
      assert.equal(mail?.degraded, true);
      assert.doesNotMatch(mail?.text ?? "", /请核对|回退为模板/);
      assert.match(mail?.personalization ?? "", /回退为模板/);
      assert.ok(JSON.parse(mail?.subjects || "[]").length >= 1);
    } finally {
      if (previous === undefined) delete process.env.AI_API_KEY;
      else process.env.AI_API_KEY = previous;
      if (mock === undefined) delete process.env.AI_MOCK;
      else process.env.AI_MOCK = mock;
    }
  });

  test("H3 错开间隔跨次调用仍然生效", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    const smtpId = await smtp(u.id, "smtp-gap");
    await t.customers.insert({
      id: "lead-gap",
      companyName: "Riyadh",
      email: "buyer@gap.test",
      country: "沙特",
      stage: "新线索",
      updatedAt: new Date(),
    });
    const now = new Date("2026-06-02T09:00:00.000Z");
    const first = await plannedSendAt(u.id, smtpId, "沙特", "", now, "balanced");
    await t.emails.insert({
      id: "gap-1",
      smtpId,
      to: "buyer@gap.test",
      subject: "s",
      text: "s",
      status: "queued",
      scheduledAt: first,
      createdAt: now,
    });
    const second = await plannedSendAt(u.id, smtpId, "沙特", "", new Date(now.getTime() + 10_000), "balanced");
    assert.ok(second.getTime() - first.getTime() >= 120_000);
    assert.ok(second.getTime() - first.getTime() <= 900_000);
  });

  test("H4 发送时超限顺延，不改成 blocked", async ctx => {
    ctx.mock.timers.enable({apis:["Date"],now:Date.parse("2026-11-19T10:00:00Z")});
    const u = await createUser();
    const t = tenant(u.id);
    const smtpId = await smtp(u.id, "smtp-h4");
    await t.smtpAccounts.update(smtpId, { dailyLimit: 1 });
    const now = new Date();
    await t.emails.insert({
      id: "h4-sent",
      smtpId,
      to: "old@h4.test",
      subject: "s",
      text: "s",
      status: "sent",
      sendingAt: now,
      createdAt: now,
    });
    await t.emails.insert({
      id: "h4-queued",
      smtpId,
      to: "next@h4.test",
      subject: "s",
      text: "s",
      status: "queued",
      scheduledAt: now,
      createdAt: now,
    });
    await runMailQueue();
    const row = await t.emails.get("h4-queued");
    assert.equal(row?.status, "queued");
    assert.match(row?.error ?? "", /顺延/);
    assert.ok((row?.scheduledAt?.getTime() ?? 0) > now.getTime());
  });

  test("H5 跟进只跟托管任务的首封，手动联系的客户不跟", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    await t.campaigns.insert({
      id: "camp-h5",
      status: "running",
      autonomy: "send",
      automation: "full",
      smtpId: "smtp-h5",
      createdAt: new Date(),
    });
    await t.customers.insert({
      id: "manual-h5",
      companyName: "Manual",
      email: "manual@h5.test",
      country: "德国",
      stage: "已联系",
      updatedAt: new Date(),
    });
    const sentAt = new Date(Date.now() - 4 * 24 * 60 * 60_000);
    await t.emails.insert({
      id: "manual-sent",
      to: "manual@h5.test",
      subject: "hi",
      text: "hi",
      status: "sent",
      createdAt: sentAt,
      sendingAt: sentAt,
      followUpN: 0,
      origin: "manual",
    });
    await runFollowUps(new Date(), async () => {
      throw new Error("不应该为手动客户调用模型");
    });
    assert.equal((await t.emails.list()).some((m) => (m.followUpN || 0) > 0), false);
  });

  test("H6 执行中暂停的定时任务不会被改回 active", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    const id = crypto.randomUUID();
    const now = new Date("2026-06-02T01:00:00.000Z");
    await t.scheduledTasks.insert({
      id,
      title: "早报",
      prompt: "汇总",
      preset: "",
      scheduleLabel: "每天",
      scheduledTime: "09:00",
      timezone: "Asia/Shanghai",
      runAt: now,
      status: "active",
      createdAt: now,
    });
    await runDueScheduledTasks(now, {
      execute: async (task) => {
        await tenant(task.userId).scheduledTasks.update(task.id, { status: "paused" });
        return { summary: "暂停于执行中" };
      },
    });
    assert.equal((await t.scheduledTasks.get(id))?.status, "paused");
  });

  test("复测 1：5 条低分不会挡住 3 条高分，低分记不合格", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    await company(u.id, { product: "hotel linen" });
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
    for (let i = 0; i < 5; i++) {
      await t.customers.insert({
        id: `low-${i}`,
        companyName: `Low ${i}`,
        email: `low${i}@score.test`,
        country: "沙特",
        notes: "linen",
        stage: "新线索",
        updatedAt: new Date(i),
      });
    }
    for (let i = 0; i < 3; i++) {
      const id = `high-${i}`;
      await t.customers.insert({
        id,
        companyName: `High ${i}`,
        email: `high${i}@score.test`,
        country: "沙特",
        notes: "hotel linen",
        stage: "新线索",
        updatedAt: new Date(10 + i),
      });
      await t.leadSources.insert({
        id: `src-${i}`,
        customerId: id,
        channel: "apify",
        sourceUrl: `https://high${i}.test/about`,
        evidence: JSON.stringify({ description: "hotel linen supply for documented palace buyers" }),
        createdAt: new Date(),
      });
    }
    const summary = await runAutoOutreach((await t.scheduledTasks.get(taskId))!, { country: "沙特" });
    assert.match(summary.summary, /写信 0/);
    assert.match(summary.summary, /留草稿 3/);
    assert.equal((await t.me())?.credits, 1000);
    for (let i = 0; i < 5; i++) {
      const row = await t.customers.get(`low-${i}`);
      assert.equal(row?.qualified, false);
      assert.equal(row?.fitScore, 43); // 明确使用「酒店采购」画像；缺少匹配买家证据，不再使用无画像的中性分。
      assert.equal((await t.emails.list({ where: eq(schema.emails.to, `low${i}@score.test`) })).length, 0);
    }
    for (let i = 0; i < 3; i++) {
      const row = await t.customers.get(`high-${i}`);
      assert.equal(row?.qualified, true);
      assert.equal(row?.fitScore, 91); // 本用例明确使用「酒店采购」画像，评分权重未变。
      assert.equal((await t.emails.list({ where: eq(schema.emails.to, `high${i}@score.test`) })).length, 1);
    }
  });

  test("复测 3：规则判拒绝时盖过模型的暂不需要，引用里的退订不算", () => {
    const text = "We are not interested, we already have a mill in Portugal";
    assert.equal(classifyByRules("no", text).intent, "拒绝");
    assert.equal(reconcileAiIntent("暂不需要", "no", text), "拒绝");
    assert.equal(classifyByRules("later", "Not now, but please send your price list").intent, "询价");
    assert.equal(
      classifyByRules("thanks", "Thanks, the catalog looks useful.\n\nOn Tue, someone wrote:\n> Please unsubscribe").intent,
      "要目录",
    );
    assert.equal(reconcileAiIntent("拒绝", "hi", "Sounds good, let's talk"), "感兴趣");
    assert.equal(reconcileAiIntent("退订", "hi", "Sounds good, let's talk"), "感兴趣");
  });

  test("复测 5：缺 APIFY_TOKEN 时每个国家只说一次", async () => {
    const previous = process.env.APIFY_TOKEN;
    delete process.env.APIFY_TOKEN;
    try {
      const u = await createUser();
      const t = tenant(u.id);
      await t.campaigns.insert({
        id: "camp-token", companyId: await company(u.id),
        status: "running",
        autonomy: "draft",
        countries: JSON.stringify(["沙特", "德国"]),
        createdAt: new Date(),
      });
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
      const summary = await runAutoOutreach((await t.scheduledTasks.get(taskId))!);
      const hits = summary.summary.split("未配置 APIFY_TOKEN").length - 1;
      assert.equal(hits, 1);
    } finally {
      if (previous === undefined) delete process.env.APIFY_TOKEN;
      else process.env.APIFY_TOKEN = previous;
    }
  });

  test("复测 6：问候用名，建议回复用背调联系人和签名", async () => {
    assert.equal(greetingName("Fahad Al Nouri"), "Fahad");
    assert.equal(greetingName("Nora Al-Faisal"), "Nora");
    assert.equal(greetingName("Al Nouri"), "Nouri");
    const u = await createUser();
    const t = tenant(u.id);
    await company(u.id, { signature: "Sales Team\nHe Mu" });
    const leadId = crypto.randomUUID();
    await t.customers.insert({
      id: leadId,
      companyName: "Palace",
      email: "fahad@reply.test",
      country: "沙特",
      stage: "已联系",
      contactName: "",
      updatedAt: new Date(),
    });
    await t.leadResearches.insert({
      id: crypto.randomUUID(),
      customerId: leadId,
      contacts: JSON.stringify([{ name: "Fahad Al Nouri" }]),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await t.emails.insert({
      id: "in-fahad",
      to: "sales@wei.test",
      from: "fahad@reply.test",
      subject: "Price",
      text: "Please quote 100 sets.",
      status: "received",
      replyIntent: "询价",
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
    const draft = (await t.emails.list()).find((m) => m.to === "fahad@reply.test" && m.origin === "scheduled");
    assert.match(draft?.text ?? "", /^Hi Fahad,/);
    assert.match(draft?.text ?? "", /He Mu/);
    assert.doesNotMatch(draft?.text ?? "", /Fahad Al Nouri/);
  });

  test("复测 7：待处理线索超过 200 条时仍能写到后面的客户", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    await company(u.id, { product: "hotel linen" });
    const early = new Date("2020-01-01T00:00:00.000Z");
    for (let i = 0; i < 200; i++) {
      await t.customers.insert({
        id: `fill-${i}`,
        companyName: `Fill ${i}`,
        email: `fill${i}@de.test`,
        country: "德国",
        notes: "linen",
        stage: "新线索",
        updatedAt: early,
      });
    }
    await t.customers.insert({
      id: "late-saudi",
      companyName: "Late Palace",
      email: "late@sa.test",
      country: "沙特",
      notes: "hotel linen for 200 rooms, documented purchasing need for the palace program",
      stage: "新线索",
      updatedAt: new Date(),
    });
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
    await runAutoOutreach((await t.scheduledTasks.get(taskId))!, { country: "沙特" });
    assert.equal((await t.emails.list({ where: eq(schema.emails.to, "late@sa.test") })).length, 1);
  });

  test("L3 退信不把报价中降成失败，地址仍禁止联系", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    await t.customers.insert({
      id: "quote-bounce",
      companyName: "Quoted",
      email: "quoted@bounce.test",
      stage: "报价中",
      updatedAt: new Date(),
    });
    await t.emails.insert({
      id: "quoted-sent",
      to: "quoted@bounce.test",
      subject: "s",
      text: "s",
      status: "sent",
      createdAt: new Date(),
    });
    await applyBounces(u.id, [{ recipients: ["quoted@bounce.test"], reason: "550 user unknown", signal: "dsn" }]);
    assert.equal((await t.customers.get("quote-bounce"))?.stage, "报价中");
    assert.equal(await t.suppressed.count(eq(schema.suppressed.email, "quoted@bounce.test")), 1);
  });

  test("M2 已处理的回信不会再次改阶段", async () => {
    const u = await createUser();
    const t = tenant(u.id);
    const id = crypto.randomUUID();
    const mailId = crypto.randomUUID();
    await t.customers.insert({ id, companyName: "Acme", email: "buyer@once.test", stage: "已联系", updatedAt: new Date() });
    await t.emails.insert({
      id: mailId,
      to: "me@client099.test",
      from: "buyer@once.test",
      subject: "price?",
      text: "Please quote 200 sets",
      status: "received",
      replyIntent: "询价",
      createdAt: new Date(),
    });
    await applyReplies(u.id, [{ from: "buyer@once.test", subject: "price?", text: "Please quote 200 sets", emailId: mailId }]);
    assert.equal((await t.customers.get(id))?.stage, "报价中");
    await t.customers.update(id, { stage: "已联系" });
    await applyReplies(u.id, [{ from: "buyer@once.test", subject: "price?", text: "Please quote 200 sets", emailId: mailId, intent: "询价" }]);
    assert.equal((await t.customers.get(id))?.stage, "已联系");
  });
});
