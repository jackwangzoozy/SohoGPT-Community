import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { schema } from "../lib/db";
import { AiUnavailableError } from "../lib/ai";
import { runFollowUps } from "../lib/followup";
import { COUNTRY_POLL_MS, runDueScheduledTasks } from "../lib/scheduler";
import { COUNTRY_HOURS_LABEL, countrySlotOf } from "../lib/schedule";
import { syncDueInboxes } from "../lib/inbox-sync";
import { tenant } from "../lib/tenancy";
import { createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

async function task(
  userId: string,
  preset: string,
  runAt: Date,
  schedule: { scheduleLabel?: string; scheduledTime?: string; timezone?: string } = {},
) {
  const id = crypto.randomUUID();
  await tenant(userId).scheduledTasks.insert({
    id,
    preset,
    title: preset,
    description: "",
    prompt: "确定性",
    scheduleLabel: schedule.scheduleLabel ?? "每天",
    scheduledTime: schedule.scheduledTime ?? "16:00",
    timezone: schedule.timezone ?? "Asia/Shanghai",
    runAt,
    status: "active",
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
  });
  return id;
}

async function company(userId: string) {
  const id = crypto.randomUUID();
  await tenant(userId).companies.insert({
    id,
    name: "禾木",
    product: "hotel linen",
    buyerPersonas: JSON.stringify(["酒店采购"]),
    advantage: "",
    description: "",
    website: "",
    signature: "",
    createdAt: new Date(),
  });
  return id;
}

async function lead(userId: string, email: string, country: string, companyName: string) {
  await tenant(userId).customers.insert({
    id: crypto.randomUUID(),
    companyName,
    email,
    country,
    notes: "hotel linen for 200 rooms, documented purchasing need for the palace program",
    website: "https://buyer.test",
    stage: "新线索",
    updatedAt: new Date(),
  });
}

test("定时模板同一时间槽只跑一次，并写出中文摘要", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await company(u.id);
  await lead(u.id, "buyer@riyadh.test", "沙特", "Riyadh Palace");
  const now = new Date("2026-06-02T08:00:00.000Z");
  const id = await task(u.id, "auto-outreach", now, { scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "" });
  await runDueScheduledTasks(now);
  const after = await t.scheduledTasks.get(id);
  assert.equal(after?.runAt.toISOString(), new Date(now.getTime() + COUNTRY_POLL_MS).toISOString());
  await t.scheduledTasks.update(id, { runAt: now, status: "active" });
  await runDueScheduledTasks(now);
  const runs = await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, id) });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "succeeded");
  assert.equal(runs[0]?.slot, countrySlotOf("沙特", "2026-06-02"));
  assert.match(runs[0]?.summary || "", /自动客户开发/);
  assert.match(runs[0]?.summary || "", /沙特/);
  assert.match(runs[0]?.summary || "", /写信/);
  const drafts = await t.emails.list({ where: eq(schema.emails.to, "buyer@riyadh.test") });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]?.status, "draft");

  const brief = await task(u.id, "daily-briefing", now);
  await runDueScheduledTasks(now);
  const briefRun = (await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, brief) }))[0];
  assert.match(briefRun?.summary || "", /每日简报/);
  assert.match(briefRun?.summary || "", /新线索/);

  const inbox = await task(u.id, "daily-inbox", now);
  await runDueScheduledTasks(now);
  const inboxRun = (await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, inbox) }))[0];
  assert.match(inboxRun?.summary || "", /每日收信/);
  assert.match(inboxRun?.summary || "", /未发送/);
});

test("同一时刻按国家各跑一槽，周末照跑，同一当地日期不重复写信", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await company(u.id);
  await lead(u.id, "buyer@riyadh.test", "沙特", "Riyadh Palace");
  await lead(u.id, "buyer@berlin.test", "德国", "Berlin Haus");
  const now = new Date("2026-06-02T08:00:00.000Z");
  const id = await task(u.id, "auto-outreach", now, { scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "" });
  await runDueScheduledTasks(now);
  await t.scheduledTasks.update(id, { runAt: new Date("2026-06-02T10:00:00.000Z"), status: "active" });
  await runDueScheduledTasks(new Date("2026-06-02T10:00:00.000Z"));
  const runs = await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, id) });
  assert.deepEqual(runs.map((r) => r.slot).sort(), [
    countrySlotOf("德国", "2026-06-02"),
    countrySlotOf("沙特", "2026-06-02"),
  ].sort());
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "buyer@riyadh.test") })).length, 1);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "buyer@berlin.test") })).length, 1);

  // 周五：沙特当地周末也照跑（以前会被跳过，等到周日）
  const friday = new Date("2026-10-16T09:00:00.000Z");
  const fridayId = await task(u.id, "auto-outreach", friday, { scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "" });
  await runDueScheduledTasks(friday);
  const fridayRuns = await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, fridayId) });
  assert.deepEqual(fridayRuns.map((r) => r.slot).sort(), [
    countrySlotOf("德国", "2026-10-16"),
    countrySlotOf("沙特", "2026-10-16"),
  ].sort());

  // 周日：德国当地周末也照跑
  const sunday = new Date("2026-10-18T06:00:00.000Z");
  const sundayId = await task(u.id, "auto-outreach", sunday, { scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "" });
  await runDueScheduledTasks(sunday);
  const sundayRuns = await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, sundayId) });
  assert.deepEqual(sundayRuns.map((r) => r.slot).sort(), [
    countrySlotOf("德国", "2026-10-18"),
    countrySlotOf("沙特", "2026-10-18"),
  ].sort());
});

test("托管任务里的目标国家决定扫描范围，当地日期用该国日历", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const companyId = await company(u.id);
  await lead(u.id, "buyer@riyadh.test", "沙特阿拉伯", "Riyadh Palace");
  await lead(u.id, "buyer@berlin.test", "德国", "Berlin Haus");
  await lead(u.id, "buyer@tokyo.test", "日本", "Tokyo Inn");
  await t.campaigns.insert({
    id: crypto.randomUUID(),
    status: "running",
    countries: JSON.stringify(["德国", "日本"]),
    buyerTypes: JSON.stringify(["进口商"]),
    budgetMode: "fixed_credits",
    budgetValue: 10,
    pace: "balanced",
    automation: "draft_only",
    smtpId: "",
    dailyCap: 20,
    createdAt: new Date(),
    autonomy: "draft",
    companyId,
  });
  const now = new Date("2026-06-02T23:30:00.000Z");
  const id = await task(u.id, "auto-outreach", now, { scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "" });
  await runDueScheduledTasks(now);
  const runs = await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, id) });
  assert.deepEqual(runs.map((r) => r.slot), [countrySlotOf("日本", "2026-06-03")]);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "buyer@tokyo.test") })).length, 1);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "buyer@riyadh.test") })).length, 0);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "buyer@berlin.test") })).length, 0);
});

test("没有目标国家时说明原因，不按 16:00 跑", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await lead(u.id, "buyer@nowhere.test", "", "No Country");
  const now = new Date("2026-06-02T08:00:00.000Z");
  const id = await task(u.id, "auto-outreach", now, { scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "" });
  await runDueScheduledTasks(now);
  const runs = await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, id) });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.slot, countrySlotOf("无目标国家", "2026-06-02"));
  assert.match(runs[0]?.summary || "", /还没有目标国家/);
  assert.equal((await t.emails.list()).length, 0);
});

test("手动指定时间仍按单一钟点跑，不按国家拆槽", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await company(u.id);
  await lead(u.id, "buyer@riyadh.test", "沙特", "Riyadh Palace");
  const friday = new Date("2026-10-16T08:00:00.000Z");
  const id = await task(u.id, "auto-outreach", friday, { scheduleLabel: "每天", scheduledTime: "16:00", timezone: "Asia/Shanghai" });
  await runDueScheduledTasks(friday);
  await t.scheduledTasks.update(id, { runAt: friday, status: "active" });
  await runDueScheduledTasks(friday);
  const runs = await t.scheduledTaskRuns.list({ where: eq(schema.scheduledTaskRuns.taskId, id) });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.slot, "每天@2026-10-16T16:00");
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "buyer@riyadh.test") })).length, 1);
});

test("没有授权码的邮箱不会被引擎收信", async () => {
  const u = await createUser();
  await tenant(u.id).imapAccounts.insert({
    id: crypto.randomUUID(),
    name: "",
    email: "inbox@client099.test",
    host: "imap.client099.test",
    port: 993,
    user: "inbox@client099.test",
    secretEnv: "MISSING_IMAP_SECRET",
  });
  delete process.env.MISSING_IMAP_SECRET;
  assert.equal(await syncDueInboxes(new Date()), 0);
  const box = (await tenant(u.id).imapAccounts.list())[0];
  assert.equal(box?.lastSyncedAt, null);
});

test("无论客户是否回复都不生成跟进草稿", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const lead = crypto.randomUUID();
  await t.customers.insert({
    id: lead,
    companyName: "Berlin Buyer",
    email: "buyer@berlin.test",
    country: "德国",
    stage: "已联系",
    updatedAt: new Date(),
  });
  await t.campaigns.insert({
    id: "camp-follow",
    status: "paused",
    autonomy: "send",
    automation: "full",
    createdAt: new Date(),
  });
  const companyId = await company(u.id);
  await t.companies.update(companyId, { signature: "Sales Team" });
  const smtpId = await createTestMailbox(u, companyId);
  const original = crypto.randomUUID();
  const sentAt = new Date(Date.now() - 4 * 24 * 60 * 60_000);
  await t.emails.insert({
    id: original, companyId, smtpId,
    to: "buyer@berlin.test",
    subject: "linen for berlin",
    text: "first email about cartons\n\nSales Team",
    status: "sent",
    createdAt: sentAt,
    sendingAt: sentAt,
    followUpN: 0,
    origin: "autopilot",
    campaignId: "camp-follow",
  });
  assert.equal(await runFollowUps(new Date(), async () => {
    throw new AiUnavailableError();
  }), 0);
  assert.equal((await t.emails.list()).some(m => m.followUpN > 0), false);
  assert.equal(await runFollowUps(new Date()), 0);

  await t.emails.insert({
    id: crypto.randomUUID(),
    to: "me@client099.test",
    from: "buyer@berlin.test",
    subject: "Re",
    text: "interested",
    status: "received",
    replyIntent: "感兴趣",
    createdAt: new Date(),
  });
  assert.equal(await runFollowUps(new Date()), 0);
});
