/**
 * 托管“待确认”页的真实提交链路（0035）：通过 → 排队、编辑 → 刷新后还在、退回 → 状态和原因存下来。
 * 全部用内存数据库里的隔离数据：收件人是 .example 演示域名，用户没配发信邮箱，worker 就算跑到也发不出去。
 * “刷新”= 重新请求任务详情接口，和页面刷新时拿到的是同一份数据。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { call, createUser, schema, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { POST as emailsPOST } from "../app/api/emails/route";
import { GET as campaignGET } from "../app/api/autopilot/campaigns/[id]/route";
import { GET as campaignsGET } from "../app/api/autopilot/campaigns/route";
import { POST as actionsPOST } from "../app/api/autopilot/campaigns/[id]/actions/route";
import { runMailQueue } from "../lib/engine";
import { reviewOutreachEmail } from "../lib/email-quality";

before(setupDb);
after(teardownDb);

const seller = "Guangdong Hemu Textile Co., Ltd.";
const subjects = ["Bedding Options for Saudi Hotels", "Hotel Bedding for Al Noor", "Bed Linens and Duvet Inserts"];
const goodBody = `For Al Noor Hospitality Supply’s Saudi hotel customers, a consolidated bedding range could simplify assortment planning.

Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows.

Would you like a product list for your Saudi hotel range?

Sales Team
Guangdong Hemu Textile Co., Ltd.`;

type Lead = { id: string; progress: string; mail: { id: string; subject: string; text: string; status: string } | null };
type DetailJson = { detail: { stats: { newLeads: number; researched: number; qualified: number; draftsPending: number; draftsConfirmed: number }; leads: Lead[]; pending: { id: string }[]; endCode: string | null; ended: string; lessons?: { category: string; count: number; notes: string[] }[] } };

async function seed() {
  const u = await createUser();
  const t = tenant(u.id);
  const companyId = crypto.randomUUID();
  await t.companies.insert({ id: companyId, name: seller, product: "bed linens, duvet inserts, pillows", advantage: "", description: "", website: "https://www.client039.test", signature: "", createdAt: new Date() });
  const campaignId = crypto.randomUUID();
  await t.campaigns.insert({
    id: campaignId, status: "paused", pauseReason: "user", countries: JSON.stringify(["沙特"]), buyerTypes: JSON.stringify(["分销商"]),
    keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only",
    smtpId: "", smtpIds: "[]", dailyCap: 15, createdAt: new Date(), companyId, excludeDomains: "[]", autonomy: "draft", channels: "[]",
  });
  const leads = [
    { key: "A", company: "Al Noor Hospitality Supply", email: "buyer@alnoor.example", notes: "Saudi hotel customers bedding assortment", subject: subjects[0]!, text: goodBody },
    { key: "B", company: "Riyadh Linen Trading", email: "buyer@riyadh-linen.example", notes: "linen distributor", subject: "Linen supply for Riyadh hotels", text: "Draft B original body.\n\nSales Team\n" + seller },
    { key: "C", company: "Jeddah Home Textiles", email: "buyer@jeddah-home.example", notes: "home textile importer", subject: "Home textiles for Jeddah", text: "Draft C original body.\n\nSales Team\n" + seller },
  ];
  const ids: Record<string, { customerId: string; mailId: string }> = {};
  for (const l of leads) {
    const customerId = crypto.randomUUID();
    const mailId = crypto.randomUUID();
    await t.customers.insert({ id: customerId, companyName: l.company, email: l.email, country: "Saudi Arabia", notes: l.notes, stage: "新线索", updatedAt: new Date() });
    await t.emails.insert({ id: mailId, smtpId: "", to: l.email, subject: l.subject, subjects: JSON.stringify(l.key === "A" ? subjects : [l.subject]), text: l.text, status: "draft", createdAt: new Date() });
    await t.campaignJobs.insert({ id: crypto.randomUUID(), campaignId, customerId, status: "drafted", emailId: mailId, qualified: true, score: 85, reason: "", createdAt: new Date() });
    ids[l.key] = { customerId, mailId };
  }
  // 还在背调的线索：算“找到”，不算“已背调”
  const researching = crypto.randomUUID();
  await t.customers.insert({ id: researching, companyName: "Dammam Supply", email: "", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.campaignJobs.insert({ id: crypto.randomUUID(), campaignId, customerId: researching, status: "researched", emailId: "", qualified: null, score: null, reason: "", createdAt: new Date() });
  // 不属于这个任务的“新线索”（手动加的 / 别的任务）：以前会被详情页“找到的客户”算进去
  for (const n of [1, 2]) {
    await t.customers.insert({ id: crypto.randomUUID(), companyName: `Other ${n}`, email: `other${n}@other.example`, country: "UAE", notes: "", stage: "新线索", updatedAt: new Date() });
  }
  return { u, t, campaignId, ids };
}

async function refresh(cookie: string, id: string) {
  const r = await call(campaignGET, "GET", `/api/autopilot/campaigns/${id}`, { cookie, params: { id } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return (r.json as unknown as DetailJson).detail;
}

const post = (cookie: string, body: Record<string, unknown>) => call(emailsPOST, "POST", "/api/emails", { cookie, body });

test("列表、详情、线索页的“找到”是同一个数，只算这个任务的线索", async () => {
  const { u, campaignId } = await seed();
  const d = await refresh(u.cookie, campaignId);
  assert.equal(d.stats.newLeads, 4, "账号里另外 2 个新线索不属于这个任务，不能算进来");
  assert.equal(d.stats.newLeads, d.leads.length, "详情“找到的客户”= 线索页条数");
  assert.equal(d.stats.researched, 3);
  const list = await call(campaignsGET, "GET", "/api/autopilot/campaigns", { cookie: u.cookie });
  const card = (list.json.campaigns as { id: string; summary: { leads: number; researched: number } }[]).find((c) => c.id === campaignId)!;
  assert.equal(card.summary.leads, d.stats.newLeads, "列表“找到”= 详情“找到的客户”");
  assert.equal(card.summary.researched, d.stats.researched);
});

test("待确认：通过 → 排队，worker 跑到也发不出去", async ctx => {
  ctx.mock.timers.enable({apis:["Date"],now:Date.parse("2026-11-19T10:00:00Z")});
  const { u, t, campaignId, ids } = await seed();
  const r = await post(u.cookie, { action: "queue", id: ids.A!.mailId, confirm: true, localTime: true, overrideQuality: false });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const m = await t.emails.get(ids.A!.mailId);
  assert.equal(m?.status, "queued");
  assert.ok(m?.scheduledAt && m.scheduledAt.getTime() > Date.now() - 60_000, "有排队发送时间");

  const d = await refresh(u.cookie, campaignId);
  assert.ok(!d.pending.some((p) => p.id === ids.A!.mailId), "通过后离开待确认");
  assert.equal(d.leads.find((l) => l.id === ids.A!.customerId)?.progress, "已确认·排队发送");
  assert.equal(d.stats.draftsConfirmed, 1);
  assert.equal(d.stats.draftsPending, 2);

  // 重复点通过不会排两次
  assert.equal((await post(u.cookie, { action: "queue", id: ids.A!.mailId, confirm: true, localTime: true })).status, 400);

  // 隔离保护：提前到期并跑一次发信队列 → 没有发信邮箱 + 演示域名，只会被拦下，绝不会变成已发送
  await t.emails.update(ids.A!.mailId, { scheduledAt: new Date(Date.now() - 1000) });
  await runMailQueue();
  const after = await t.emails.get(ids.A!.mailId);
  assert.equal(after?.status, "draft");
  assert.equal(after?.deliveryIssue, "blocked");
  assert.ok(after?.error);
  assert.equal((await t.emails.list({ where: eq(schema.emails.status, "sent") })).length, 0);
});

test("待确认：编辑保存后刷新还在，并且仍在待确认", async () => {
  const { u, t, campaignId, ids } = await seed();
  const subject = "Hotel linen for Riyadh — edited";
  const text = "Edited body B, saved by the reviewer.\n\nSales Team\n" + seller;
  const r = await post(u.cookie, { action: "revise", id: ids.B!.mailId, subject, text });
  assert.equal(r.status, 200, JSON.stringify(r.json));

  const d = await refresh(u.cookie, campaignId);
  const lead = d.leads.find((l) => l.id === ids.B!.customerId)!;
  assert.equal(lead.mail?.subject, subject);
  assert.equal(lead.mail?.text, text.trim());
  assert.equal(lead.mail?.status, "draft");
  assert.equal(lead.progress, "已写信·待确认");
  assert.ok(d.pending.some((p) => p.id === ids.B!.mailId));
  const row = await t.emails.get(ids.B!.mailId);
  assert.equal(row?.subject, subject);
  assert.equal(row?.qualityScore, null, "改过的信要重新过质量检查");
});

test("待确认：退回后状态和原因都存下来，不能再排队", async () => {
  const { u, t, campaignId, ids } = await seed();
  const note = "称呼写错了，客户不是酒店";
  const reason = `信息不准：${note}`;
  const r = await post(u.cookie, { action: "reject", id: ids.C!.mailId, category: "信息不准", reason: note });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const row = await t.emails.get(ids.C!.mailId);
  assert.equal(row?.status, "rejected");
  assert.equal(row?.error, reason);
  assert.equal(row?.scheduledAt, null);

  const d = await refresh(u.cookie, campaignId);
  assert.ok(!d.pending.some((p) => p.id === ids.C!.mailId), "退回后离开待确认");
  assert.equal(d.leads.find((l) => l.id === ids.C!.customerId)?.progress, `已退回·${reason}`);
  // 这里的信和线上 QA 数据一样没记品牌和任务：退回时要从任务补上，详情页才有“AI 已记住的偏好”
  assert.ok(row?.companyId && row.campaignId === campaignId, "退回时补上品牌和任务");
  assert.deepEqual(d.lessons?.map((l) => [l.category, l.notes]), [["信息不准", [note]]]);

  assert.equal((await post(u.cookie, { action: "queue", id: ids.C!.mailId, confirm: true, localTime: true })).status, 400);
  assert.equal((await post(u.cookie, { action: "send", id: ids.C!.mailId, confirm: true })).status === 200, false);
});

test("0034 之前结束的任务：从事件认出“预算用完”，能追加预算", async () => {
  const { u, t, campaignId } = await seed();
  await t.campaigns.update(campaignId, { status: "done", pauseReason: "", creditsSpent: 200 });
  await t.campaignEvents.insert({ id: crypto.randomUUID(), campaignId, type: "completed", payload: JSON.stringify({ reason: "budget" }), seq: 1, createdAt: new Date() });
  const d = await refresh(u.cookie, campaignId);
  assert.equal(d.endCode, "budget");
  assert.match(d.ended, /预算已用完/);
  const list = await call(campaignsGET, "GET", "/api/autopilot/campaigns", { cookie: u.cookie });
  const card = (list.json.campaigns as { id: string; summary: { note: string } }[]).find((c) => c.id === campaignId)!;
  assert.match(card.summary.note, /预算已用完/);
  const top = await call(actionsPOST, "POST", `/api/autopilot/campaigns/${campaignId}/actions`, { cookie: u.cookie, params: { id: campaignId }, body: { action: "top_up", budgetValue: 100 } });
  assert.equal(top.status, 200, JSON.stringify(top.json));
  assert.equal((await t.campaigns.get(campaignId))?.status, "running");
});

test("旧任务被手动停止过（只有 stopped 事件）也能追加，追加后接着跑（0051 起）", async () => {
  const { u, t, campaignId } = await seed();
  await t.campaigns.update(campaignId, { status: "done", pauseReason: "", creditsSpent: 200 });
  await t.campaignEvents.insert({ id: crypto.randomUUID(), campaignId, type: "stopped", payload: "{}", seq: 1, createdAt: new Date() });
  const d = await refresh(u.cookie, campaignId);
  assert.equal(d.endCode, "stopped");
  const top = await call(actionsPOST, "POST", `/api/autopilot/campaigns/${campaignId}/actions`, { cookie: u.cookie, params: { id: campaignId }, body: { action: "top_up", budgetValue: 100 } });
  assert.equal(top.status, 200);
  assert.equal((await t.campaigns.get(campaignId))!.status, "running");
});

test("自动更新要用的字段：详情带任务状态、合格线，每条线索带进入任务的时间", async () => {
  const { u, campaignId } = await seed();
  const d = (await refresh(u.cookie, campaignId)) as unknown as {
    status: string;
    settings: { scoreThreshold: number };
    leads: { id: string; foundAt?: string }[];
  };
  assert.equal(d.status, "paused");
  assert.equal(typeof d.settings.scoreThreshold, "number");
  assert.ok(d.leads.length > 0);
  for (const l of d.leads) assert.ok(l.foundAt && !Number.isNaN(Date.parse(l.foundAt)), "每条线索都要有 foundAt");
});

test("“今日积分”按积分算：今天写了 1 封信 = 1 × 每封积分，不是 1", async () => {
  const { u, campaignId } = await seed();
  const { addEvent } = await import("../lib/autopilot/events");
  const { CREDIT_PER_LEAD } = await import("../lib/autopilot/budget");
  await addEvent(u.id, campaignId, "lead_drafted", { leadId: "x", company: "X", email: "x@x.example" });
  const d = (await refresh(u.cookie, campaignId)) as unknown as { credits: { creditsToday: number } };
  assert.equal(d.credits.creditsToday, CREDIT_PER_LEAD);
});

test("合格没写信的按原因拆开：在补邮箱、查不到邮箱、排队等写", async () => {
  const { u, t, campaignId } = await seed();
  for (const [name, email, status] of [["No Mail Co", "", "need_contact"], ["Stuck Co", "buyer@stuck.example", "drafted"], ["Dead End Co", "", "no_email"]] as const) {
    const cid = crypto.randomUUID();
    await t.customers.insert({ id: cid, companyName: name, email, country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
    await t.campaignJobs.insert({ id: crypto.randomUUID(), campaignId, customerId: cid, status, emailId: "", qualified: true, score: 80, reason: "", createdAt: new Date() });
  }
  const d = (await refresh(u.cookie, campaignId)) as unknown as {
    stats: { qualified: number; unwritten: { total: number; pending: number; closed: number; finding_email: number; no_email: number; waiting: number } };
    leads: { companyName: string; progress: string }[];
  };
  assert.equal(d.stats.unwritten.total, 3);
  assert.equal(d.stats.unwritten.pending, 2, "在补邮箱 + 排队等写");
  assert.equal(d.stats.unwritten.closed, 1, "查不到邮箱的已结束");
  assert.equal(d.stats.unwritten.finding_email, 1);
  assert.equal(d.stats.unwritten.no_email, 1);
  assert.equal(d.stats.unwritten.waiting, 1);
  assert.equal(d.leads.find((l) => l.companyName === "Dead End Co")?.progress, "问题邮件 · 缺少收件邮箱");
  assert.equal(d.leads.find((l) => l.companyName === "No Mail Co")?.progress, "问题邮件 · 缺少收件邮箱");
  assert.equal(d.leads.find((l) => l.companyName === "Stuck Co")?.progress, "合格·待写信");
});

test("手动停止的任务可以继续：继续后回到运行中，线索都在", async () => {
  const { u, campaignId } = await seed();
  const act = (body: Record<string, unknown>) => call(actionsPOST, "POST", `/api/autopilot/campaigns/${campaignId}/actions`, { cookie: u.cookie, params: { id: campaignId }, body });
  assert.equal((await act({ action: "resume" })).status, 200, "暂停中的任务先继续");
  assert.equal((await act({ action: "stop" })).status, 200);
  const stopped = (await refresh(u.cookie, campaignId)) as unknown as { status: string; endCode: string; leads: unknown[] };
  assert.equal(stopped.status, "done");
  assert.equal(stopped.endCode, "stopped");
  const r = await act({ action: "resume" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const back = (await refresh(u.cookie, campaignId)) as unknown as { status: string; leads: unknown[]; endCode: string | null };
  assert.equal(back.status, "running");
  assert.equal(back.leads.length, stopped.leads.length);
});

test("预算用完结束的任务不能直接继续，要追加预算", async () => {
  const { u, t, campaignId } = await seed();
  await t.campaigns.update(campaignId, { status: "done", pauseReason: "done:budget", creditsSpent: 200 });
  const r = await call(actionsPOST, "POST", `/api/autopilot/campaigns/${campaignId}/actions`, { cookie: u.cookie, params: { id: campaignId }, body: { action: "resume" } });
  assert.equal(r.status, 409);
});

test("复现：追加预算后先写完已合格的，预算只够写它们时这一轮不去找新公司", async () => {
  const { t, campaignId } = await seed();
  const { backlogFor } = await import("../lib/autopilot/tick");
  const { resolveBudget } = await import("../lib/autopilot/budget");
  const c = (await t.campaigns.get(campaignId))!;
  await t.campaigns.update(campaignId, { creditsSpent: 170 }); // 预算 200，还能写 3 封
  const live = (await t.campaigns.get(campaignId))!;
  const me = await t.me();
  const empty = await backlogFor(live, me, resolveBudget(live));
  assert.equal(empty.lettersLeft, 3);
  assert.equal(empty.prospect, true, "没有积压：照常找新公司");
  for (const n of [1, 2, 3]) {
    const cid = crypto.randomUUID();
    await t.customers.insert({ id: cid, companyName: `Backlog ${n}`, email: `b${n}@backlog.example`, country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
    await t.campaignJobs.insert({ id: crypto.randomUUID(), campaignId, customerId: cid, status: "writing", emailId: "", qualified: true, score: 85, reason: "", createdAt: new Date() });
  }
  const full = await backlogFor(live, me, resolveBudget(live));
  assert.equal(full.waiting, 3);
  assert.equal(full.prospect, false, "3 封预算正好写已合格的 3 家：先写完，不找新公司");
  assert.equal(full.contact, false);
  void c;
});

test("7 词标题被质检硬拦，不能靠 override 放行", () => {
  const review = reviewOutreachEmail({
    subjects: ["Bedding Options for Saudi Hotels", "A Hotel Bedding Range for Al Noor", "Bed Linens and Duvet Inserts"],
    body: goodBody,
    seller: { name: seller, products: ["bed linens", "duvet inserts", "pillows"] },
    lead: { company: "Al Noor Hospitality Supply", country: "Saudi Arabia", business: "Saudi hotel customers bedding assortment" },
  });
  assert.ok(review.hard_reasons.some((r) => r.includes("标题 2")), JSON.stringify(review.hard_reasons));
  assert.equal(review.confirmable, false);
});
