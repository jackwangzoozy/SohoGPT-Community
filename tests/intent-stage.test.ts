import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { classifyByRules, needsReply, reconcileAiIntent, stageForIntent } from "../lib/intent";
import { applyReplies } from "../lib/inbox";
import { markContactedOnSend } from "../lib/customers";
import { qualifyLead } from "../lib/qualify";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { schema } from "../lib/db";
import { tenant } from "../lib/tenancy";
import { createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

test("规则能分出询价、退订、自动回复和样品", () => {
  assert.equal(classifyByRules("Re: price", "Please send a quotation for 500 sets").intent, "询价");
  assert.equal(classifyByRules("Please unsubscribe", "Remove me from the list").intent, "退订");
  assert.equal(classifyByRules("Automatic reply", "I am out of office").intent, "自动回复");
  assert.equal(classifyByRules("sample", "Can you send a sample?").intent, "要样品");
  assert.equal(classifyByRules("sample", "Can you send a sample and a price?").intent, "询价");
  assert.equal(classifyByRules("hi", "Sounds good, let's talk about lead time").intent, "感兴趣");
  assert.equal(classifyByRules("catalog", "Please share the catalogue").intent, "要目录");
  assert.equal(classifyByRules("no", "Not interested, thanks").intent, "拒绝");
  assert.equal(classifyByRules("later", "Not now, maybe next quarter").intent, "暂不需要");
  assert.equal(classifyByRules("hi", "Sounds good, let's talk").intent, "感兴趣");
  assert.equal(classifyByRules("hello", "ok").intent, "其他");
  assert.equal(needsReply("其他"), false);
  assert.equal(needsReply("询价"), true);
  assert.equal(reconcileAiIntent("询价", "hi", "Sounds good, let's talk about lead time"), "感兴趣");
  assert.equal(reconcileAiIntent("要样品", "sample", "Please send a sample and your price list"), "询价");
});

test("意图映射：询价升级，拒绝失败，报价中和成交不降级", () => {
  assert.deepEqual(stageForIntent("已联系", "询价"), { stage: "报价中", suppress: false });
  assert.deepEqual(stageForIntent("新线索", "感兴趣"), { stage: "跟进中", suppress: false });
  assert.deepEqual(stageForIntent("跟进中", "拒绝"), { stage: "失败", suppress: true });
  assert.deepEqual(stageForIntent("已联系", "退订"), { stage: "失败", suppress: true });
  assert.deepEqual(stageForIntent("报价中", "拒绝"), { stage: "报价中", suppress: true });
  assert.deepEqual(stageForIntent("成交", "退订"), { stage: "成交", suppress: true });
  assert.deepEqual(stageForIntent("报价中", "感兴趣"), { stage: "报价中", suppress: false });
  assert.deepEqual(stageForIntent("跟进中", "自动回复"), { stage: "跟进中", suppress: false });
  assert.deepEqual(stageForIntent("失败", "询价"), { stage: "报价中", suppress: false });
});

test("回复意图写入客户事件和邮件，拒绝进入禁止联系", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const id = crypto.randomUUID();
  const mailId = crypto.randomUUID();
  await t.customers.insert({ id, companyName: "Acme", email: "buyer@acme.test", stage: "已联系", updatedAt: new Date() });
  await t.emails.insert({
    id: mailId,
    to: "me@client099.test",
    from: "buyer@acme.test",
    subject: "price?",
    text: "Please quote 200 sets",
    status: "received",
    createdAt: new Date(),
  });
  const moved = await applyReplies(u.id, [{ from: "buyer@acme.test", subject: "price?", text: "Please quote 200 sets", emailId: mailId }]);
  assert.equal(moved[0]?.intent, "询价");
  assert.equal((await t.customers.get(id))?.stage, "报价中");
  assert.equal((await t.emails.get(mailId))?.replyIntent, "询价");
  const events = await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, id) });
  assert.ok(events.some((e) => e.type === "reply_intent"));

  await t.customers.update(id, { stage: "跟进中" });
  await applyReplies(u.id, [{ from: "buyer@acme.test", subject: "stop", text: "Please unsubscribe", intent: "退订" }]);
  assert.equal((await t.customers.get(id))?.stage, "失败");
  assert.equal(await t.suppressed.count(eq(schema.suppressed.email, "buyer@acme.test")), 1);

  const won = crypto.randomUUID();
  await t.customers.insert({ id: won, companyName: "Won", email: "won@acme.test", stage: "成交", updatedAt: new Date() });
  await applyReplies(u.id, [{ from: "won@acme.test", text: "not interested", intent: "拒绝" }]);
  assert.equal((await t.customers.get(won))?.stage, "成交");
});

test("真正发出后新线索变为已联系，报价中不降级", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const fresh = crypto.randomUUID();
  const quoted = crypto.randomUUID();
  await t.customers.insert({ id: fresh, companyName: "New", email: "new@buyer.test", stage: "新线索", updatedAt: new Date() });
  await t.customers.insert({ id: quoted, companyName: "Quoted", email: "quoted@buyer.test", stage: "报价中", updatedAt: new Date() });
  assert.deepEqual(await markContactedOnSend(u.id, "new@buyer.test", { managed: true }), [fresh]);
  assert.equal((await t.customers.get(fresh))?.stage, "已联系");
  assert.equal((await t.customers.get(fresh))?.managed, true);
  assert.deepEqual(await markContactedOnSend(u.id, "quoted@buyer.test"), []);
  assert.equal((await t.customers.get(quoted))?.stage, "报价中");
  assert.ok((await t.customers.get(quoted))?.lastContactAt);
});

test("竞争对手不合格并留下资格字段，合格线索记分", async () => {
  const rival = qualifyLead({ companyName: "Rival Mill", notes: "我们是竞争对手", fitScore: 80, fitReasons: ["高分"] });
  assert.equal(rival.qualified, false);
  assert.match(rival.reason, /竞争对手/);
  const oldBar = qualifyLead({ companyName: "Hotel", business: "hotel linen", email: "buyer@hotel.test", fitScore: 72, fitReasons: ["产品词命中"] });
  assert.equal(oldBar.qualified, false);
  assert.equal(oldBar.low, true);
  assert.match(oldBar.reason, /^低分/);
  const ok = qualifyLead({
    companyName: "Hotel",
    product: "hotel linen",
    business: "hotel linen for 200 rooms, documented purchasing need for the palace program",
    email: "buyer@hotel.test",
  });
  assert.equal(ok.qualified, true);
  assert.ok((ok.score ?? 0) >= 80);

  const u = await createUser();
  const t = tenant(u.id);
  const companyId = crypto.randomUUID();
  await t.companies.insert({
    id: companyId,
    name: "禾木",
    product: "hotel linen",
    advantage: "short runs",
    description: "",
    website: "",
    signature: "",
    createdAt: new Date(),
  });
  const leadId = crypto.randomUUID();
  const camp = crypto.randomUUID();
  await t.customers.insert({
    id: leadId,
    companyName: "Rival Mill",
    email: "rival@mill.test",
    country: "德国",
    notes: "竞争对手，也做 hotel linen",
    stage: "新线索",
    website: "https://rival.test",
    updatedAt: new Date(),
  });
  await t.campaigns.insert({
    id: camp,
    status: "running",
    countries: JSON.stringify(["德国"]),
    buyerTypes: JSON.stringify(["进口商"]),
    budgetMode: "fixed_credits",
    budgetValue: 10,
    pace: "balanced",
    automation: "full",
    smtpId: "",
    dailyCap: 20,
    createdAt: new Date(),
    autonomy: "send",
    companyId,
  });
  const draft = await draftPersonalized(u.id, leadId, camp, "autopilot");
  assert.equal(draft?.skipped, true);
  assert.equal(draft?.qualified, false);
  assert.equal(draft?.id, "");
  const job = await t.campaignJobs.find(eq(schema.campaignJobs.customerId, leadId));
  assert.equal(job?.qualified, false);
  assert.match(job?.reason ?? "", /竞争对手/);
  assert.equal((await t.emails.list({ where: eq(schema.emails.to, "rival@mill.test") })).length, 0);
  assert.equal((await t.customers.get(leadId))?.qualified, false);
});
