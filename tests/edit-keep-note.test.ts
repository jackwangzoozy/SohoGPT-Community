import {seedVerifiedContact} from "./verified-contact-fixture";
/**
 * 0059 复现与补验：
 * - 邮件管理里编辑草稿（compose 新建 + 撤销旧的）丢了个性化说明、任务、品牌（0057 只修了待确认的 revise）
 * - 第 10 条：阿拉伯文公司名写出来的新信，问候不带阿拉伯文
 * - 第 11 条：预算只够写已合格的，这一轮提示“先写完”、不找新公司
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { POST } from "../app/api/emails/route";
import { POST as customerPost } from "../app/api/customers/route";
import { outboundBody, PERSONALIZATION_MARK, splitPersonalization, writePersonalized } from "../lib/write-email";
import { smtpDelivery, sendEmailNow } from "../lib/mail";
import { runCampaigns } from "../lib/autopilot/tick";
import { tenant } from "../lib/tenancy";
import { call, createTestBrand, createTestMailbox, createUser, schema, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

const letter = "Dear AlSultan team,\n\nYour Jeddah stores sell bedding and towels.\n\nWould a sample help?";
const note = "使用了客户在吉达开展零售业务；未提供我方成立年份。";
const signature = "Test Brand Sales";

async function seedDraft() {
  const u = await createUser();
  const t = tenant(u.id);
  const companyId = await createTestBrand(u, signature);
  const k = crypto.randomUUID().slice(0, 8);
  const ids = { box: await createTestMailbox(u, companyId), cust: `cust-${k}`, old: `old-${k}`, job: `job-${k}`, companyId };
  await t.customers.insert({ id: ids.cust, companyName: "مفارش السلطان", email: "care@alsultan.test", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.emails.insert({
    id: ids.old, smtpId: ids.box, to: "care@alsultan.test", subject: "Bedding", text: `${letter}${PERSONALIZATION_MARK}${note}`, status: "draft",
    origin: "chat", campaignId: "camp", companyId, personalization: note, styleVersion: "v2", createdAt: new Date(),
  });
  await t.campaignJobs.insert({ id: ids.job, campaignId: "camp", customerId: ids.cust, status: "drafted", emailId: ids.old, qualified: true, score: 86, reason: "", createdAt: new Date() });
  return { u, t, ids };
}

test("复现：邮件管理里改一个词保存，新草稿保留个性化说明、任务、品牌，旧草稿撤销，任务行指向新草稿", async (ctx) => {
  const { u, t, ids } = await seedDraft();
  const edited = letter.replace("Would a sample help?", "Could I send a sample set?");
  // 和 MailPanel 发的请求一样：编辑框里只有正文
  const r = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "compose", to: "care@alsultan.test", subject: "Bedding", text: edited, smtpId: ids.box, replaces: ids.old } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const id = String(r.json.id);
  const fresh = (await t.emails.get(id))!;
  assert.equal(splitPersonalization(fresh.text).body, `${edited}\n\n${signature}`, "英文正文更新并附上公司签名");
  assert.equal(splitPersonalization(fresh.text).note, note, "说明还在");
  assert.equal(fresh.campaignId, "camp");
  assert.equal(fresh.companyId, ids.companyId);
  assert.equal(fresh.origin, "chat");
  assert.equal(fresh.styleVersion, "v2");
  assert.equal((await t.emails.get(ids.old))!.status, "cancelled");
  assert.equal((await t.campaignJobs.get(ids.job))!.emailId, id);

  // 客户收到的正文里没有说明
  const confirmed = await call(customerPost, "POST", "/api/customers", { cookie: u.cookie, body: {
    action: "confirm_email", id: ids.cust, email: fresh.to,
    reviewNote: "官网业务联系页确认该客服邮箱可转交采购合作请求", sourceUrl: "https://alsultan.test/contact",
  } });
  assert.equal(confirmed.status, 200);
  await seedVerifiedContact(ctx,u,fresh.to,ids.cust);
  await t.emails.update(id,{manualApprovedAt:new Date()});
  const original = smtpDelivery.open;
  let sent = "";
  smtpDelivery.open = async () => ({ async sendMail(m) { sent = m.text; return { accepted: [m.to], messageId: "mid" }; }, close() {} });
  try {
    await sendEmailNow(u.id, id);
  } finally {
    smtpDelivery.open = original;
  }
  assert.equal(sent, `${edited}\n\n${signature}`);
  assert.doesNotMatch(sent, /个性化说明|\p{Script=Han}/u);
});

test("待确认里编辑（revise）同样保留说明、客户收到的没有说明", async () => {
  const { u, t, ids } = await seedDraft();
  const edited = letter.replace("Would a sample help?", "May I post a sample set?");
  const r = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "revise", id: ids.old, subject: "Bedding", text: edited } });
  assert.equal(r.status, 200);
  const saved = (await t.emails.get(ids.old))!.text;
  assert.equal(splitPersonalization(saved).note, note);
  assert.equal(outboundBody(saved), `${edited}\n\n${signature}`);
});

test("不是替换旧草稿的普通新建照旧；替换别人的或不存在的草稿被拒", async () => {
  const { u, ids } = await seedDraft();
  const plain = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "compose", to: "x@y.test", subject: "Hi", text: "Hello there." } });
  assert.equal(plain.status, 200);
  const other = await createUser();
  const stolen = await call(POST, "POST", "/api/emails", { cookie: other.cookie, body: { action: "compose", to: "x@y.test", subject: "Hi", text: "Hello.", replaces: ids.old } });
  assert.equal(stolen.status, 404, "别的账号拿不到这封草稿的说明");
});

test("第 10 条补验：模型照着阿拉伯文公司名写问候，存下来的信问候是 Dear team,，正文没有阿拉伯文", async () => {
  const out = await writePersonalized(
    {
      company: { name: "HEMU", product: "cotton bedding sets, towels, bathrobes", advantage: "", description: "", website: "https://www.hemulinen.test", signature: "Lance" },
      lead: { companyName: "مفارش السلطان", country: "沙特", website: "", email: "care@alsultan.test" },
      research: { business: "bedding, towels and bathrobes retail in Jeddah", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "partial" as const },
    },
    {
      complete: async () =>
        JSON.stringify({
          subjects: ["Cotton bedding samples for AlSultan", "Towels for your Jeddah stores", "Bathrobes for AlSultan"],
          body: "Dear مفارش السلطان team,\n\nYour Jeddah stores sell bedding, towels and bathrobes.\n\nHEMU makes cotton bedding sets, towels and bathrobes.\n\nWhere could we send a sample set?",
          personalization: "用了吉达零售。",
          closing: "Happy to chat on WhatsApp. If this isn’t a fit, just let me know.",
        }),
    },
  );
  assert.equal(out.degraded, false);
  assert.match(out.body, /^Dear team,\n\n/);
  assert.doesNotMatch(out.body, /\p{Script=Arabic}/u);
});

test("第 11 条补验：预算只够写已合格的 1 家，这一轮提示“先写完”，不新增公司", async () => {
  const u = await createUser(1000);
  const t = tenant(u.id);
  await t.companies.insert({ id: "co1", name: "HEMU", product: "bed linens", advantage: "", description: "", website: "", signature: "Lance", createdAt: new Date() });
  await t.campaigns.insert({
    id: "camp11", status: "running", countries: JSON.stringify(["沙特"]), buyerTypes: JSON.stringify(["分销商"]), keywords: "bed linens", excluded: "",
    budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, creditsSpent: 190, pace: "balanced", automation: "draft_only", smtpId: "",
    dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId: "co1",
  });
  await t.customers.insert({ id: "q1", companyName: "Qualified Waiting Co", email: "buyer@waiting.test", country: "Saudi Arabia", notes: "bed linen distributor", stage: "新线索", website: "", updatedAt: new Date() });
  await t.campaignJobs.insert({ id: "j1", campaignId: "camp11", customerId: "q1", status: "writing", emailId: "", qualified: true, score: 86, reason: "", createdAt: new Date() });
  const before = (await t.customers.list({ limit: 100 })).length;
  await runCampaigns(new Date("2026-10-21T08:00:00Z"), async () => "{}");
  const events = await t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, "camp11"), limit: 100 });
  const hint = events.find((e) => e.type === "waiting" && e.payload.includes("先写完"));
  assert.ok(hint, events.map((e) => `${e.type}:${e.payload}`).join("\n"));
  assert.match(hint!.payload, /预算只够写已合格的 1 家，先写完它们，暂不找新公司/);
  assert.equal((await t.customers.list({ limit: 100 })).length, before, "这一轮没有新增公司");
});
