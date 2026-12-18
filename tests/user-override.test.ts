import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { POST } from "../app/api/customers/override/route";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { parseModelEmail } from "../lib/write-email";
import { tenant } from "../lib/tenancy";
import { STYLE_VERSION } from "../lib/write-email";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import type { ChatMessage } from "../lib/ai";
import { call, createUser, schema, setupDb, teardownDb, userRow } from "./helpers";

before(setupDb);
after(teardownDb);

async function complete(messages: ChatMessage[]) {
  const email = mockEmailFromMessages(messages);
  assert.ok(email);
  assert.equal(parseModelEmail(JSON.stringify(email), JSON.stringify(messages)).ok, true);
  return JSON.stringify(email);
}

async function seed(credits = 100) {
  const u = await createUser(credits);
  const t = tenant(u.id);
  const k = crypto.randomUUID().slice(0, 8);
  const companyId = `co-${k}`;
  await t.companies.insert({ id: companyId, name: "HEMU", product: "hotel bed linen, towels", advantage: "short hotel runs", description: "", website: "https://hemu.test", signature: "Lance", createdAt: new Date() });
  const campaignId = `camp-${k}`;
  await t.campaigns.insert({
    id: campaignId, status: "running", countries: JSON.stringify(["沙特"]), buyerTypes: JSON.stringify(["分销商"]), keywords: "", excluded: "",
    budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20,
    createdAt: new Date(), autonomy: "draft", companyId,
  });
  const lead = `lead-${k}`;
  await t.customers.insert({
    id: lead, companyName: "Kitchen Supply Co", email: `buyer-${k}@kitchen.test`, country: "Saudi Arabia", notes: "kitchen equipment distributor", stage: "新线索",
    qualified: false, fitScore: 41, fitReason: "低分：主营厨房设备，不卖布草", updatedAt: new Date(),
  });
  const jobId = `job-${k}`;
  await t.campaignJobs.insert({ id: jobId, campaignId, customerId: lead, status: "unqualified", emailId: "", qualified: false, score: 41, reason: "低分", createdAt: new Date() });
  return { u, t, companyId, campaignId, lead, jobId, k };
}

test("复现（0064）：系统判不合格，用户改判后按同样标准写信，信留在待确认、不会自动发", async () => {
  const { u, t, companyId, campaignId, lead } = await seed();
  const before = await draftPersonalized(u.id, lead, campaignId, "manual", complete, { companyId });
  assert.equal(before?.skipped, true, "没改判之前：不合格不写");
  await t.customers.update(lead, { qualifiedBy: "user" });
  const r = await draftPersonalized(u.id, lead, campaignId, "manual", complete, { companyId });
  assert.ok(r?.id, JSON.stringify(r));
  assert.equal(r!.held, true, "改判写的信一律留待确认");
  assert.equal(r!.qualified, true);
  assert.match(r!.reason, /^你改判合格（系统原判：/);
  const mail = (await t.emails.get(r!.id))!;
  assert.equal(mail.status, "draft");
  assert.equal(mail.origin, "manual");
  assert.equal(mail.styleVersion, STYLE_VERSION, "写作标准一样");
  assert.equal((await t.customers.get(lead))!.qualified, true);
});

test("改判也拦不住：禁止联系的地址不写", async () => {
  const { u, t, companyId, campaignId, lead } = await seed();
  const row = (await t.customers.get(lead))!;
  await t.suppressed.insert({ id: crypto.randomUUID(), email: row.email, createdAt: new Date() });
  await t.customers.update(lead, { qualifiedBy: "user" });
  const r = await draftPersonalized(u.id, lead, campaignId, "manual", complete, { companyId });
  assert.equal(r?.skipped, true);
  assert.equal(r?.id, "");
});

test("改判接口：AI 没写成不扣积分且全部还原；禁止联系先挡住不扣；没邮箱转去补联系方式；能撤销", async () => {
  const { u, t, lead, jobId } = await seed(100);
  // 这里没有 AI 密钥：AI 没写成 → 退积分、撤掉占位草稿、客户和任务行还原（0066）
  const down = await call(POST, "POST", "/api/customers/override", { cookie: u.cookie, body: { customerId: lead, qualified: true } });
  assert.equal(down.status, 422, JSON.stringify(down.json));
  assert.match(String(down.json.error), /AI 这次没写成.*没有扣积分/);
  assert.equal((await userRow(u.id))!.credits, 100);
  const job = (await t.campaignJobs.get(jobId))!;
  assert.equal(job.emailId, "");
  assert.equal(job.qualified, false);
  assert.equal(job.status, "unqualified");
  const lc = (await t.customers.get(lead))!;
  assert.equal(lc.qualifiedBy, "");
  assert.equal(lc.qualified, false);
  assert.equal(lc.ownerCompanyId, "", "没写成不占品牌、不开始冷却");
  const leftovers = (await t.emails.list({ limit: 20 })).filter((m) => m.status === "draft");
  assert.equal(leftovers.length, 0, "占位草稿已撤销");
  assert.ok((await t.emails.list({ limit: 20 })).every((m) => m.idempotencyKey === ""), "撤销的占位草稿不挡下次重试（0067）");
  // 先改判一下好测撤销
  await t.customers.update(lead, { qualifiedBy: "user" });

  // 禁止联系：没写成，积分退回
  const b = await seed(100);
  const row = (await b.t.customers.get(b.lead))!;
  await b.t.suppressed.insert({ id: crypto.randomUUID(), email: row.email, createdAt: new Date() });
  const blocked = await call(POST, "POST", "/api/customers/override", { cookie: b.u.cookie, body: { customerId: b.lead, qualified: true } });
  assert.equal(blocked.status, 422);
  assert.match(String(blocked.json.error), /没有扣积分/);
  assert.equal((await userRow(b.u.id))!.credits, 100);
  // 0066：先挡住，不再先扣再退；客户也不留“你改判合格”
  assert.match(String(blocked.json.error), /禁止联系/);
  assert.equal((await b.t.customers.get(b.lead))!.qualifiedBy, "");
  assert.equal((await b.t.transactions.list({ limit: 20 })).filter((x) => /改判/.test(x.note)).length, 0, "流水里没有 −10/+10");

  // 没邮箱：标合格，任务行转“在补邮箱”
  const c = await seed(100);
  await c.t.customers.update(c.lead, { email: "" });
  const noMail = await call(POST, "POST", "/api/customers/override", { cookie: c.u.cookie, body: { customerId: c.lead, qualified: true } });
  assert.equal(noMail.status, 200);
  assert.equal(noMail.json.needContact, true);
  assert.equal((await c.t.campaignJobs.get(c.jobId))!.status, "need_contact");
  assert.equal((await userRow(c.u.id))!.credits, 100);

  // 撤销
  const undo = await call(POST, "POST", "/api/customers/override", { cookie: u.cookie, body: { customerId: lead, qualified: false } });
  assert.equal(undo.status, 200);
  assert.equal((await t.customers.get(lead))!.qualifiedBy, "");
  void eq; void schema;
});

test("别的账号不能改判我的客户", async () => {
  const { lead } = await seed();
  const other = await createUser();
  const r = await call(POST, "POST", "/api/customers/override", { cookie: other.cookie, body: { customerId: lead, qualified: true } });
  assert.equal(r.status, 404);
});

test("改判接口：AI 真写成了扣 10 积分（本地假 AI 服务）", async () => {
  const { spawn } = await import("node:child_process");
  const server = spawn(process.execPath, ["scripts/mock-openai.mjs"], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve) => server.stdout!.once("data", () => resolve()));
  const saved = { key: process.env.AI_API_KEY, base: process.env.AI_BASE_URL, enrich: process.env.LEAD_ENRICH };
  process.env.AI_API_KEY = "mock";
  process.env.AI_BASE_URL = "http://127.0.0.1:3999/v1";
  process.env.LEAD_ENRICH = "off";
  try {
    const { u, t, lead } = await seed(100);
    const r = await call(POST, "POST", "/api/customers/override", { cookie: u.cookie, body: { customerId: lead, qualified: true } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.creditsCharged, 10, JSON.stringify(r.json));
    assert.equal((await userRow(u.id))!.credits, 90);
    const mail = (await t.emails.get(String(r.json.emailId)))!;
    assert.equal(mail.degraded, false);
    assert.equal(mail.status, "draft");
    const job = await t.campaignJobs.find(eq(schema.campaignJobs.customerId, lead));
    assert.equal(job?.emailId, String(r.json.emailId), "信挂在任务行上，待确认里能找到");
  } finally {
    process.env.AI_API_KEY = saved.key ?? "";
    if (saved.base === undefined) delete process.env.AI_BASE_URL;
    else process.env.AI_BASE_URL = saved.base;
    if (saved.enrich === undefined) delete process.env.LEAD_ENRICH;
    else process.env.LEAD_ENRICH = saved.enrich;
    if (!saved.key) delete process.env.AI_API_KEY;
    server.kill();
  }
});
