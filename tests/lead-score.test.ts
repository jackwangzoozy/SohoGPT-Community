import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { POST as draftsPost } from "../app/api/drafts/route";
import { GET as campaignsGet, POST as campaignsPost } from "../app/api/autopilot/campaigns/route";
import { GET as campaignGet } from "../app/api/autopilot/campaigns/[id]/route";
import { POST as campaignAction } from "../app/api/autopilot/campaigns/[id]/actions/route";
import { GET as customersGet } from "../app/api/customers/route";
import { GET as tasksGet, POST as tasksPost } from "../app/api/scheduled-tasks/route";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { schema } from "../lib/db";
import { clampThreshold, scoreLead } from "../lib/lead-score";
import { runAutoOutreach } from "../lib/scheduled-templates";
import { tenant } from "../lib/tenancy";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import type { ChatMessage } from "../lib/ai";
import { call, createUser, setupDb, teardownDb, userRow } from "./helpers";

before(setupDb);
after(teardownDb);

const LONG = "linen purchasing program documented for two hundred guest rooms this season";
const RICH = "hotel linen for 200 rooms, documented purchasing need for the palace program";

test("评分只看公司：产品、买家、证据和排除项，邮箱不进分数，默认合格线 70", () => {
  assert.equal(clampThreshold(undefined), 70);
  assert.equal(clampThreshold("70"), 70);
  assert.equal(clampThreshold(0), 0);
  assert.equal(clampThreshold(150), 100);
  assert.equal(clampThreshold(-4), 0);

  const pass = scoreLead({ product: "hotel linen", business: RICH, email: "buyer@hotel.test" });
  assert.equal(pass.qualified, true);
  assert.equal(pass.low, false);
  assert.ok(pass.score >= 80);
  assert.match(pass.reason, /^合格 \d+\/100/);
  assert.equal(pass.parts.find((p) => p.label === "产品匹配")?.points, 35);
  assert.equal(pass.parts.find((p) => p.label === "业务证据")?.points, 25);
  assert.match(pass.reason, /缺采集原文/);

  const sourced = scoreLead({ product: "hotel linen", business: RICH, email: "buyer@hotel.test", evidenceExcerpts: 2 });
  assert.equal(sourced.parts.find((p) => p.label === "业务证据")?.points, 35);
  assert.match(sourced.reason, /有采集原文/);

  const low = scoreLead({ product: "hotel linen", business: "linen only", email: "buyer@hotel.test" });
  assert.equal(low.qualified, false);
  assert.equal(low.low, true);
  assert.ok(low.score < 80);
  assert.match(low.reason, /^低分/);

  const at70 = scoreLead({ product: "hotel linen", business: LONG, email: "buyer@hotel.test", threshold: 70 });
  const at80 = scoreLead({ product: "hotel linen", business: LONG, email: "buyer@hotel.test", threshold: 80 });
  assert.equal(at70.score, at80.score);
  assert.ok(at70.score < 80 && at70.score >= 70);
  assert.equal(at70.qualified, true);
  assert.equal(at80.qualified, false);
  assert.equal(at80.low, true);

  const rival = scoreLead({
    product: "hotel linen",
    business: `${RICH} competitor`,
    email: "buyer@hotel.test",
    evidenceExcerpts: 3,
    threshold: 0,
  });
  assert.equal(rival.qualified, false);
  assert.equal(rival.low, false);
  assert.equal(rival.blocked, "竞争对手");
  assert.match(rival.reason, /^竞争对手/);

  assert.equal(scoreLead({ product: "hotel linen", business: RICH, email: "buyer@hotel.test", duplicate: true }).blocked, "重复线索");
  assert.equal(scoreLead({ product: "hotel linen", business: RICH, email: "buyer@hotel.test", doNotContact: true }).blocked, "禁止联系");
  assert.equal(scoreLead({ product: "hotel linen", business: RICH, email: "not-an-email" }).blocked, "邮箱无效");
  const openBar = scoreLead({ product: "hotel linen", business: "linen only", email: "buyer@hotel.test", threshold: 0 });
  assert.equal(openBar.blocked, "");
  assert.equal(openBar.qualified, true);
});

async function company(userId: string) {
  const id = crypto.randomUUID();
  await tenant(userId).companies.insert({
    id,
    name: "禾木",
    product: "hotel linen",
    buyerPersonas: JSON.stringify(["酒店采购"]),
    advantage: "short hotel runs",
    description: "",
    website: "",
    signature: "",
    createdAt: new Date(),
  });
  return id;
}

async function customer(userId: string, patch: { email: string; notes?: string; companyName?: string }) {
  const id = crypto.randomUUID();
  await tenant(userId).customers.insert({
    id,
    companyName: patch.companyName ?? "Buyer",
    email: patch.email,
    country: "沙特",
    notes: patch.notes ?? "",
    stage: "新线索",
    updatedAt: new Date(),
  });
  return id;
}

test("低于合格线不调用模型，采集原文才算业务证据", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const companyId = await company(u.id);
  let calls = 0;
  const complete = async (messages: ChatMessage[]) => {
    calls += 1;
    const email = mockEmailFromMessages(messages);
    assert.ok(email);
    return JSON.stringify(email);
  };

  const lowId = await customer(u.id, { email: "low@buyer.test", notes: "linen only" });
  const low = await draftPersonalized(u.id, lowId, "", "scheduled", complete, { companyId, threshold: 80 });
  assert.equal(low?.skipped, true);
  assert.equal(low?.low, true);
  assert.equal(calls, 0);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "low@buyer.test") })).length, 0);
  assert.match((await t.customers.get(lowId))?.fitReason ?? "", /^低分/);

  const sourcedId = await customer(u.id, { email: "sourced@buyer.test", notes: "客户备注不算证据", companyName: "Palace" });
  await t.leadSources.insert({
    id: crypto.randomUUID(),
    customerId: sourcedId,
    channel: "apify",
    sourceUrl: "https://palace.test/about",
    evidence: JSON.stringify({ description: RICH }),
    createdAt: new Date(),
  });
  const sourced = await draftPersonalized(u.id, sourcedId, "", "scheduled", complete, { companyId, threshold: 80 });
  assert.equal(Boolean(sourced?.skipped), false);
  assert.equal(sourced?.qualified, true);
  assert.ok(calls >= 1);
  assert.match(sourced?.reason ?? "", /有采集原文/);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "sourced@buyer.test") })).length, 1);

  const noteOnly = await customer(u.id, { email: "note@buyer.test", notes: RICH });
  const noted = await draftPersonalized(u.id, noteOnly, "", "scheduled", complete, { companyId, threshold: 80 });
  assert.equal(noted?.qualified, true);
  assert.match(noted?.reason ?? "", /缺采集原文/);

  const rivalId = await customer(u.id, { email: "rival@buyer.test", notes: `${RICH} 竞争对手` });
  const before = calls;
  const rival = await draftPersonalized(u.id, rivalId, "", "scheduled", complete, { companyId, threshold: 0 });
  assert.equal(rival?.skipped, true);
  assert.match(rival?.reason ?? "", /竞争对手/);
  assert.equal(calls, before);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "rival@buyer.test") })).length, 0);

  await t.suppressed.insert({ id: crypto.randomUUID(), email: "dnc@buyer.test", createdAt: new Date() });
  const dncId = await customer(u.id, { email: "dnc@buyer.test", notes: RICH });
  const dnc = await draftPersonalized(u.id, dncId, "", "scheduled", complete, { companyId, threshold: 0 });
  assert.equal(dnc?.skipped, true);
  assert.match(dnc?.reason ?? "", /禁止联系/);

  await t.emails.insert({
    id: crypto.randomUUID(),
    smtpId: "",
    to: "dup@buyer.test",
    subject: "already",
    text: "already",
    status: "draft",
    createdAt: new Date(),
  });
  const dupId = await customer(u.id, { email: "dup@buyer.test", notes: RICH });
  const dup = await draftPersonalized(u.id, dupId, "", "scheduled", complete, { companyId, threshold: 0 });
  assert.equal(dup?.skipped, true);
  assert.match(dup?.reason ?? "", /重复线索/);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "dup@buyer.test") })).length, 1);

  const board = await call(customersGet, "GET", "/api/customers", { cookie: u.cookie });
  const rows = board.json.customers as { email: string; qualified: boolean | null; fitScore: number | null; fitReason: string }[];
  const lowRow = rows.find((row) => row.email === "low@buyer.test");
  const passRow = rows.find((row) => row.email === "sourced@buyer.test");
  assert.equal(lowRow?.qualified, false);
  assert.match(lowRow?.fitReason ?? "", /^低分/);
  assert.equal(passRow?.qualified, true);
  assert.ok((passRow?.fitScore ?? 0) >= 80);
});

test("定时任务合格线覆盖活动合格线，低于线不写信不扣积分", async () => {
  const u = await createUser(1000);
  const t = tenant(u.id);
  const companyId = await company(u.id);
  const camp = crypto.randomUUID();
  await t.campaigns.insert({
    id: camp,
    status: "running",
    countries: JSON.stringify(["沙特"]),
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
    scoreThreshold: 50,
  });
  await customer(u.id, { email: "mid@buyer.test", notes: LONG, companyName: "Mid Hotel" });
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
    scoreThreshold: 90,
  });
  const task = await t.scheduledTasks.get(taskId);
  const first = await runAutoOutreach(task!);
  assert.match(first.summary, /合格线 90/);
  assert.match(first.summary, /低分或不合格跳过 1/);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "mid@buyer.test") })).length, 0);
  assert.equal((await userRow(u.id))?.credits, 1000);
  const job = await t.campaignJobs.find(eq(schema.campaignJobs.customerId, (await t.customers.list())[0]!.id));
  assert.equal(job?.qualified, false);
  assert.match(job?.reason ?? "", /^低分/);

  await t.scheduledTasks.update(taskId, { scoreThreshold: 70 });
  const second = await runAutoOutreach((await t.scheduledTasks.get(taskId))!);
  assert.match(second.summary, /合格线 70/);
  assert.match(second.summary, /写信 0/);
  assert.equal((await t.emails.list())[0]?.degraded, true);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "mid@buyer.test") })).length, 1);
  assert.equal((await userRow(u.id))?.credits, 1000);
  assert.equal((await t.campaignJobs.list())[0]?.qualified, true);
});

test("活动和定时任务都能保存合格线，看板生成开发信对低分返回 422", async () => {
  const u = await createUser();
  const companyId = await company(u.id);
  const created = await call(campaignsPost, "POST", "/api/autopilot/campaigns", {
    cookie: u.cookie,
    body: {
      countries: ["沙特"],
      buyerTypes: ["进口商"],
      autonomy: "draft",
      scoreThreshold: 0,
    },
  });
  assert.equal(created.status, 200);
  const id = String(created.json.id);
  const detail = await call(campaignGet, "GET", `/api/autopilot/campaigns/${id}`, { cookie: u.cookie, params: { id } });
  assert.equal((detail.json.detail as { settings: { scoreThreshold: number } }).settings.scoreThreshold, 0);
  const listed = await call(campaignsGet, "GET", "/api/autopilot/campaigns", { cookie: u.cookie });
  const row = (listed.json.campaigns as { id: string; scoreThreshold: number }[]).find((c) => c.id === id);
  assert.equal(row?.scoreThreshold, 0);
  const adjusted = await call(campaignAction, "POST", `/api/autopilot/campaigns/${id}/actions`, {
    cookie: u.cookie,
    params: { id },
    body: { action: "adjust_budget", scoreThreshold: 85 },
  });
  assert.equal(adjusted.status, 200);
  assert.equal((await tenant(u.id).campaigns.get(id))?.scoreThreshold, 85);

  const task = await call(tasksPost, "POST", "/api/scheduled-tasks", {
    cookie: u.cookie,
    body: {
      action: "create-custom",
      title: "自动客户开发",
      prompt: "找客户并背调",
      scheduleLabel: "按对方工作时间",
      scheduledTime: "",
      scoreThreshold: 65,
    },
  });
  assert.equal(task.status, 200);
  const tasks = await call(tasksGet, "GET", "/api/scheduled-tasks", { cookie: u.cookie });
  const saved = (tasks.json.tasks as { id: string; scoreThreshold: number }[]).find((item) => item.id === task.json.id);
  assert.equal(saved?.scoreThreshold, 65);

  const lowId = await customer(u.id, { email: "manual@buyer.test", notes: "" });
  const draft = await call(draftsPost, "POST", "/api/drafts", { cookie: u.cookie, body: { customerId: lowId, companyId } });
  assert.equal(draft.status, 422);
  assert.match(String(draft.json.error), /低分|不合格|邮箱/);
  assert.equal(draft.json.qualified, false);
  assert.equal((await tenant(u.id).emails.list({ where: eq(schema.emails.to, "manual@buyer.test") })).length, 0);
});

test("复现（0060）：同一家公司，有没有邮箱、有没有电话、是不是 info@，分数一样", () => {
  const base = { product: "hotel linen", business: RICH, evidenceExcerpts: 2, buyerTypes: ["酒店布草进口分销商"], allowNoEmail: true };
  const withMail = scoreLead({ ...base, email: "procurement@hotel.test" });
  const generic = scoreLead({ ...base, email: "info@hotel.test" });
  const noMail = scoreLead({ ...base, email: "" });
  const noMailPhone = scoreLead({ ...base, email: "", phone: "+1 202 555 0111" });
  assert.equal(withMail.score, noMail.score);
  assert.equal(generic.score, noMail.score);
  assert.equal(noMailPhone.score, noMail.score);
  assert.equal(noMail.qualified, true, "合格看公司；邮箱后面去找");
  assert.ok(!withMail.parts.some((p) => p.label === "可联系"));
  // 非托管路径：缺邮箱仍然不能马上写信，但分数不扣
  const strict = scoreLead({ ...base, allowNoEmail: false, email: "" });
  assert.equal(strict.blocked, "缺邮箱");
  assert.equal(strict.score, noMail.score);
});
