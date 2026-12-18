import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { generationFixture } from "./autopilot-fixture";
import { setupDb, teardownDb } from "./helpers";
import { draftPersonalized, wantsPersonLookup, enrichLead, composeLeadDraft } from "../lib/autopilot/pipeline";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import { applyExecContacts } from "../lib/actors/exec-apply";
import { applyBetterEmail } from "../lib/autopilot/upgrade-email";
import { nextPersonStep } from "../lib/autopilot/people";
import type { ChatMessage } from "../lib/ai";
import { contactLookupKey, needsRecipientEnrichment, contactAttemptAllowed, paidContactUpgrade, completedPersonLookup, CONTACT_CHAIN_VERSION, CONTACT_RETRY_MS } from "../lib/autopilot/contact-enrichment";
import { claimContactUpgrade } from "../lib/autopilot/contact-upgrade-budget";
import { claimContactSearch, finishContactSearch, readContactAttempts } from "../lib/autopilot/contact-search-state";
import { buyerRoleTitles } from "../lib/actors/email-finder";

before(async () => { process.env.MAIL_SEND_MODE = "redirect"; process.env.LEAD_ENRICH = "off"; await setupDb(); });
after(teardownDb);

async function fixture() {
  const f = await generationFixture();
  const domain = `company-${f.leadId}.test`;
  await f.t.customers.update(f.leadId, { website: `https://${domain}`, email: `info@${domain}`, contactName: "", emailConfidence: "verified" });
  const mail = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", async (m: ChatMessage[]) => JSON.stringify(mockEmailFromMessages(m)));
  assert.ok(mail?.id);
  return { ...f, domain, mailId: mail.id };
}

test("0109 Apify 查到采购个人邮箱后同步升级已有公共邮箱与草稿", async () => {
  const f = await fixture();
  await applyExecContacts(f.t, { id: "actor-upgrade", actorId: "b2bdata/executive-email-finder-by-domain" }, [{ inputDomain: f.domain, fullName: "Sara Noor", title: "Purchasing Manager", workEmail: `sara@${f.domain}` }]);
  assert.equal((await f.t.customers.get(f.leadId))!.email, `sara@${f.domain}`);
  const mail = (await f.t.emails.get(f.mailId))!;
  assert.equal(mail.to, `sara@${f.domain}`);
  assert.match(mail.text, /Sara/);
  assert.equal(mail.manualApprovedAt, null);
});

// 1129：Hunter 已删除，原「Hunter 公开个人邮箱不能因公共邮箱已验证而被丢弃」用例
// 随 applyHarvest 一起移除。同类语义（verified 不被更弱的地址覆盖）由 applyBetterEmail 的用例守。

test("0109 AI 背调补到个人邮箱也走统一入口，同步草稿而非只改客户档案", async () => {
  const f = await fixture();
  const lead = (await f.t.customers.get(f.leadId))!;
  await enrichLead(f.user.id, lead, { business: "", people: [{ name: "Sara Noor", title: "Buyer", email: `sara@${f.domain}`, source: lead.website }], emails: [{ email: `sara@${f.domain}`, owner: "Sara Noor", source: lead.website }], sources: [lead.website], phones: [], whatsapp: [] });
  assert.equal((await f.t.emails.get(f.mailId))!.to, `sara@${f.domain}`);
});

test("0109 公司背调中的其他姓名不能当作新个人邮箱的主人", async () => {
  const f = await fixture();
  await f.t.customers.update(f.leadId, { email: `sara@${f.domain}`, contactName: "" });
  const lead = (await f.t.customers.get(f.leadId))!;
  const company = (await f.t.companies.get(f.companyId))!;
  const mail = (await f.t.emails.get(f.mailId))!;
  const research = JSON.parse(mail.researchSnapshot);
  research.contacts = [{ name: "Monica Dennis", source: "旧公司名录" }, { email: lead.email, source: "客户档案" }];
  const written = await composeLeadDraft(f.user.id, lead, company, "hotel linen", research, f.campaignId,
    async (m: ChatMessage[]) => JSON.stringify(mockEmailFromMessages(m)), f.mailId);
  assert.doesNotMatch(written.written.body, /Monica/);
});

test("0109 更换客户邮箱不能改已排期或人工确认的草稿", async () => {
  const f = await fixture();
  const scheduledAt = new Date(Date.now() + 3600_000);
  await f.t.emails.update(f.mailId, { scheduledAt });
  await applyBetterEmail(f.t, { leadId: f.leadId, next: `sara@${f.domain}`, campaignId: f.campaignId });
  assert.equal((await f.t.emails.get(f.mailId))!.to, `info@${f.domain}`);
});

test("0109 actor 输入域名对但邮箱属于另一家公司时不能写入", async () => {
  const f = await fixture();
  await applyExecContacts(f.t, { id: "foreign-address", actorId: "b2bdata/executive-email-finder-by-domain" }, [{ inputDomain: f.domain, fullName: "Wrong Person", title: "Buyer", workEmail: "wrong@other-company.test" }]);
  assert.equal((await f.t.customers.get(f.leadId))!.contactName, "");
  assert.equal((await f.t.customers.get(f.leadId))!.email, `info@${f.domain}`);
});

test("0109 高管不等于采购：只有技术/产品高管不能作为采购联系人写回", async () => {
  const f = await fixture();
  await applyExecContacts(f.t, { id: "unrelated-executive", actorId: "b2bdata/executive-email-finder-by-domain" }, [{ inputDomain: f.domain, fullName: "Tech Person", title: "Chief Technology Officer", workEmail: `tech@${f.domain}` }]);
  assert.equal((await f.t.customers.get(f.leadId))!.contactName, "");
  assert.equal((await f.t.customers.get(f.leadId))!.email, `info@${f.domain}`);
});

test("0109 已知姓名加公共邮箱不等于负责人联系方式已完成", () => {
  const input = { knownName: "Sara", email: "info@company.test", lookups: [], finishedRuns: new Set<string>(), now: Date.now() };
  assert.notEqual(nextPersonStep(input), "write");
});

test("0109 自动发信任务有姓名但仍是公共邮箱，写信前仍需完成找人流程", () => {
  const oldToken = process.env.APIFY_TOKEN;
  const oldPeople = process.env.LEAD_PEOPLE;
  process.env.APIFY_TOKEN = "test-token";
  delete process.env.LEAD_PEOPLE;
  try {
    assert.equal(wantsPersonLookup({ campaignId: "campaign", qualified: true, email: "info@company.test", knownName: "Sara Noor", tried: false, origin: "autopilot", autoSend: true }), true);
  } finally {
    if (oldToken === undefined) delete process.env.APIFY_TOKEN; else process.env.APIFY_TOKEN = oldToken;
    if (oldPeople === undefined) delete process.env.LEAD_PEOPLE; else process.env.LEAD_PEOPLE = oldPeople;
  }
});

test("0109 完成凭据绑定当次姓名和地址，旧完成记录或启动记录都不能放行", () => {
  const lead = { email: "info@company.test", contactName: "Sara Noor", website: "https://company.test" };
  const record = (value: object) => [{ channel: "people_lookup", evidence: JSON.stringify(value) }];
  assert.equal(completedPersonLookup(record({ stage: "done" }), lead), false);
  const done = { stage: "done", version: CONTACT_CHAIN_VERSION, key: contactLookupKey(lead) };
  assert.equal(completedPersonLookup(record(done), lead), true);
  assert.equal(completedPersonLookup(record(done), { ...lead, email: "sara@company.test" }), false);
  assert.equal(completedPersonLookup(record({ ...done, stage: "exec" }), lead), false);
});

test("0109 按用途补全：sales/wholesale/support 继续，明确采购入口和个人地址不盲目换", () => {
  for (const email of ["info@x.test", "sales@x.test", "wholesale@x.test", "support@x.test", "privacy@x.test"]) assert.equal(needsRecipientEnrichment(email), true);
  assert.equal(needsRecipientEnrichment("purchasing@x.test"), false);
  assert.equal(needsRecipientEnrichment("sara@x.test"), false);
  // 1129「找人优先」：给人花钱的门槛从 max(80, 阈值) 降到任务合格线本身，
  // 花费由 CONTACT_UPGRADE_DAILY_USD_CAP 的每任务日预算兜住（见 contact-upgrade-budget）。
  assert.equal(paidContactUpgrade(true, 85, 70), true);
  assert.equal(paidContactUpgrade(true, 75, 70), true);
  assert.equal(paidContactUpgrade(true, 85, 90), false, "没过合格线仍然不给花钱");
  assert.equal(paidContactUpgrade(false, 95, 70), false, "不合格一律不花");
  assert.equal(paidContactUpgrade(true, null, 70), false, "没有分数不花");
  assert.ok(buyerRoleTitles(["retail chain"]).includes("category manager"));
  assert.ok(buyerRoleTitles(["importer"]).includes("import manager"));
  assert.ok(buyerRoleTitles(["independent store"]).includes("owner"));
});

test("0109 持久化补全预算：并发四次预占，最多允许两笔 0.5 美元", async () => {
  const f = await fixture();
  /**
   * 1129 起 `claimContactUpgrade` 返回 `UpgradeClaim` 而不是 boolean：
   * 「今天名额用完」和「这家的钱花完了」对调用方是完全不同的两件事。
   * 这里数的是 `ok`，不能再用 `filter(Boolean)` —— 对象恒为真，会让断言永远读到 4。
   */
  const results = await Promise.all(Array.from({ length: 4 }, () => claimContactUpgrade(f.user.id, f.campaignId, f.leadId, 0.5)));
  assert.equal(results.filter((r) => r.ok).length, 2);
  assert.ok(results.filter((r) => !r.ok).every((r) => r.ok === false && r.reason === "company_cap"), "被拒的是公司级 $1 上限");
  const again = await claimContactUpgrade(f.user.id, f.campaignId, f.leadId, 0.01);
  assert.equal(again.ok, false, "重新读取数据库不能重置预算");
  assert.equal(again.ok === false && again.reason, "company_cap");
});

test("0109 查询失败有限重试，空结果不重查，姓名变化有新机会", async () => {
  const f = await fixture();
  const lead = (await f.t.customers.get(f.leadId))!;
  const key = contactLookupKey(lead);
  const now = Date.now();
  const claims = await Promise.all(Array.from({ length: 3 }, () => claimContactSearch(f.user.id, f.campaignId, f.leadId, key, now)));
  const token = claims.find(Boolean)!;
  assert.equal(claims.filter(Boolean).length, 1);
  await finishContactSearch(f.t, f.campaignId, f.leadId, key, token, "error");
  const attempts = (await readContactAttempts(f.t, f.campaignId, [f.leadId])).get(f.leadId)!;
  assert.equal(contactAttemptAllowed(key, attempts, now + CONTACT_RETRY_MS - 1), false);
  for (let i = 1; i <= 2; i++) assert.ok(await claimContactSearch(f.user.id, f.campaignId, f.leadId, key, now + i * CONTACT_RETRY_MS));
  assert.equal(await claimContactSearch(f.user.id, f.campaignId, f.leadId, key, now + 3 * CONTACT_RETRY_MS), "");
  const namedKey = contactLookupKey({ ...lead, contactName: "Sara Noor" });
  const named = await claimContactSearch(f.user.id, f.campaignId, f.leadId, namedKey, now);
  assert.ok(named, "找到姓名之后必须有一次定向找邮箱机会");
  await finishContactSearch(f.t, f.campaignId, f.leadId, namedKey, named, "empty");
  assert.equal(await claimContactSearch(f.user.id, f.campaignId, f.leadId, namedKey, now + CONTACT_RETRY_MS), "");
});

test("0109 更新收件人同时修正跟进称呼，已确认草稿不改", async () => {
  const f = await fixture();
  await f.t.emails.update(f.mailId, { follow1: "Hi Monica,\n\nOne useful detail.", follow2: "Hi Monica,\n\nAnother detail." });
  await applyBetterEmail(f.t, { leadId: f.leadId, next: `sara@${f.domain}`, name: "Sara Noor" });
  const mail = (await f.t.emails.get(f.mailId))!;
  assert.match(mail.follow1, /Sara/);
  assert.match(mail.follow2, /Sara/);
  assert.doesNotMatch(mail.follow1 + mail.follow2, /Monica/);
  const f2 = await fixture();
  await f2.t.emails.update(f2.mailId, { manualApprovedAt: new Date() });
  await applyBetterEmail(f2.t, { leadId: f2.leadId, next: `sara@${f2.domain}`, name: "Sara Noor" });
  assert.equal((await f2.t.emails.get(f2.mailId))!.to, `info@${f2.domain}`);
});
