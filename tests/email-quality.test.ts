import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { POST } from "../app/api/emails/route";
import { QUALITY_RULE_VERSION, englishWords, reviewOutreachEmail } from "../lib/email-quality";
import { STYLE_VERSION } from "../lib/write-email";
import { schema } from "../lib/db";
import { tenant } from "../lib/tenancy";
import { eq } from "drizzle-orm";
import { call, createUser, setupDb, teardownDb } from "./helpers";

const seller = { name: "Guangdong Hemu Textile Co., Ltd.", products: ["bed linens", "duvet inserts", "pillows"] };
const lead = { company: "Al Noor Hospitality Supply", country: "Saudi Arabia", business: "Saudi hotel customers bedding assortment" };
const subjects = ["Bedding Options for Saudi Hotels", "A Bedding Range for Al Noor", "Bed Linens and Duvet Inserts"];
const goodBody = `For Al Noor’s Saudi hotel customers, a consolidated bedding range could simplify assortment planning.

We offer bed linens, duvet inserts, and pillows.

Would you like a product list?

Sales Team
Guangdong Hemu Textile Co., Ltd.`;

before(setupDb);
after(teardownDb);

test("合格示例信达到 80 并可确认，编造直接 0 分", () => {
  const good = reviewOutreachEmail({ subjects, body: goodBody, seller, lead });
  assert.deepEqual(good.word_counts, { subject_lines: [5, 6, 5], body: 28 });
  assert.equal(good.final_score, 100);
  assert.equal(good.veto, false);
  assert.equal(good.confirmable, true);
  assert.equal(good.status, "可进入草稿确认");

  const titles = reviewOutreachEmail({
    subjects: [
      "Discover Our Complete Hotel Bedding Collection for Your Saudi Distribution Business",
      "Hotel Bedding for Saudi Distributors",
      "Hotel Bedding for Saudi Distributors",
    ],
    body: goodBody,
    seller,
    lead,
  });
  assert.equal(titles.items[0]?.score, 6);
  assert.equal(titles.confirmable, false);
  assert.equal(englishWords(titles.hard_reasons.join(" ")).length > 0, true);

  const para =
    "For your hotel bedding customers in Saudi Arabia, we would like to introduce our product range. Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, pillows, towels, bathrobes, and mattress protectors. We know that selecting products for several hotel needs can take time, so we have put together this short introduction for your review. Our bed linens can sit alongside duvet inserts and pillows when you consider a bedding assortment. Towels and bathrobes are also part of the range if your current category plans include bathroom textiles. If these categories match what your customers request, we can share a product list for you to review with your team. Please let us know whether a product list would be useful for your next discussion.";
  assert.equal(englishWords(para).length, 124);
  const long = reviewOutreachEmail({ subjects, body: `${para}\n\nSales Team\n${seller.name}`, seller, lead });
  assert.equal(long.word_counts.body, 124);
  // 写作标准 v2：超过 120 词要重写（以前 150 词以内都不扣）
  assert.equal(long.items[1]?.score, 0);
  assert.equal(long.hard_reasons.some((r) => r.includes("词")), true);

  const greet = reviewOutreachEmail({
    subjects,
    body: `I hope you are doing well. Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows.\n\nSales Team\n${seller.name}`,
    seller,
    lead,
  });
  assert.equal(greet.items[2]?.score, 5);

  const fake = reviewOutreachEmail({
    subjects,
    body: `For Al Noor Hospitality Supply’s Saudi hotel customers, a bedding range could simplify planning.\n\nOur OEKO-TEX certified bedding has helped 200 hotel clients cut purchasing costs by 30%. Prices start at $2 per set.\n\nWould you like a product list?\n\nSales Team\n${seller.name}`,
    seller,
    lead,
  });
  assert.equal(fake.veto, true);
  assert.equal(fake.final_score, 0);
  assert.equal(fake.confirmable, false);
  assert.equal(fake.status, "不合格");

  const pending = reviewOutreachEmail({ subjects, body: goodBody, seller, lead, batchCompleted: false });
  assert.equal(pending.status, "待批次评审");
  assert.equal(pending.confirmable, false);

  const copied = reviewOutreachEmail({
    subjects,
    body: goodBody,
    seller,
    lead,
    peers: [{ id: "B", subjects: ["Other bedding note", "Second title here", "Third title here"], body: goodBody }],
  });
  // v2.1：结构项 20 拆成「结构 12 + ③对口 8」，同批差异化挪到第 7 项（下标 6）
  assert.ok(copied.items[6]!.score < 15);
  assert.equal(copied.confirmable, false);
});

test("确认草稿前必须通过质量线，驳回和改稿都不能直接发出", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.companies.insert({
    id: crypto.randomUUID(),
    name: seller.name,
    product: "bed linens, duvet inserts, pillows",
    advantage: "",
    description: "",
    website: "https://www.client039.test",
    signature: "",
    createdAt: new Date(),
  });
  await t.customers.insert({
    id: crypto.randomUUID(),
    companyName: lead.company,
    email: "buyer@alnoor.example",
    country: "Saudi Arabia",
    notes: lead.business,
    stage: "新线索",
    updatedAt: new Date(),
  });
  const saved = await call(POST, "POST", "/api/emails", {
    cookie: u.cookie,
    body: { action: "compose", to: "buyer@alnoor.example", subject: subjects[0], subjects: subjects.slice(1), text: goodBody },
  });
  assert.equal(saved.status, 200);
  const id = String(saved.json.id);
  const queued = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "queue", id, confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() } });
  assert.equal(queued.status, 200, JSON.stringify(queued.json));
  assert.equal((await t.emails.get(id))?.status, "queued");
  assert.ok(((await t.emails.get(id))?.qualityScore ?? 0) >= 80);

  const early = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "send", id } });
  assert.equal(early.status, 400);

  const fake = await call(POST, "POST", "/api/emails", {
    cookie: u.cookie,
    body: {
      action: "compose",
      to: "buyer@alnoor.example",
      subject: subjects[0],
      subjects: subjects.slice(1),
      text: `For Al Noor Hospitality Supply’s Saudi hotel customers, a bedding range could simplify planning.\n\nOur OEKO-TEX certified bedding has helped 200 hotel clients cut purchasing costs by 30%. Prices start at $2 per set.\n\nWould you like a product list?\n\nSales Team\n${seller.name}`,
    },
  });
  const fakeId = String(fake.json.id);
  const denied = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "queue", id: fakeId, confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() } });
  assert.equal(denied.status, 422);
  assert.equal((await t.emails.get(fakeId))?.status, "draft");
  assert.equal((await t.emails.get(fakeId))?.qualityScore, 0);
  // 手动确认：不再一律拦截，而是把问题列给用户，由用户决定
  assert.equal(denied.json.needsConfirm, true);
  assert.ok(Array.isArray(denied.json.issues) && (denied.json.issues as string[]).length > 0, JSON.stringify(denied.json));
  assert.match(String(denied.json.error), /确认仍要发送/);
  const forced = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "queue", id: fakeId, confirm: true, overrideQuality: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() } });
  assert.equal(forced.status, 200, JSON.stringify(forced.json));
  assert.equal((await t.emails.get(fakeId))?.status, "queued");
  assert.match((await t.emails.get(fakeId))?.qualityReport ?? "", /overriddenAt/);

  const rejected = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "reject", id: fakeId, category: "信息不准", reason: "编造认证" } });
  assert.equal(rejected.status, 200);
  assert.equal((await t.emails.get(fakeId))?.status, "rejected");
  const sendRejected = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "send", id: fakeId, confirm: true } });
  assert.notEqual(sendRejected.status, 200);

  await t.emails.update(id, { status: "queued" });
  const revised = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "revise", id, text: "Changed body before send.\n\nSales Team\n" + seller.name } });
  assert.equal(revised.status, 200);
  const after = await t.emails.get(id);
  assert.equal(after?.status, "draft");
  assert.equal(after?.qualityScore, null);
  // 上面那次 early 发送没有发件邮箱，被打回草稿箱并标成「被拦截」问题邮件（0049）；
  // 改稿不会清掉问题标记，所以这次直接发送被 409 挡住，必须走核对重排。
  const sendRevised = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "send", id } });
  assert.equal(sendRevised.status, 409);
  assert.equal(after?.deliveryIssue, "blocked");

  await t.suppressed.insert({ id: crypto.randomUUID(), email: "buyer@alnoor.example", createdAt: new Date() });
  const blocked = await call(POST, "POST", "/api/emails", {
    cookie: u.cookie,
    body: { action: "compose", to: "buyer@alnoor.example", subject: subjects[0], subjects: subjects.slice(1), text: goodBody },
  });
  const blockedQueue = await call(POST, "POST", "/api/emails", {
    cookie: u.cookie,
    body: { action: "queue", id: String(blocked.json.id), confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() },
  });
  assert.equal(blockedQueue.status, 400);
  assert.match(String(blockedQueue.json.error), /邮箱无效|禁止联系/);
  assert.equal((await t.emails.get(String(blocked.json.id)))?.status, "draft");
  assert.equal((await t.emails.list({ where: eq(schema.emails.status, "queued") })).length, 0);
});

test("0123 分词唯一：重音、型号、数字都算一个词（不再三套正则）", () => {
  assert.deepEqual(englishWords("café Müller PF-40 50%"), ["café", "Müller", "PF-40", "50"]);
  const body = `For Al Noor’s Saudi hotel customers, a PF-40 café note is ready. We supply linens. Would you like it?`;
  const review = reviewOutreachEmail({ subjects: ["Bedding for Saudi hotels", "A bedding range for Al Noor", "Hotel linens and pillows"], body: `${body}\n\nSales Team\nGuangdong Hemu Textile Co., Ltd.`, seller, lead });
  assert.equal(review.word_counts.body >= 15, true, "数字/型号被整段忽略会把字数压到不真实");
});

test("0123 质检：客户 12% 市场份额是客户观察，不因没有品牌证据被拦", () => {
  const body = `For Al Noor’s Saudi hotel customers, your 12% market share leaves room for a second SKU.\n\nWe supply bed linens and duvet inserts.\n\nWould you like a product list?\n\nSales Team\nGuangdong Hemu Textile Co., Ltd.`;
  const review = reviewOutreachEmail({
    subjects: ["Bedding for Saudi hotels", "A bedding range for Al Noor", "Hotel linens and pillows"],
    body,
    seller,
    lead,
    customerEvidence: "company profile: 12% market share in Saudi Arabia",
  });
  assert.equal(review.hard_reasons.some((r) => r.includes("12%")), false, JSON.stringify(review.hard_reasons));
});

test("0123 质检：本品牌 12% 退货率不能给「降本 12%」背书", () => {
  const body = `For Al Noor’s Saudi hotel customers, we cut landed cost by 12%.\n\nWe supply bed linens and duvet inserts.\n\nWould you like a product list?\n\nSales Team\nGuangdong Hemu Textile Co., Ltd.`;
  const review = reviewOutreachEmail({
    subjects: ["Bedding for Saudi hotels", "A bedding range for Al Noor", "Hotel linens and pillows"],
    body,
    seller,
    lead,
    facts: ["our return rate is 12% for 2025"],
  });
  assert.equal(review.hard_reasons.some((r) => r.includes("12%")), true, JSON.stringify(review.hard_reasons));
});

test("0123 规则版本：新口径：规则 v3.3、样式族仍是 v5（受 DB CHECK 限制）", () => {
  assert.equal(QUALITY_RULE_VERSION, "v3.3");
  assert.equal(STYLE_VERSION, "v5");
});

test("0123 批次接缝：真实证据结构/切入点边界/归属与邮箱用途", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const companyId = crypto.randomUUID();
  await t.companies.insert({ id: companyId, name: "Hemu", product: "hotel linen", advantage: "short runs", description: "", website: "", signature: "Sales Team\nHemu", createdAt: new Date() });
  const customerId = crypto.randomUUID();
  await t.customers.insert({ id: customerId, companyName: "Palace Hotel", email: "buyer@palace.test", altEmails: JSON.stringify(["purchasing@palace.test"]), country: "US", notes: "hotel linen", stage: "新线索", ownerCompanyId: companyId, updatedAt: new Date() });
  const { generateBatchFirstTouch } = await import("../lib/write-email");
  const { mockEmailFromMessages } = await import("../scripts/mock-email.mjs");
  let captured: any[] = [];
  const complete = (async (m: any[]) => { captured = m; return JSON.stringify(mockEmailFromMessages(m)); }) as never;
  const before = (await t.emails.list({})).length;
  const out = await generateBatchFirstTouch({
    userId: u.id, companyId, customerId, to: "purchasing@palace.test",
    cutpoint: "Palace Hotel buys hotel linen yearly and may need MOQ discussion",
    evidence: "Palace Hotel runs 120 rooms and buys linen twice a year",
    evidenceSources: [{ channel: "tavily", sourceUrl: "https://palace.test/about", excerpt: "Palace Hotel runs 120 rooms and buys linen twice a year" }],
  }, { complete });
  assert.ok(out, "应生成");
  assert.equal(out!.qualityReport.rule_version, "v3.3");
  assert.equal(out!.language, "en");
  assert.equal(out!.subjects.length, 3);
  assert.ok(out!.subjects.every((x) => englishWords(x).length <= 6));
  assert.equal(out!.customerEvidence!.sourceUrl, "https://palace.test/about");
  assert.ok(out!.signatureText!.includes("Hemu"));
  assert.equal(out!.subjectVariant, [0, 1, 2].includes(out!.subjectVariant) ? out!.subjectVariant : -1);
  // 切入点只能是 cutpointContext，不能进 focusAdvantage（品牌已核实优势）
  const prompt = captured.map((m) => String(m.content)).join("\n");
  assert.ok(prompt.includes("cutpointContext"), "切入点必须以候选方向出现");
  assert.equal(prompt.includes('"focusAdvantage"'), false, "切入点被当成了品牌优势");
  assert.equal((await t.emails.list({})).length, before);

  // 非候选邮箱、被排除用途、跨品牌，都必须拒绝
  const wrongTo = await generateBatchFirstTouch({ userId: u.id, companyId, customerId, to: "other@palace.test", cutpoint: "x", evidence: "y" }, { complete });
  assert.equal(wrongTo, null);
  const junk = await generateBatchFirstTouch({ userId: u.id, companyId, customerId, to: "privacy@palace.test", cutpoint: "x", evidence: "y" }, { complete });
  assert.equal(junk, null, "不是本客户候选邮箱");
});
