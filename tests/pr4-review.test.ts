/**
 * 合并后的审查项：多语言拒绝/退订、定时任务跟进、发送错误、日上限认领、启动超时。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { channelById } from "../lib/actors/catalog";
import { createAccount } from "../lib/api-center/accounts";
import { committedUsd } from "../lib/actors/budget";
import { ProviderError } from "../lib/actors/provider";
import { actorStart, executePlan, type Plan } from "../lib/actors/runs";
import { schema } from "../lib/db";
import { runFollowUps } from "../lib/followup";
import { applyReplies } from "../lib/inbox";
import { classifyByRules, reconcileAiIntent, stageForIntent } from "../lib/intent";
import { sendEmailNow, smtpDelivery } from "../lib/mail";
import { tenant } from "../lib/tenancy";
import { createTestMailbox, createUser, userRow, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

const subjects = ["Bedding Options for Saudi Hotels", "A Hotel Bedding Range for Al Noor", "Bed Linens and Duvet Inserts"];
const goodBody = `For Al Noor Hospitality Supply’s Saudi hotel customers, a consolidated bedding range could simplify assortment planning.

Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows.

Would you like a product list for your Saudi hotel range?

Sales Team
Guangdong Hemu Textile Co., Ltd.`;

test("多语言拒绝和退订能被规则认出", () => {
  assert.equal(classifyByRules("", "Kein Interesse an diesem Angebot").intent, "拒绝");
  assert.equal(classifyByRules("", "bitte nicht mehr schreiben").intent, "退订");
  assert.equal(classifyByRules("", "Bitte abmelden").intent, "退订");
  assert.equal(classifyByRules("", "الرجاء إزالتي من القائمة").intent, "退订");
  assert.equal(classifyByRules("", "غير مهتم").intent, "拒绝");
  assert.equal(classifyByRules("", "Nous ne sommes pas intéressés").intent, "拒绝");
  assert.equal(classifyByRules("", "Merci de me désabonner de cette liste").intent, "退订");
  assert.equal(classifyByRules("", "No me interesa, gracias").intent, "拒绝");
  assert.equal(classifyByRules("", "Por favor darme de baja").intent, "退订");
  assert.equal(classifyByRules("", "Sem interesse neste momento").intent, "拒绝");
  assert.equal(classifyByRules("", "Por favor, não me escrevam mais").intent, "退订");
  assert.equal(classifyByRules("", "Non siamo interessati").intent, "拒绝");
  assert.equal(classifyByRules("", "Per favore cancellami dalla lista").intent, "退订");
  assert.equal(classifyByRules("", "İlgilenmiyoruz").intent, "拒绝");
  assert.equal(classifyByRules("", "Lütfen listeden çıkar").intent, "退订");
  assert.equal(classifyByRules("", "Нам не интересно").intent, "拒绝");
  assert.equal(classifyByRules("", "Пожалуйста, больше не пишите").intent, "退订");
  assert.equal(classifyByRules("", "We'll pass on this one").intent, "拒绝");
  assert.equal(classifyByRules("", "We will pass.").intent, "拒绝");
});

test("模型说拒绝或退订而规则没匹配时，保留模型结论并禁止联系", () => {
  const quiet = "谢谢，我们内部再看看这封信";
  assert.equal(classifyByRules("re", quiet).intent, "其他");
  assert.equal(reconcileAiIntent("拒绝", "re", quiet), "拒绝");
  assert.equal(reconcileAiIntent("退订", "re", quiet), "退订");
  assert.deepEqual(stageForIntent("已联系", reconcileAiIntent("退订", "re", quiet)), { stage: "失败", suppress: true });
  assert.deepEqual(stageForIntent("已联系", reconcileAiIntent("拒绝", "re", quiet)), { stage: "失败", suppress: true });
  assert.equal(reconcileAiIntent("拒绝", "hi", "Sounds good, let's talk"), "感兴趣");
  assert.equal(reconcileAiIntent("退订", "hi", "Sounds good, let's talk"), "感兴趣");
  assert.equal(reconcileAiIntent("拒绝", "", "Kein Interesse"), "拒绝");
});

test("退订地址即使对不上客户也进入禁止联系", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.emails.insert({
    id: "queued-stranger",
    to: "stranger@nowhere.test",
    subject: "hello",
    text: "hello",
    status: "queued",
    createdAt: new Date(),
  });
  const moved = await applyReplies(u.id, [{ from: "stranger@nowhere.test", subject: "stop", text: "الرجاء إزالتي من القائمة" }]);
  assert.equal(moved.length, 0);
  assert.equal(await t.suppressed.count(eq(schema.suppressed.email, "stranger@nowhere.test")), 1);
  assert.equal((await t.emails.get("queued-stranger"))?.status, "cancelled");
});

test("手动发送成功后清掉旧的错误", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.smtpAccounts.insert({
    id: "smtp-clear",
    name: "",
    email: "sales@clear.test",
    host: "127.0.0.1",
    port: 587,
    user: "sales@clear.test",
    secretEnv: "UNSET_SMTP_SECRET",
    companyIds: "[]",
    dailyLimit: 20,
  });
  await t.emails.insert({
    id: "stale-error",
    smtpId: "smtp-clear",
    to: "buyer@clear.test",
    subject: "s",
    text: "s",
    status: "queued",
    error: "已达今日上限，顺延到下一工作窗口",
    createdAt: new Date(),
  });
  const original = smtpDelivery.open;
  smtpDelivery.open = async () => ({
    async sendMail(message) {
      return { accepted: [message.to], messageId: "mid-clear" };
    },
    close() {},
  });
  try {
    await sendEmailNow(u.id, "stale-error");
  } finally {
    smtpDelivery.open = original;
  }
  const row = await t.emails.get("stale-error");
  assert.equal(row?.status, "sent");
  assert.equal(row?.error, "");
});

test("同一邮箱并发发送时日上限只放行一封", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.smtpAccounts.insert({
    id: "smtp-race",
    name: "",
    email: "sales@race.test",
    host: "127.0.0.1",
    port: 587,
    user: "sales@race.test",
    secretEnv: "UNSET_SMTP_SECRET",
    companyIds: "[]",
    dailyLimit: 1,
  });
  const now = new Date();
  await t.emails.insert({ id: "race-a", smtpId: "smtp-race", to: "a@race.test", subject: "s", text: "s", status: "queued", createdAt: now });
  await t.emails.insert({ id: "race-b", smtpId: "smtp-race", to: "b@race.test", subject: "s", text: "s", status: "queued", createdAt: now });
  const original = smtpDelivery.open;
  smtpDelivery.open = async () => ({
    async sendMail(message) {
      return { accepted: [message.to], messageId: "mid-race" };
    },
    close() {},
  });
  try {
    const results = await Promise.allSettled([sendEmailNow(u.id, "race-a"), sendEmailNow(u.id, "race-b")]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rows = await t.emails.list();
    assert.equal(rows.filter((m) => m.status === "sent").length, 1);
    assert.equal(rows.filter((m) => m.status === "queued").length, 1);
    assert.equal(rows.find((m) => m.status === "sent")?.error, "");
  } finally {
    smtpDelivery.open = original;
  }
});

async function sentFirst(userId: string, id: string, to: string, extra: { companyId: string; smtpId: string; campaignId?: string; scheduledTaskId?: string }) {
  const sentAt = new Date(Date.now() - 4 * 24 * 60 * 60_000);
  await tenant(userId).emails.insert({
    id,
    to,
    companyId: extra.companyId, smtpId: extra.smtpId,
    subject: "linen for al noor",
    text: goodBody,
    status: "sent",
    createdAt: sentAt,
    sendingAt: sentAt,
    followUpN: 0,
    origin: "scheduled",
    campaignId: extra.campaignId || "",
    scheduledTaskId: extra.scheduledTaskId || "",
    subjects: JSON.stringify(subjects),
  });
}

test("暂停与运行中的定时任务都不生成跟进", async () => {
  const paused = await createUser();
  const pt = tenant(paused.id);
  const pausedBrand = crypto.randomUUID();
  await pt.companies.insert({
    id: pausedBrand,
    name: "Guangdong Hemu Textile Co., Ltd.",
    product: "bed linens",
    advantage: "",
    description: "",
    website: "",
    signature: "Sales Team\nGuangdong Hemu Textile Co., Ltd.",
    createdAt: new Date(),
  });
  await pt.customers.insert({
    id: crypto.randomUUID(),
    companyName: "Al Noor Hospitality Supply",
    email: "paused@sched.test",
    country: "Saudi Arabia",
    notes: "Saudi hotel customers bedding assortment",
    contactName: "Nora",
    stage: "已联系",
    updatedAt: new Date(),
  });
  await pt.scheduledTasks.insert({
    id: "task-paused",
    title: "自动客户开发",
    prompt: "找客户",
    scheduleLabel: "按对方工作时间",
    scheduledTime: "",
    runAt: new Date(),
    status: "paused",
    createdAt: new Date(),
  });
  await sentFirst(paused.id, "orig-paused-task", "paused@sched.test", { scheduledTaskId: "task-paused", companyId: pausedBrand, smtpId: await createTestMailbox(paused, pausedBrand) });
  const good = async () => JSON.stringify({ subjects, body: goodBody, personalization: "引用了沙特酒店客户的床品组合。" });
  assert.equal(await runFollowUps(new Date(), good), 0);
  assert.equal((await pt.emails.list()).some(m => m.followUpN > 0), false);

  const live = await createUser();
  const t = tenant(live.id);
  const liveBrand = crypto.randomUUID();
  await t.companies.insert({
    id: liveBrand,
    name: "Guangdong Hemu Textile Co., Ltd.",
    product: "bed linens, duvet inserts, pillows",
    advantage: "",
    description: "",
    website: "",
    signature: "Sales Team\nGuangdong Hemu Textile Co., Ltd.",
    createdAt: new Date(),
  });
  await t.customers.insert({
    id: crypto.randomUUID(),
    companyName: "Al Noor Hospitality Supply",
    email: "live@sched.test",
    country: "Saudi Arabia",
    notes: "Saudi hotel customers bedding assortment",
    contactName: "Nora",
    stage: "已联系",
    updatedAt: new Date(),
  });
  await t.smtpAccounts.insert({
    id: "smtp-sched",
    name: "",
    email: "sales@sched.test",
    host: "127.0.0.1",
    port: 587,
    user: "sales@sched.test",
    secretEnv: "UNSET_SMTP_SECRET",
    companyIds: JSON.stringify([liveBrand]),
    dailyLimit: 50,
  });
  await t.campaigns.insert({
    id: "camp-full", companyId: liveBrand,
    status: "running",
    autonomy: "send",
    automation: "full",
    smtpId: "smtp-sched",
    dailyCap: 20,
    createdAt: new Date(),
  });
  await t.scheduledTasks.insert({
    id: "task-live",
    title: "自动客户开发",
    prompt: "找客户",
    scheduleLabel: "按对方工作时间",
    scheduledTime: "",
    runAt: new Date(),
    status: "active",
    createdAt: new Date(),
  });
  await sentFirst(live.id, "orig-live-task", "live@sched.test", { scheduledTaskId: "task-live", companyId: liveBrand, smtpId: "smtp-sched" });
  assert.equal(await runFollowUps(new Date(), good), 0);
  assert.equal((await t.emails.list()).some(m => m.followUpN > 0), false);
});

test("采集启动超时按未知结果记额度，不记 0 美元，也不换备用", async () => {
  const u = await createUser(100);
  // 0129 起并发额度跟着账户池算：一个可用账户都没有时会直接拒绝启动（$0、不留记录）。
  // 「启动超时」要测的是有账户、请求已发出但响应没回来的情况，所以这里先备一个账户。
  await createAccount({
    providerId: "apify", name: "timeout-acct", apiKey: `key-${crypto.randomUUID()}`,
    priority: 1, quotaTotal: null, maxConcurrency: 0, verifyNow: false,
  });
  const channel = channelById("maps");
  assert.ok(channel);
  const plan: Plan = {
    actorId: "compass/crawler-google-places",
    channel,
    input: { searchStringsArray: ["lamp"], locationQuery: "Jeddah", maxCrawledPlacesPerSearch: 3 },
    params: { keywords: ["lamp"], location: "Jeddah", limit: 3 },
    budgetUsd: 0.3,
    estimatedUsd: 0.04,
    basis: "test",
    items: 3,
    pricingNote: "",
    credits: 30,
    used24h: 0,
    warnings: [],
  };
  const original = actorStart.run;
  actorStart.run = async () => {
    throw new ProviderError("timeout", "采集平台响应超时，请稍后重试。");
  };
  try {
    const result = await executePlan(u.id, plan, { origin: "manual", waitSecs: 0 });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.data?.unknownStart, true);
    assert.match(result.error, /未自动换备用/);
  } finally {
    actorStart.run = original;
  }
  const rows = await tenant(u.id).actorRuns.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.status, "LOST");
  assert.equal(rows[0]?.actualUsd, null);
  assert.equal(committedUsd(rows[0]!), 0.3);
  assert.equal(rows[0]?.fallbackOf, "");
  assert.equal((await userRow(u.id))?.credits, 70);
});
