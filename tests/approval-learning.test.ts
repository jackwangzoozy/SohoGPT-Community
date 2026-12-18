import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb, createUser, createTestBrand, call } from "./helpers";
import { tenant } from "../lib/tenancy";
import * as emailsRoute from "../app/api/emails/route";
import * as campaignsRoute from "../app/api/autopilot/campaigns/route";
import * as preflightRoute from "../app/api/autopilot/preflight/route";
import { lessonPrompt, parseRejectReason, summarizeRejections, writingLessons } from "../lib/writing-lessons";
import { formatRejectReason } from "../lib/reject-reasons";
import { assembleWriteMessages } from "../lib/write-email";
import { estimateOutput } from "../lib/autopilot/budget";
import { plainRoundSummary, reasonBucket } from "../lib/autopilot/collect";

before(setupDb);
after(teardownDb);

test("退回原因：分类 + 备注，汇总后变成写信要求", () => {
  assert.equal(formatRejectReason("信息不准", "  不要写 48 小时报价 "), "信息不准：不要写 48 小时报价");
  assert.equal(formatRejectReason("乱写"), "其他");
  assert.deepEqual(parseRejectReason("太长"), { category: "太长", note: "" });
  assert.deepEqual(parseRejectReason("开头太套路"), { category: "其他", note: "开头太套路" });
  assert.deepEqual(parseRejectReason("已退回"), { category: "其他", note: "" });

  const summary = summarizeRejections(["信息不准：不要写 48 小时报价", "信息不准", "太长", "已退回", "不是目标客户：是同行"]);
  assert.equal(summary[0]?.category, "信息不准");
  assert.equal(summary[0]?.count, 2);
  assert.ok(!summary.some((s) => s.category === "其他"), "没备注的“其他”不算偏好");
  const lines = lessonPrompt(summary);
  assert.ok(lines.some((l) => /档案和背调证据/.test(l)));
  assert.ok(lines.some((l) => /不要写 48 小时报价/.test(l)));
  assert.ok(lines.some((l) => /90 到 110/.test(l)));
  assert.ok(!lines.some((l) => /是同行/.test(l)), "不是目标客户的备注不改写法");

  const msgs = assembleWriteMessages({
    company: { name: "W", product: "towels", advantage: "since 1998", description: "", website: "", signature: "" },
    lead: { companyName: "Buyer", country: "沙特", website: "", email: "a@b.sa" },
    research: { evidence: [], gaps: [], business: "" } as never,
    lessons: lines,
  });
  assert.match(String(msgs[0]?.content), /退回过之前的信/);
  assert.match(String(msgs[0]?.content), /不要写 48 小时报价/);
});

test("审信退回：存分类，后续写信能读到；“不是目标客户”把客户标为不合格", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const now = new Date();
  await t.customers.insert({ id: "cu1", companyName: "Rival Mill", email: "x@client084.test", country: "沙特", notes: "", website: "", phone: "", stage: "新线索", source: "manual", updatedAt: now, qualified: true });
  for (const id of ["m1", "m2", "m3"]) {
    await t.emails.insert({ id, smtpId: "", to: `${id}@buyer.sa`, subject: "s", text: "t", status: "draft", createdAt: now, companyId: "co1", origin: "autopilot" });
  }
  await t.campaigns.insert({ id: "cp1", status: "running", countries: "[]", buyerTypes: "[]", keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 100, pace: "balanced", automation: "draft_only", smtpId: "", smtpIds: "[]", dailyCap: 20, createdAt: now, companyId: "co1", excludeDomains: "[]", autonomy: "draft", channels: "[]" });
  await t.campaignJobs.insert({ id: "j1", campaignId: "cp1", customerId: "cu1", emailId: "m2", status: "drafted", qualified: true, createdAt: now } as never);

  const r1 = await call(emailsRoute.POST, "POST", "/api/emails", { cookie: user.cookie, body: { action: "reject", id: "m1", category: "信息不准", reason: "不要写 48 小时报价" } });
  assert.equal(r1.status, 200);
  assert.equal((await t.emails.get("m1"))?.error, "信息不准：不要写 48 小时报价");
  const legacy = await call(emailsRoute.POST, "POST", "/api/emails", { cookie: user.cookie, body: { action: "reject", id: "m3", reason: "开头太套路" } });
  assert.equal(legacy.status, 200);
  assert.equal((await t.emails.get("m3"))?.error, "其他：开头太套路", "只给原因的老调用也存成同一格式");
  const bad = await call(emailsRoute.POST, "POST", "/api/emails", { cookie: user.cookie, body: { action: "reject", id: "m2", category: "随便" } });
  assert.equal(bad.status, 400);
  const r2 = await call(emailsRoute.POST, "POST", "/api/emails", { cookie: user.cookie, body: { action: "reject", id: "m2", category: "不是目标客户" } });
  assert.equal(r2.status, 200);
  assert.equal((await t.customers.get("cu1"))?.qualified, false);
  assert.equal((await t.campaignJobs.get("j1"))?.qualified, false);

  const lessons = await writingLessons(t, "co1");
  assert.deepEqual(lessons.map((l) => l.category).sort(), ["不是目标客户", "信息不准", "其他"].sort());
  assert.equal((await writingLessons(t, "other-brand")).length, 0, "别的品牌不受影响");
});

test("全自动发信：确认满 10 封才解锁", async () => {
  const user = await createUser(5000);
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  await t.smtpAccounts.insert({ id: "box1", companyIds: JSON.stringify([companyId]), email: "me@163.com", host: "smtp.163.com", port: 465, secure: true, user: "me@163.com", secretEnv: "", createdAt: new Date() } as never);
  const body = { companyId, countries: ["沙特"], buyerTypes: ["分销商"], budgetMode: "fixed_credits", budgetValue: 200, autonomy: "send", smtpId: "box1" };
  const locked = await call(campaignsRoute.POST, "POST", "/api/autopilot/campaigns", { cookie: user.cookie, body });
  assert.equal(locked.status, 403);
  assert.equal(locked.json.code, "autosend_locked");
  assert.match(String(locked.json.error), /确认满 10 封/);

  const pre = await call(preflightRoute.GET, "GET", "/api/autopilot/preflight", { cookie: user.cookie, query: { countries: "沙特", buyerTypes: "分销商", autonomy: "send", smtpId: "box1", budgetValue: "200" } });
  assert.equal(pre.json.ready, false);
  assert.equal((pre.json.autoSend as { have: number }).have, 0);
  assert.equal((pre.json.output as { letters: number }).letters, 20, "200 积分 = 20 封");

  const draft = await call(campaignsRoute.POST, "POST", "/api/autopilot/campaigns", { cookie: user.cookie, body: { ...body, autonomy: "draft" } });
  assert.equal(draft.status, 200);

  for (let i = 0; i < 10; i++) {
    await t.emails.insert({ id: `s${i}`, smtpId: "box1", to: `b${i}@x.sa`, subject: "s", text: "t", status: i % 2 ? "sent" : "queued", createdAt: new Date(), origin: "autopilot" });
  }
  const ok = await call(campaignsRoute.POST, "POST", "/api/autopilot/campaigns", { cookie: user.cookie, body });
  assert.equal(ok.status, 200);
});

test("启动前估算：信数按积分算准，背调家数和用时按历史或经验值", () => {
  const d = estimateOutput({ projectedCredits: 500, pace: "sprint", dailyCapCredits: 0 });
  assert.equal(d.letters, 50);
  assert.equal(d.basis, "default");
  assert.ok(d.companies[0] < 91 && d.companies[1] > 91);
  assert.equal(d.days, 1);
  const h = estimateOutput({ projectedCredits: 500, pace: "balanced", dailyCapCredits: 200, history: { researched: 40, drafted: 20, hours: 0.5 } });
  assert.equal(h.basis, "history");
  assert.equal(h.yieldPct, 50);
  assert.equal(h.days, 3);
  assert.equal(estimateOutput({ projectedCredits: 5, pace: "sprint", dailyCapCredits: 0 }).letters, 0);
});

test("每轮小结用人话：淘汰原因带公司名，先看谁按分数排", () => {
  assert.equal(reasonBucket("竞争对手：自有织造产线"), "是同行工厂，不是买家");
  assert.equal(reasonBucket("官网无法核验"), "官网打不开，无法核实");
  const text = plainRoundSummary({
    country: "沙特",
    buyerType: "批发商",
    discovered: 12,
    duplicates: 3,
    queued: 0,
    credits: 30,
    outcomes: [
      { company: "A Co", score: 78, qualified: true, reason: "", wrote: true, needContact: false },
      { company: "B Co", score: 91, qualified: true, reason: "", wrote: true, needContact: false },
      { company: "C Co", score: 85, qualified: true, reason: "", wrote: true, needContact: false },
      { company: "D Co", score: 80, qualified: true, reason: "合格但暂无邮箱", wrote: false, needContact: true },
      { company: "RHT", score: 20, qualified: false, reason: "竞争对手：自产布草", wrote: false, needContact: false },
      { company: "Dead", score: 0, qualified: false, reason: "官网无法访问", wrote: false, needContact: false },
    ],
  });
  assert.match(text, /找到 12 家新公司（另有 3 家以前开发过，已跳过）/);
  assert.match(text, /背调 6 家，写好 3 封信/);
  assert.match(text, /1 家合格但还没找到邮箱，正在补：D Co/);
  assert.match(text, /同行工厂.*RHT/);
  assert.match(text, /官网打不开.*Dead/);
  assert.match(text, /建议先看：B Co（91 分）、C Co（85 分）、A Co（78 分）/);
  assert.match(text, /本轮用了 30 积分/);
});
