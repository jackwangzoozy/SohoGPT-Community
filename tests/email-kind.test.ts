import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { betterEmail, emailKind, emailPurpose, excludedMailboxReason, junkMailboxReason, malformedEmail, namedIntoShared, normalizeEmail, rankEmails, sharedMailbox } from "../lib/email-kind";
import { addressByName, neutralizeGreeting } from "../lib/write-email";
import { baseDomainOf, emailBelongsToSite, personBelongsToLead } from "../lib/lead-identity";
import { enrichLead, needsEnrichment } from "../lib/autopilot/pipeline";
import { tenant } from "../lib/tenancy";
import { createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

test("邮箱分类：个人 > 部门 > 公共", () => {
  for (const e of ["info@x.sa", "contact@x.sa", "info.ksa@x.sa", "care@client005.test", "hello@xdemo.test", "enquiries@xdemo.test", "office2@xdemo.test"]) assert.equal(emailKind(e), "generic", e);
  for (const e of ["sales@x.sa", "purchasing@x.sa", "procurement@x.sa", "orders@x.sa"]) assert.equal(emailKind(e), "department", e);
  for (const e of ["z.ali@x.sa", "sara@x.sa", "m.alharbi@x.sa"]) assert.equal(emailKind(e), "personal", e);
  assert.deepEqual(rankEmails(["info@x.sa", "sales@x.sa", "sara@x.sa", "INFO@x.sa"]), ["sara@x.sa", "sales@x.sa", "info@x.sa"]);
  assert.equal(betterEmail("sales@x.sa", "info@x.sa"), true);
  assert.equal(betterEmail("info@x.sa", "sales@x.sa"), false);
  assert.equal(betterEmail("info@x.sa", ""), true, "只有 info@ 也照样用，不排除");
});

test("合格但只有公共邮箱：去找一次更好的邮箱", () => {
  const base = { qualified: true, contactName: "Sara", phone: "+12025550111", whatsapp: "+966500000001" };
  assert.equal(needsEnrichment({ ...base, email: "info@x.sa" }), true);
  assert.equal(needsEnrichment({ ...base, email: "sara@x.sa" }), false);
});

test("补到采购邮箱就换掉 info@，info@ 留在备用邮箱；只补到 info@ 就照用", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.customers.insert({ id: "g1", companyName: "Gen Co", email: "info@client032.test", website: "https://client032.test", country: "SA", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.customers.insert({ id: "g2", companyName: "Only Info", email: "", website: "https://client056.test", country: "SA", notes: "", stage: "新线索", updatedAt: new Date() });
  const info = (emails: string[]) => ({ business: "", people: [], emails: emails.map((email) => ({ email, owner: "", source: "" })), phones: [], whatsapp: [], sources: [] });
  await enrichLead(u.id, { id: "g1", website: "https://client032.test", email: "info@client032.test", contactName: "" }, info(["info@client032.test", "purchasing@client032.test"]));
  const g1 = (await t.customers.get("g1"))!;
  assert.equal(g1.email, "purchasing@client032.test");
  assert.deepEqual(JSON.parse(g1.altEmails), ["info@client032.test"]);
  await enrichLead(u.id, { id: "g2", website: "https://client056.test", email: "", contactName: "" }, info(["info@client056.test"]));
  assert.equal((await t.customers.get("g2"))!.email, "info@client056.test");
});

/* ---------------- 0106：复盘里被漏判的公共信箱 ---------------- */

test("0106 词典扩容：这些词以前被当成「个人邮箱」", () => {
  // 全部来自 2026-11-25 两个托管任务的真实数据
  for (const e of [
    "pr@client079.test",
    "welcome@client033.test",
    "products@client001.test",
    "dealerservices@client012.test",
    "management@client030.test",
    "support@client036.test",
    "careers@xdemo.test",
    "donotreply@xdemo.test",
  ]) {
    assert.equal(sharedMailbox(e), true, `${e} 应该算共用信箱`);
  }
  // 部门信箱同样是「一群人在看」，也不能点名
  assert.equal(emailKind("wholesale@client068.test"), "department");
  assert.equal(sharedMailbox("wholesale@client068.test"), true);
  // 真人名字不能被误伤
  for (const e of ["adrienne.sullivan@client089.test", "jenna@client063.test", "havery@client079.test"]) {
    assert.equal(emailKind(e), "personal", e);
  }
});

test("0106 有姓名却发到公共信箱 = 可标出来的状态", () => {
  assert.equal(namedIntoShared("info@client079.test", "Holli Avery"), true);
  assert.equal(namedIntoShared("wholesale@client068.test", "James Harper"), true);
  assert.equal(namedIntoShared("adrienne.sullivan@client089.test", "Adrienne Sullivan"), false);
  assert.equal(namedIntoShared("info@client079.test", ""), false, "没有姓名就不是「点名发公共信箱」");
});

test("0106 地址规范化：www. 拼进域名的畸形地址", () => {
  assert.equal(normalizeEmail("Info@www.client076.test"), "info@client076.test");
  assert.equal(normalizeEmail(" la@www.client031.test "), "la@client031.test");
  assert.equal(malformedEmail("info@www.client076.test"), false, "规范化之后是合法地址");
  assert.equal(malformedEmail("info@popshelf"), true, "域名没有点");
  assert.equal(malformedEmail("no-at-sign"), true);
});

test("0106 域名口径：子域算同一家，跨公司不算", () => {
  assert.equal(baseDomainOf("https://shop.client094.test/"), "client094.test");
  assert.equal(baseDomainOf("www.runfordpet.co.uk"), "runfordpet.co.uk");
  assert.equal(emailBelongsToSite("info@shop.client094.test", "https://client094.test"), true);
  assert.equal(emailBelongsToSite("info@client081.test", "https://petssified.com"), false);
});

test("0106 人-公司归属校验：同一个名字横跨四家公司的案例", () => {
  // 邮箱在别家公司：直接否掉（info@client081.test 被当成 PETSSIFIED 的收件箱就是这样来的）
  assert.equal(personBelongsToLead({ name: "Jeff Rayes", email: "info@client081.test", source: "" }, { website: "https://petssified.com" }).ok, false);
  // 企业邮箱域名一致：通过
  assert.equal(personBelongsToLead({ name: "Adrienne Sullivan", email: "adrienne.sullivan@client089.test" }, { website: "https://client089.test" }).ok, true);
  // 只有名字、来源不是本公司页面：否掉
  assert.equal(personBelongsToLead({ name: "Monica Drake", title: "Buyer", source: "https://some-directory.com/monica" }, { website: "https://client098.test" }).ok, false);
  // 官网团队页：通过
  assert.equal(personBelongsToLead({ name: "Shannon Ross", title: "Founder", source: "https://client098.test/about" }, { website: "https://client098.test" }).ok, true);
  // 领英档案但没写这家公司：否掉
  assert.equal(personBelongsToLead({ name: "James Harper", title: "Sales", source: "https://www.linkedin.com/in/james-mcbryde" }, { website: "https://client068.test", companyName: "Petique" }).ok, false);
});

test("0106 公共信箱不点名：称呼回到公司团队", () => {
  const shared = neutralizeGreeting("Hi Monica,\n\nWe supply slow feeders.", "Springland Pets", "en");
  assert.doesNotMatch(shared, /Monica/);
  assert.match(shared, /^Dear .*team,/);
  const fromDefault = neutralizeGreeting("Dear Rumford Pet team,\n\nWe supply.", "Rumford Pet", "en");
  assert.match(fromDefault, /^Dear Rumford Pet team,/);
  const zh = neutralizeGreeting("Hi Monica,\n\n您好。", "乌塘仙品荔", "zh");
  assert.match(zh, /^尊敬的/);
  // 个人信箱照常点名
  assert.match(addressByName("Dear Rumford Pet team,\n\nWe supply.", "Adrienne Sullivan", "en"), /^Hi Adrienne,/);
});

test("2026-11-27 漏判：plus 标签、地区+职能复合词、公司缩写信箱", () => {
  // 这四个真实地址当时被判成 personal，模型于是把人名写进了称呼
  assert.equal(emailKind("sampleuser+info@gmail.com"), "generic", "plus 标签 info 说明是公司信箱");
  assert.equal(emailKind("usinfo@client045.test"), "generic", "地区前缀 + info");
  assert.equal(emailKind("collaboration@client067.test"), "generic");
  assert.equal(emailKind("01manager@client025.test"), "department", "去掉前导编号后是 manager");
  // 本地部分等于公司名（或前缀）：一群人共用，不能点名
  assert.equal(sharedMailbox("alpha@alphasupply.test"), true);
  assert.equal(sharedMailbox("depot@depot.test"), true);
  // 真人名字不能被新规则误伤
  for (const e of ["adam@client100.test", "debbie@client102.test", "ellie@client072.test", "liana.ellison@client006.test"]) {
    assert.equal(emailKind(e), "personal", e);
    assert.equal(sharedMailbox(e), false, e);
  }
  assert.equal(namedIntoShared("alpha@alphasupply.test", "Gary Wilson"), true);
  assert.equal(namedIntoShared("debbie@client102.test", "Debbie"), false);
});

test("0106 补邮箱时不要别家公司的域名", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.customers.insert({ id: "p1", companyName: "PETSSIFIED", email: "", website: "https://petssified.com", country: "US", notes: "", stage: "新线索", updatedAt: new Date() });
  const info = {
    business: "",
    people: [{ name: "Jeff Rayes", title: "Owner", email: "info@client081.test", source: "https://directory.example/jeff" }],
    emails: [{ email: "info@client081.test", owner: "", source: "https://directory.example/jeff" }],
    phones: [], whatsapp: [], sources: ["https://directory.example/jeff"],
  };
  await enrichLead(u.id, { id: "p1", website: "https://petssified.com", email: "", contactName: "", companyName: "PETSSIFIED" }, info);
  const row = (await t.customers.get("p1"))!;
  assert.equal(row.email, "", "别家公司的邮箱不能写进收件箱");
  assert.equal(row.contactName, "", "名字绑不到这家公司就不写");
});

test("2026-11-27 抓取垃圾地址在写入/发送前就拦掉", () => {
  const junk = [
    "facebook@client047.test",
    "instagram@client072.test",
    "emailhello@client053.test",
    "yourname@client065.test",
    "user@client065.test",
    "info@example.com",
    "hello@tinyurl.com",
    "contact@mailinator.com",
    "infoinfo@client074.test",
    "salessales@client074.test",
    "www.client065.test@client074.test",
    "averyveryverylonglocalpartthatshouldneverbeused@client074.test",
  ];
  for (const e of junk) {
    assert.notEqual(junkMailboxReason(e), "", e + " 应判为垃圾");
    assert.match(excludedMailboxReason(e), /不适合发送开发信/, e + " 发送闸门要拦");
    assert.equal(betterEmail(e, ""), false, e + " 不能作为收件邮箱写进档案");
    assert.equal(rankEmails([e, "info@client074.test"]).includes(e), false, e + " 排不进候选");
  }
  const ok = [
    "info@client065.test", "sales@client065.test", "orders@client073.test", "contact@client095.test",
    "debbie@client102.test", "liana.ellison@client006.test", "alpha@alphasupply.test",
    "kheinz@client018.test", "rlitt@client071.test", "stephen@client052.test", "info@client070.test",
  ];
  for (const e of ok) assert.equal(junkMailboxReason(e), "", e + " 不该被当成垃圾");
});

test("裸 mail 前缀不是占位符：普通公司域名的 mail@ 是通用信箱（不因前缀判假）", () => {
  for (const e of ["mail@client055.test", "MAIL@ordinarybusiness.test", "mail@client002.test"]) {
    assert.equal(junkMailboxReason(e), "", `${e} 不应被判 junk`);
    assert.equal(emailKind(e), "generic", `${e} 应为通用信箱`);
  }
  // 模板域名/占位词依旧拦
  for (const e of ["mail@example.com", "yourname@acme.com", "yourdomain@acme.com", "test@acme.com", "mail@mailinator.com", "user@acme.com"]) {
    assert.ok(junkMailboxReason(e).length > 0, `${e} 仍必须被拦`);
  }
  // 通用信箱不因“已核验”放行发送：用途必须仍需人工确认
  const purpose = emailPurpose("mail@client055.test");
  assert.equal(purpose.blockedReason, "", "不应被判不可用");
  assert.equal(purpose.purpose, "general", "裸 mail@ 归为通用联系");
  assert.equal(purpose.needsReview, true, "通用信箱必须仍需人工确认用途");
});
