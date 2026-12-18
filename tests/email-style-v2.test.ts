import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { assembleWriteMessages, buildSignature, parseModelEmail, proseWords } from "../lib/write-email";
import { reviewOutreachEmail } from "../lib/email-quality";
import { brandProfileGaps } from "../lib/brand-gaps";
import { reviewStoredOutreach } from "../lib/send-gate";
import { tenant } from "../lib/tenancy";
import { createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

const research = { business: "boutique hotel group in Riyadh", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "partial" as const };
const seller = { name: "HEMU", products: ["bed linens", "duvet inserts", "pillows"], foundedYear: 2008 };
const lead = { company: "Al Noor Hotels", country: "Saudi Arabia", business: "boutique hotel group opening a new property in Riyadh" };
const subjects = ["Bedding for your new Riyadh hotel", "Bed linens for Al Noor", "Duvet inserts for new rooms"];
const v2Body = `Dear Al Noor Hotels team,

Congratulations on the new Riyadh property opening next spring.

HEMU has made bed linens, duvet inserts and pillows for hotels since 2008.

Would a short spec sheet for the new rooms help your team?

If this isn't relevant, just reply "no" and I won't follow up.

Lily Chen / Sales Manager / HEMU
linen.example.com · lily@linen.example.com · +86 138 0000 0000 (WhatsApp)`;

test("v2 提示词：带上成立年份和主打品类；没填就不出现，也叮嘱不要编年份", () => {
  const base = { name: "HEMU", product: "bedding", advantage: "", description: "", website: "linen.example.com", signature: "" };
  const lead0 = { companyName: "Al Noor Hotels", country: "沙特", website: "", email: "a@b.co" };
  const full = assembleWriteMessages({ company: { ...base, foundedYear: 2008, mainCategories: "bed linens, duvet inserts, pillows" }, lead: lead0, research });
  const user = JSON.parse(full[1]!.content);
  assert.equal(user.company.foundedYear, 2008);
  assert.equal(user.company.mainCategories, "bed linens, duvet inserts, pillows");
  // 长度区间只在「语言」那句里出现一次；连字符可能是 – 或 -
  assert.match(full[0]!.content, /20[ 到–-]30/);
  assert.match(full[0]!.content, /不放任何链接/);
  const bare = JSON.parse(assembleWriteMessages({ company: base, lead: lead0, research })[1]!.content);
  assert.equal("foundedYear" in bare.company, false);
  assert.match(full[0]!.content, /没有这个字段就不要写成立年份/);
});

test("v2 解析：正文有链接先退回重写；超 120 词先退回，重写后仍超才裁", () => {
  const ok = { subjects, personalization: "用了新开业信号。" };
  const link = parseModelEmail(JSON.stringify({ ...ok, body: "Dear team,\n\nSee www.linen.example.com for bed linens. Would a spec help?" }), "bed linens");
  assert.equal(link.ok, false);
  assert.equal(!link.ok && link.fixable, true);
  const mail = parseModelEmail(JSON.stringify({ ...ok, body: "Dear team,\n\nWrite to lily@linen.example.com for bed linens. Would a spec help?" }), "bed linens");
  assert.equal(mail.ok, false);
  const long = `Dear team,\n\n${Array.from({ length: 130 }, () => "linen").join(" ")}.`;
  assert.equal(parseModelEmail(JSON.stringify({ ...ok, body: long }), "linen").ok, false);
  const trimmed = parseModelEmail(JSON.stringify({ ...ok, body: long }), "linen", { lenient: true });
  assert.equal(trimmed.ok, true);
  assert.ok(trimmed.ok && proseWords(trimmed.body) <= 120);
});

test("v2 签名：名字 / 职位 / 公司，下一行 官网 · 邮箱 · 电话(WhatsApp)；没填名字用旧署名", () => {
  const sig = buildSignature({ name: "HEMU", website: "https://linen.example.com/", signature: "Sales Team", senderName: "Lily Chen", senderTitle: "Sales Manager", senderEmail: "lily@linen.example.com", whatsapp: "+86 138 0000 0000" });
  assert.equal(sig, "Lily Chen / Sales Manager / HEMU\nlinen.example.com · lily@linen.example.com · +86 138 0000 0000 (WhatsApp)");
  assert.equal(buildSignature({ name: "HEMU", website: "linen.example.com", signature: "Sales Team", senderName: "", senderTitle: "", senderEmail: "", whatsapp: "" }), "Sales Team");
});

test("v2 质量分：短信 + 说我们那句（年份或品类）满分；正文放链接硬性不合格；签名多个链接扣分", () => {
  const good = reviewOutreachEmail({ subjects, body: v2Body, seller, lead });
  assert.ok(good.word_counts.body <= 90, String(good.word_counts.body));
  assert.equal(good.items[3]?.score, good.items[3]?.max, JSON.stringify(good.items[3]));
  assert.equal(good.hard_fail, false, good.hard_reasons.join("、"));
  assert.equal(good.confirmable, true);

  const linked = reviewOutreachEmail({ subjects, body: v2Body.replace("help your team?", "help? See https://linen.example.com/hotel"), seller, lead });
  assert.equal(linked.hard_fail, true);
  assert.ok(linked.hard_reasons.some((r) => /链接/.test(r)), linked.hard_reasons.join("、"));

  const noUs = reviewOutreachEmail({ subjects, body: v2Body.replace("HEMU has made bed linens, duvet inserts and pillows for hotels since 2008.", "We work with many hotel teams."), seller, lead });
  assert.ok(noUs.items[3]!.deductions.some((d) => d.reason.includes("说我们")), JSON.stringify(noUs.items[3]));

  const twoLinks = reviewOutreachEmail({ subjects, body: v2Body.replace("(WhatsApp)", "(WhatsApp) · linkedin.com/in/lily"), seller, lead });
  assert.ok(twoLinks.final_score < good.final_score);
});

test("品牌档案提醒沿用当前标准：年份可选，单一品类足够；缺官网和署名仍提示", () => {
  const gaps = brandProfileGaps({ name: "HEMU", website: "", foundedYear: null, mainCategories: "bedding", senderName: "" });
  assert.equal(gaps.length, 2);
  assert.ok(gaps[0]!.includes("官网"));
  assert.deepEqual(brandProfileGaps({ name: "HEMU", website: "linen.example.com", foundedYear: 2008, mainCategories: "bed linens、pillows", senderName: "Lily" }), []);
});

test("存好的信按它自己的品牌评审（多品牌时不再固定用第一家）", async () => {
  const u = await createUser(10);
  const t = tenant(u.id);
  const now = new Date();
  await t.companies.insert({ id: "c-other", name: "Other Tools Co", product: "hand tools", advantage: "", description: "", website: "", signature: "", createdAt: now } as never);
  await t.companies.insert({ id: "c-weis", name: "HEMU", product: "bedding", mainCategories: "bed linens, duvet inserts, pillows", foundedYear: 2008, advantage: "", description: "", website: "linen.example.com", signature: "", createdAt: new Date(now.getTime() + 1000) } as never);
  const mail = { id: "m1", to: "buyer@alnoor.test", subject: subjects[0]!, subjects: JSON.stringify(subjects), text: v2Body, companyId: "c-weis" };
  const right = await reviewStoredOutreach(u.id, mail as never);
  const wrong = await reviewStoredOutreach(u.id, { ...mail, companyId: "c-other" } as never);
  assert.ok(right.final_score > wrong.final_score, `${right.final_score} vs ${wrong.final_score}`);
});

test("设置页能存成立年份、主打品类、签名人；旧信默认 style_version=v1；年份越界存不进", async () => {
  const settings = await import("../app/api/settings/route");
  const { call } = await import("./helpers");
  const u = await createUser(10);
  const r = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "company.save", name: "HEMU", product: "bedding", description: "", advantage: "", website: "linen.example.com", signature: "", foundedYear: "2008", mainCategories: "bed linens, pillows", senderName: "Lily Chen", senderTitle: "Sales Manager", senderEmail: "lily@linen.example.com" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const [co] = await tenant(u.id).companies.list({ limit: 5 });
  assert.equal(co!.foundedYear, 2008);
  assert.equal(co!.mainCategories, "bed linens, pillows");
  assert.equal(co!.senderName, "Lily Chen");
  assert.equal(co!.senderEmail, "lily@linen.example.com");

  const bad = await call(settings.POST, "POST", "/api/settings", { cookie: u.cookie, body: { action: "company.save", name: "X", product: "y", foundedYear: 1700 } });
  assert.equal(bad.status, 400);

  await tenant(u.id).emails.insert({ id: "old1", to: "a@b.test", from: "me@client099.test", subject: "hi", text: "hello", status: "draft", createdAt: new Date() });
  assert.equal((await tenant(u.id).emails.get("old1"))!.styleVersion, "v1");
});

test("不按品牌名分支：换品牌名提示词一字不差；tone 只当可选软偏好", () => {
  const base = { product: "bedding", advantage: "", description: "", website: "linen.example.com", signature: "" };
  const lead0 = { companyName: "Al Noor Hotels", country: "Saudi Arabia", website: "", email: "a@b.co" };
  const one = assembleWriteMessages({ company: { ...base, name: "HEMU" }, lead: lead0, research });
  const two = assembleWriteMessages({ company: { ...base, name: "Some Other Textile Co." }, lead: lead0, research });
  // 品牌名只作为事实出现在 user JSON 里；system 提示词不能因为品牌不同而变（删掉 v3 硬编码分支就是为这条）
  assert.equal(one[0]!.content, two[0]!.content);

  // tone 留空时整个键都不出现，不干扰模型
  assert.equal("tone" in JSON.parse(one[1]!.content).company, false);
  const withTone = assembleWriteMessages({ company: { ...base, name: "HEMU", tone: "克制的工程师口吻，不用形容词" }, lead: lead0, research });
  assert.equal(JSON.parse(withTone[1]!.content).company.tone, "克制的工程师口吻，不用形容词");
  // 软偏好必须写明「冲突时让位给写作标准和事实」
  assert.match(withTone[0]!.content, /以写作标准和事实为准/);
});
