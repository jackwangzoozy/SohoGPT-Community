import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { applyDecisionMakers, applyPeopleFromSearch, decisionRank, personFromLinkedinTitle, personFromProfile } from "../lib/actors/leads";
import { DECISION_MAKERS, PEOPLE_SEARCH } from "../lib/actors/catalog";
import { decisionMakerCall, peopleSearchCall } from "../lib/autopilot/prospect";
import { nextPersonStep, personRound, PERSON_STAGE_WAIT_MS } from "../lib/autopilot/people";
import { wantsPersonLookup } from "../lib/autopilot/pipeline";
import { tenant } from "../lib/tenancy";
import { createUser, schema, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

test("LinkedIn 员工搜索的输入：按公司、只要在职采购/老板/总经理、限目标国家、一家最多 5 人、短档资料", () => {
  const call = decisionMakerCall(["https://www.linkedin.com/company/al-noor", "Riyadh Linen Trading"], "沙特")!;
  assert.equal(call.actorId, DECISION_MAKERS.actorId);
  assert.deepEqual(call.input.companies, ["https://www.linkedin.com/company/al-noor", "Riyadh Linen Trading"]);
  // 2026-11-28 换到 `memo23/linkedin-company-employees-scraper`：
  // 它的 `maxItems` 是**每家公司**的上限（旧 actor 是整个批次的总数），也不再有 `companyBatchMode`
  assert.equal(call.input.maxItems, 5);
  assert.equal(call.input.maxItemsPerCompany, 5);
  // 字段名是 `targetTitles`，不是 `jobTitles`：memo23 的 build 里没有 jobTitles，
  // 写错会被预检本地拒绝（见 tests/people-actor-schema.test.ts）
  assert.ok((call.input.targetTitles as string[]).includes("Purchasing Manager"));
  assert.equal(call.input.jobTitles, undefined, "jobTitles 不是该 actor 的字段，传了会被整条拒绝");
  // 位置过滤：这一个用字符串 `location`，旧 actor 用数组 `locations`
  assert.equal(call.input.location, "Saudi Arabia");
  assert.equal(call.input.locations, undefined, "旧字段名传过去会被忽略，等于不过滤国家");
  // Full 档而不是 Short：Short 只有 2/15 行带职位，Full 有 9/15（职位常只存在于 experience[]）
  assert.equal(call.input.profileScraperMode, "Full");
  assert.equal(call.input.fullProfiles, true);
  // 三家：$0.003 启动费（整次运行一次，不再按公司收）+ 3 × 5 × $0.006 ≈ $0.093
  assert.ok(call.estimatedUsd <= 0.1, "两家约 $0.063、三家约 $0.093");
  // 免费档一次只跑前 3 家公司，多传的会被静默截断 → 在这里就切掉，配合 people.ts 的 3 家分批
  const many = decisionMakerCall(["A Co", "B Co", "C Co", "D Co", "E Co"], "美国")!;
  assert.equal((many.input.companies as string[]).length, 3);

  const s = peopleSearchCall(["Al Noor Hospitality"], "沙特")!;
  assert.equal(s.actorId, PEOPLE_SEARCH.actorId);
  assert.equal(s.params.purpose, "people", "导入时认出来，不当成客户导入");
  assert.match(String(s.input.queries), /site:linkedin\.com\/in "Al Noor Hospitality"/);
});

test("解析负责人：员工搜索结果、Google 搜到的 LinkedIn 标题；职位排序 采购 > 老板 > 其他，前台不要", () => {
  const p = personFromProfile({ firstName: "Ahmed", lastName: "Saleh", headline: "Hotel supplies", currentPosition: [{ companyName: "Al Noor Hospitality Supply", position: "Purchasing Manager" }], linkedinUrl: "https://www.linkedin.com/in/ahmed" })!;
  assert.deepEqual([p.name, p.title, p.company], ["Ahmed Saleh", "Purchasing Manager", "Al Noor Hospitality Supply"]);
  /**
   * 2026-11-28 换 actor 后的字段名：`currentEmployer` / `currentTitle` / 输入回显的 `company`（slug）。
   * 这一条钉的是最容易静默出错的点——如果只认 `currentPosition`，人能抽出来但 company 是空串，
   * applyDecisionMakers() 会一家都匹配不上，看起来像「这个 actor 找不到人」。
   */
  const m = personFromProfile({
    fullName: "Dave Capra",
    currentEmployer: "Figma",
    currentTitle: "Director of Engineering",
    company: "figma",
    headline: "Director of Engineering, Figma AI",
    profileUrl: "https://www.linkedin.com/in/capcapra/",
  })!;
  assert.deepEqual([m.name, m.title, m.company], ["Dave Capra", "Director of Engineering", "Figma"]);
  assert.equal(m.linkedinUrl, "https://www.linkedin.com/in/capcapra/");
  /**
   * Full 档：很多人的职位**只存在于 `experience[]`**，而且字段叫 `title`（不是 `position`）、
   * 用 `isCurrent` 标在职。不认这两个的话，headline 只有公司名的人会被职级过滤整批丢掉。
   */
  const f = personFromProfile({
    fullName: "Cindy Wei",
    currentEmployer: "Stripe",
    profileUrl: "https://www.linkedin.com/in/cindy",
    experience: [
      { title: "Analyst", company: "Old Corp", isCurrent: false, date: "2015 - 2018" },
      { title: "Head of Transformation", company: "Stripe", isCurrent: true, date: "" },
    ],
  })!;
  assert.deepEqual([f.title, f.company], ["Head of Transformation", "Stripe"]);
  assert.equal(personFromProfile({ firstName: "LinkedIn", lastName: "Member" }), null);
  const g = personFromLinkedinTitle("Sara Noor - General Manager - Riyadh Linen Trading | LinkedIn", "https://sa.linkedin.com/in/sara-noor")!;
  assert.deepEqual([g.name, g.title, g.company], ["Sara Noor", "General Manager", "Riyadh Linen Trading"]);
  assert.equal(personFromLinkedinTitle("Riyadh Linen Trading | LinkedIn", "https://www.linkedin.com/company/x"), null);
  assert.ok(decisionRank("Procurement Manager") < decisionRank("CEO"));
  assert.ok(decisionRank("CEO") < decisionRank("Operations Manager"));
  assert.equal(decisionRank("Receptionist"), 9);
});

test("找到的负责人记到对应客户上：按公司名对上，采购优先，已有联系人的不覆盖", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.customers.insert({ id: "an", companyName: "Al Noor Hospitality Supply", email: "info@alnoor.test", country: "SA", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.customers.insert({ id: "rl", companyName: "Riyadh Linen Trading", email: "info@rl.test", contactName: "Old Name", country: "SA", notes: "", stage: "新线索", updatedAt: new Date() });
  const n = await applyDecisionMakers(t, { id: "run1", actorId: DECISION_MAKERS.actorId }, [
    { firstName: "Omar", lastName: "Ali", currentPosition: [{ companyName: "Al Noor Hospitality Supply", position: "CEO" }], linkedinUrl: "https://www.linkedin.com/in/omar-ali" },
    { firstName: "Ahmed", lastName: "Saleh", currentPosition: [{ companyName: "Al Noor Hospitality Supply", position: "Purchasing Manager" }], linkedinUrl: "https://www.linkedin.com/in/ahmed-saleh" },
    { firstName: "Unrelated", lastName: "Director", currentPosition: [{ companyName: "Al Noor Hospitality", position: "Category Buyer" }], linkedinUrl: "https://www.linkedin.com/in/unrelated-director" },
    { firstName: "Mona", lastName: "Fahad", currentPosition: [{ companyName: "Riyadh Linen Trading", position: "Owner" }], linkedinUrl: "https://www.linkedin.com/in/mona-fahad" },
    { firstName: "Unrelated", lastName: "Person", currentPosition: [{ companyName: "Other Co", position: "CEO" }] },
  ]);
  assert.equal(n, 1);
  assert.equal((await t.customers.get("an"))!.contactName, "Ahmed Saleh");
  assert.equal((await t.customers.get("rl"))!.contactName, "Old Name");
  const ev = (await t.leadSources.list({ where: eq(schema.leadSources.customerId, "an") }))[0]!;
  assert.match(ev.evidence, /Purchasing Manager/);
  assert.doesNotMatch(ev.evidence, /Unrelated Director/);

  await t.customers.insert({ id: "gs", companyName: "Gulf Stay Trading", email: "info@gs.test", country: "SA", notes: "", stage: "新线索", updatedAt: new Date() });
  await applyPeopleFromSearch(t, { id: "run2", actorId: PEOPLE_SEARCH.actorId }, [
    {
      searchQuery: { term: 'site:linkedin.com/in "Gulf Stay Trading" (purchasing OR owner)' },
      organicResults: [
        { title: "Khalid Omar - Procurement Manager - Gulf Stay Trading | LinkedIn", url: "https://sa.linkedin.com/in/khalid", description: "" },
        { title: "Someone - CEO - Different Company | LinkedIn", url: "https://sa.linkedin.com/in/x", description: "" },
      ],
    },
  ]);
  assert.equal((await t.customers.get("gs"))!.contactName, "Khalid Omar");
});

test("0109 写信前找人：有姓名但仍是公共邮箱继续，姓名与个人邮箱齐备或流程已完成才不等", () => {
  const base = { campaignId: "c", qualified: true, email: "info@x.test", knownName: "", tried: false, origin: "autopilot", autoSend: true };
  const before = process.env.APIFY_TOKEN;
  process.env.APIFY_TOKEN = before || "test-token";
  try {
    assert.equal(wantsPersonLookup(base), true);
    assert.equal(wantsPersonLookup({ ...base, knownName: "Sara" }), true);
    assert.equal(wantsPersonLookup({ ...base, knownName: "Sara", email: "sara@x.test" }), false);
    assert.equal(wantsPersonLookup({ ...base, tried: true }), false, "每家只找一次");
    assert.equal(wantsPersonLookup({ ...base, origin: "manual" }), false);
    assert.equal(wantsPersonLookup({ ...base, campaignId: "" }), false);
    assert.equal(wantsPersonLookup({ ...base, email: "" }), true, "1129 找人优先：没邮箱也先找人，它可能直接买到个人邮箱");
    assert.equal(wantsPersonLookup({ ...base, tried: true, email: "" }), false, "找人走完还没邮箱就不再等，回落到补邮箱");
    assert.equal(wantsPersonLookup({ ...base, autoSend: false }), false, "0068：只生成草稿的任务不等，先写信");
  } finally {
    if (before === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = before;
  }
});

test("找负责人的步骤：LinkedIn 员工搜索 → 按人补邮箱 → 搜索 → 写信；等结果不往下走，做不了的步骤显式跳过", () => {
  const now = 1_000_000_000;
  const finished = new Set<string>();
  /**
   * 2026-11-29 复核：12 步表里只有第 7/8/9 三步。旧第 14 步（identify，按邮箱反查身份）与
   * 旧第 15 步（exec，按域名批量找决策人）已删除 —— 所以第一步就是 LinkedIn 员工搜索。
   */
  assert.equal(nextPersonStep({ knownName: "", lookups: [], finishedRuns: finished, now }), "linkedin");
  const s1 = { stage: "linkedin" as const, runId: "r1", ok: true, at: now - 60_000 };
  assert.equal(nextPersonStep({ knownName: "", lookups: [s1], finishedRuns: finished, now }), "wait", "员工搜索还在跑");
  // LinkedIn 员工搜索拿到人之后，先用主页按人换邮箱，再去 Google 搜主页
  assert.equal(nextPersonStep({ knownName: "", lookups: [s1], finishedRuns: new Set(["r1"]), now }), "profile", "知道人了 → 按人补邮箱");
  // 没有已知的个人主页：这一步显式跳过，否则每个 tick 都会重复发起
  const skip = ["profile"] as const;
  assert.equal(nextPersonStep({ knownName: "", lookups: [s1], finishedRuns: new Set(["r1"]), now, skip }), "search", "没有主页可换 → 直接搜");
  const p1 = { stage: "profile" as const, runId: "p1", ok: true, at: now - 60_000 };
  assert.equal(nextPersonStep({ knownName: "", lookups: [s1, p1], finishedRuns: finished, now }), "wait", "补邮箱还在跑");
  assert.equal(nextPersonStep({ knownName: "", lookups: [s1, p1], finishedRuns: new Set(["r1", "p1"]), now }), "search", "补完没拿到邮箱 → 搜主页");
  assert.equal(nextPersonStep({ knownName: "", lookups: [{ ...s1, at: now - PERSON_STAGE_WAIT_MS }], finishedRuns: finished, now, skip }), "search", "超时不等了");
  assert.equal(nextPersonStep({ knownName: "", lookups: [{ ...s1, ok: false }], finishedRuns: finished, now, skip }), "search", "启动失败直接下一步");
  const s2 = { stage: "search" as const, runId: "r2", ok: true, at: now };
  assert.equal(nextPersonStep({ knownName: "", lookups: [{ ...s1, ok: false }, s2], finishedRuns: new Set(["r2"]), now, skip }), "write", "三步都做完了 → 写信");
  assert.equal(nextPersonStep({ knownName: "Sara", lookups: [], finishedRuns: finished, now }), "write", "找到名字马上写");
});

test("0109 找到姓名但仍是公共邮箱：继续等待负责人查询完成，再交回写信", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const now = Date.now();
  await t.campaigns.insert({ id: "pc", status: "running", countries: "[]", buyerTypes: JSON.stringify(["酒店采购"]), keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId: "" });
  await t.customers.insert({ id: "p1", companyName: "Al Noor Hospitality Supply", email: "info@alnoor.test", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.campaignJobs.insert({ id: "pj1", campaignId: "pc", customerId: "p1", status: "need_person", emailId: "", qualified: true, score: 86, reason: "", createdAt: new Date() });
  const calls: string[] = [];
  const launch = async (_u: string, call: { actorId: string }) => {
    calls.push(call.actorId);
    return { ok: true, runId: `run-${calls.length}` };
  };
  const r1 = await personRound(u.id, "pc", { launch, now });
  assert.equal(r1.started, 1);
  assert.deepEqual(calls, [DECISION_MAKERS.actorId]);
  assert.equal((await t.campaignJobs.get("pj1"))!.status, "need_person", "等结果");
  // 结果导入：名字记上了
  await t.customers.update("p1", { contactName: "Ahmed Saleh" });
  const r2 = await personRound(u.id, "pc", { launch, now: now + 60_000 });
  assert.equal(r2.resumed, 0, "有姓名不等于有对应个人邮箱");
  await personRound(u.id, "pc", { launch, now: now + PERSON_STAGE_WAIT_MS + 1 });
  const r3 = await personRound(u.id, "pc", { launch, now: now + 2 * PERSON_STAGE_WAIT_MS + 2 });
  assert.equal(r3.resumed, 1);
  assert.equal((await t.campaignJobs.get("pj1"))!.status, "writing");
  const found = await t.campaignEvents.list({ where: eq(schema.campaignEvents.type, "person_found") });
  assert.match(found[0]!.payload, /Ahmed Saleh/);
});

test("两步都没找到：不让信一直卡着，按公司团队称呼去写", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const now = Date.now();
  await t.campaigns.insert({ id: "qc", status: "running", countries: "[]", buyerTypes: JSON.stringify(["酒店采购"]), keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId: "" });
  await t.customers.insert({ id: "q1", companyName: "Nowhere Co", email: "info@nowhere.test", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.campaignJobs.insert({ id: "qj1", campaignId: "qc", customerId: "q1", status: "need_person", emailId: "", qualified: true, score: 80, reason: "", createdAt: new Date() });
  const calls: string[] = [];
  const launch = async (_u: string, call: { actorId: string; params: { purpose?: string } }) => {
    calls.push(call.params.purpose === "people" ? "search" : "linkedin");
    return { ok: true, runId: `r-${calls.length}-${Math.random()}` };
  };
  await personRound(u.id, "qc", { launch, now });
  await personRound(u.id, "qc", { launch, now: now + PERSON_STAGE_WAIT_MS + 1 });
  assert.deepEqual(calls, ["linkedin", "search"]);
  // personRound 插的记录 createdAt = now；再过 15 分钟
  await personRound(u.id, "qc", { launch, now: now + 2 * PERSON_STAGE_WAIT_MS + 2 });
  assert.equal((await t.campaignJobs.get("qj1"))!.status, "writing");
  const miss = await t.campaignEvents.list({ where: eq(schema.campaignEvents.type, "person_not_found") });
  assert.equal(miss.length, 1);
});

test("托管写信前：不知道负责人就先标“在找负责人”，不写信不扣钱；找过之后照常写并称呼名字", async () => {
  const { draftPersonalized } = await import("../lib/autopilot/pipeline");
  const { mockEmailFromMessages } = await import("../scripts/mock-email.mjs");
  const complete = async (messages: { role: string; content: string }[]) => JSON.stringify(mockEmailFromMessages(messages as never));
  const u = await createUser();
  const t = tenant(u.id);
  await t.companies.insert({ id: "dco", name: "HEMU", product: "hotel linen", advantage: "short hotel runs", description: "", website: "https://hemu.test", signature: "Lance", createdAt: new Date() });
  // 全自动发信的任务才等负责人（0068）
  await t.campaigns.insert({ id: "dc", status: "running", countries: "[]", buyerTypes: JSON.stringify(["酒店采购"]), keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "full", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "send", companyId: "dco" });
  await t.customers.insert({ id: "dl", companyName: "Riyadh Palace Hotel", email: "info@palace.test", country: "沙特", notes: "luxury hotel linen rooms in Riyadh for a documented palace purchasing program", stage: "新线索", updatedAt: new Date() });
  const saved = { token: process.env.APIFY_TOKEN, enrich: process.env.LEAD_ENRICH };
  process.env.APIFY_TOKEN = "test-token";
  process.env.LEAD_ENRICH = "off";
  try {
    const first = await draftPersonalized(u.id, "dl", "dc", "autopilot", complete as never, { companyId: "dco", threshold: 0 });
    assert.equal(first?.needPerson, true, JSON.stringify(first));
    assert.equal(first?.id, "");
    const job = await t.campaignJobs.find(eq(schema.campaignJobs.customerId, "dl"));
    assert.equal(job?.status, "need_person");
    // 已有姓名但仍是公共邮箱：先完成有限找人流程，不能把“启动了一步”当成完成。
    await t.customers.update("dl", { contactName: "Ahmed Saleh" });
    await t.campaignJobs.update(job!.id, { score: 85, qualified: true });
    const now = Date.now();
    const launch = async () => ({ ok: false as const, error: "测试采集服务暂不可用" });
    await personRound(u.id, "dc", { launch, now });
    const pending = await draftPersonalized(u.id, "dl", "dc", "autopilot", complete as never, { companyId: "dco", threshold: 0 });
    assert.equal(pending?.needPerson, true, "只有姓名和启动记录仍需等流程完成");
    await personRound(u.id, "dc", { launch, now: now + 10_000 });
    await personRound(u.id, "dc", { launch, now: now + 20_000 });
    const second = await draftPersonalized(u.id, "dl", "dc", "autopilot", complete as never, { companyId: "dco", threshold: 0 });
    assert.ok(second?.id, JSON.stringify(second));
    const mail = (await t.emails.get(second!.id))!;
    /**
     * 0106 起这里是「找到负责人 ≠ 可以点名」：这家的收件箱还是 info@，
     * 就算 LinkedIn 查到了 Ahmed Saleh，这封信也是发给公司的，信里不能写他的名字
     * （复盘里 21 封信就是这么把某个人的名字发到了公司前台的）。
     * 等他有了个人邮箱（customers.email = ahmed@…），才会变成 Hi Ahmed, —— 见 email-kind 测试。
     */
    assert.doesNotMatch(mail.text, /Ahmed/, mail.text.slice(0, 80));
    assert.match(mail.text, /team,/, mail.text.slice(0, 80));
  } finally {
    if (saved.token === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = saved.token;
    if (saved.enrich === undefined) delete process.env.LEAD_ENRICH;
    else process.env.LEAD_ENRICH = saved.enrich;
  }
});

test("找到负责人一定称呼名字：Dear X team / Hello 换成 Hi 名,；阿拉伯文名字不换", async () => {
  const { addressByName } = await import("../lib/write-email");
  assert.match(addressByName("Dear Al Noor team,\n\nX.", "Ahmed Saleh"), /^Hi Ahmed,/);
  assert.match(addressByName("Hello,\n\nX.", "Sara Noor"), /^Hi Sara,/);
  assert.match(addressByName("Hi Sara,\n\nX.", "Sara Noor"), /^Hi Sara,/);
  assert.match(addressByName("Dear Al Noor team,\n\nX.", "أحمد صالح"), /^Dear Al Noor team,/);
  assert.match(addressByName("Dear Al Noor team,\n\nX.", ""), /^Dear Al Noor team,/);
  assert.match(addressByName("Dear Al Noor team,\n\nX.", "Abdullah Al-Harbi"), /^Hi Abdullah,/);
});

test("复现（0068）：只生成草稿的任务，合格就马上写信，不等负责人；后台找到名字后，个人信箱的草稿称呼自动改成 Hi 名", async () => {
  const { draftPersonalized } = await import("../lib/autopilot/pipeline");
  const { splitPersonalization } = await import("../lib/write-email");
  const { mockEmailFromMessages } = await import("../scripts/mock-email.mjs");
  const complete = async (messages: { role: string; content: string }[]) => JSON.stringify(mockEmailFromMessages(messages as never));
  const u = await createUser();
  const t = tenant(u.id);
  await t.companies.insert({ id: "uco", name: "HEMU", product: "hotel linen", advantage: "short hotel runs", description: "", website: "https://hemu.test", signature: "Lance", createdAt: new Date() });
  await t.campaigns.insert({ id: "uc", status: "running", countries: "[]", buyerTypes: JSON.stringify(["酒店采购"]), keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId: "uco" });
  // 0106：收件箱必须是个人的才会自动点名 —— 用 info@ 时 personRound 只记名字、不改称呼
  await t.customers.insert({ id: "ul", companyName: "Sebal Hotels Group", email: "omar@sebal.test", country: "沙特", notes: "luxury hotel linen rooms in Riyadh for a documented palace purchasing program", stage: "新线索", updatedAt: new Date() });
  const saved = { token: process.env.APIFY_TOKEN, enrich: process.env.LEAD_ENRICH };
  process.env.APIFY_TOKEN = "test-token";
  process.env.LEAD_ENRICH = "off";
  try {
    const r = await draftPersonalized(u.id, "ul", "uc", "autopilot", complete as never, { companyId: "uco", threshold: 0 });
    assert.ok(r?.id, `马上写了：${JSON.stringify(r)}`);
    assert.notEqual(r?.needPerson, true);
    const before = (await t.emails.get(r!.id))!;
    assert.match(before.text, /^Dear .*team,/);

    const calls: string[] = [];
    const launch = async (_u: string, call: { actorId: string }) => {
      calls.push(call.actorId);
      return { ok: true, runId: "run-up-1" };
    };
    const now = Date.now();
    await personRound(u.id, "uc", { launch, now });
    assert.deepEqual(calls, [DECISION_MAKERS.actorId], "后台照样去 LinkedIn 找");
    // LinkedIn 结果回来，名字记上
    await t.customers.update("ul", { contactName: "Omar Sebal" });
    const r2 = await personRound(u.id, "uc", { launch, now: now + 60_000 });
    assert.equal(r2.upgraded, 1);
    const after = (await t.emails.get(r!.id))!;
    assert.match(after.text, /^Hi Omar,/);
    assert.equal(splitPersonalization(after.text).note, splitPersonalization(before.text).note, "个性化说明不动");
    // 已经处理过，不再重复找
    await personRound(u.id, "uc", { launch, now: now + 120_000 });
    assert.equal(calls.length, 1);
  } finally {
    if (saved.token === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = saved.token;
    if (saved.enrich === undefined) delete process.env.LEAD_ENRICH;
    else process.env.LEAD_ENRICH = saved.enrich;
  }
});

test("信已经被确认排队了，就不再改称呼，也不再花钱找", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.campaigns.insert({ id: "qc2", status: "running", countries: "[]", buyerTypes: JSON.stringify(["酒店采购"]), keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId: "" });
  await t.customers.insert({ id: "ql2", companyName: "Queued Co", email: "info@q.test", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.emails.insert({ id: "qm2", to: "info@q.test", from: "", subject: "x", text: "Dear Queued team,\n\nX.", status: "queued", createdAt: new Date() });
  await t.campaignJobs.insert({ id: "qj2", campaignId: "qc2", customerId: "ql2", status: "drafted", emailId: "qm2", qualified: true, score: 80, reason: "", createdAt: new Date() });
  const calls: string[] = [];
  await personRound(u.id, "qc2", { launch: async (_u, c) => { calls.push(c.actorId); return { ok: true, runId: "x" }; } });
  assert.equal(calls.length, 0);
  assert.match((await t.emails.get("qm2"))!.text, /^Dear Queued team,/);
});

/**
 * 2026-11-21 生产事故回归。
 *
 * idx_lead_sources_unique = (user_id, customer_id, run_id, source_url)。原来「启动采集」这条记录
 * 在采集失败（Apify 402）时把 run_id 写成空串，收尾记录（markDone）也写空串 —— 两条同键记录，
 * 于是每 10 秒一个 tick 都撞唯一索引，personRound 整体抛错，被 lane() 吞掉，整条「找人」车道
 * 从此不动；又因为抛错时不写任何 campaign_events，failureStreak 永远涨不到 3，自动暂停也触发不了，
 * 任务就这么无限空转。一次 402 让一条线索把车道撞死了 196 次。
 */
test("采集失败不留空 run_id：连续三轮都不撞唯一键，车道照样把线索交回去写信", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const now = Date.now();
  await t.campaigns.insert({ id: "fc", status: "running", countries: "[]", buyerTypes: JSON.stringify(["酒店采购"]), keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId: "" });
  await t.customers.insert({ id: "f1", companyName: "Broken Launch Co", email: "info@f1.test", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.campaignJobs.insert({ id: "fj1", campaignId: "fc", customerId: "f1", status: "need_person", emailId: "", qualified: true, score: 80, reason: "", createdAt: new Date() });
  const fail = async () => ({ ok: false as const, error: "采集平台账户余额或月度额度不足，本次未启动、不会扣费。" });

  await personRound(u.id, "fc", { launch: fail, now });
  // 第二轮原来会拿空 run_id 再插一条同键记录（同客户、同空 source_url）→ 唯一键冲突 → 整体抛错
  await personRound(u.id, "fc", { launch: fail, now: now + 10_000 });
  const rows = (await t.leadSources.list({ where: eq(schema.leadSources.customerId, "f1") })).filter((r) => r.channel === "people_lookup");
  assert.equal(rows.length, 2, "两轮各记一条：LinkedIn、搜索");
  assert.deepEqual(rows.filter((r) => !r.runId).map((r) => r.evidence), [], "一条空 run_id 都不能留");
  assert.equal(new Set(rows.map((r) => r.runId)).size, 2, "两条记录的 run_id 必须互不相同");

  // 两步都试过就走「写信」，不让线索一直卡在找人阶段
  await personRound(u.id, "fc", { launch: fail, now: now + 20_000 });
  assert.equal((await t.campaignJobs.get("fj1"))!.status, "writing");
});

test("库里已有的空 run_id 脏记录不会再带崩车道：新轮次照常发起采集并往前走", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const now = Date.now();
  await t.campaigns.insert({ id: "dc2", status: "running", countries: "[]", buyerTypes: JSON.stringify(["酒店采购"]), keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId: "" });
  await t.customers.insert({ id: "d1", companyName: "Legacy Row Co", email: "info@d1.test", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.campaignJobs.insert({ id: "dj1", campaignId: "dc2", customerId: "d1", status: "need_person", emailId: "", qualified: true, score: 80, reason: "", createdAt: new Date() });
  // 事故现场留下的那一条：run_id=""、source_url=""、evidence={"stage":"done"}
  await t.leadSources.insert({ id: crypto.randomUUID(), customerId: "d1", runId: "", actorId: "", channel: "people_lookup", sourceUrl: "", evidence: JSON.stringify({ stage: "done" }), fields: "[]", confidence: "low", createdAt: new Date(now) });
  const calls: string[] = [];
  const launch = async (_u: string, call: { actorId: string }) => {
    calls.push(call.actorId);
    return { ok: true, runId: `legacy-${calls.length}` };
  };
  await personRound(u.id, "dc2", { launch, now });
  await personRound(u.id, "dc2", { launch, now: now + 10_000 });
  assert.deepEqual(calls, [DECISION_MAKERS.actorId], "第一轮正常发起，第二轮在等结果");
  const rows = await t.leadSources.list({ where: eq(schema.leadSources.customerId, "d1") });
  assert.equal(rows.filter((r) => !r.runId).length, 1, "只有原来那条脏记录，没有新增空 run_id");
  assert.equal((await t.campaignJobs.get("dj1"))!.status, "need_person");
});

test("收尾记录用固定键、只写一条：已经记过就不再插，也不再抛错", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const now = Date.now();
  await t.campaigns.insert({ id: "mc", status: "running", countries: "[]", buyerTypes: JSON.stringify(["酒店采购"]), keywords: "", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId: "" });
  // 0106：收件箱是个人的才会自动点名（这条用例本身只验「收尾记录只有一条」）
  await t.customers.insert({ id: "m1", companyName: "Done Already Co", email: "omar@m1.test", country: "Saudi Arabia", notes: "", contactName: "Omar Sebal", stage: "新线索", updatedAt: new Date() });
  await t.emails.insert({ id: "mm1", to: "omar@m1.test", from: "", subject: "x", text: "Dear Done Already team,\n\nX.", status: "draft", createdAt: new Date() });
  await t.campaignJobs.insert({ id: "mj1", campaignId: "mc", customerId: "m1", status: "drafted", emailId: "mm1", qualified: true, score: 80, reason: "", createdAt: new Date() });
  // 收尾记录已经存在（但对 lookupsOf 不可见，所以这条线索还要走一轮）
  await t.leadSources.insert({ id: crypto.randomUUID(), customerId: "m1", runId: "people-done", actorId: "", channel: "people_lookup", sourceUrl: "", evidence: JSON.stringify({ stage: "linkedin", runId: "people-done", ok: true }), fields: "[]", confidence: "low", createdAt: new Date(now) });

  const r = await personRound(u.id, "mc", { launch: async () => ({ ok: true, runId: "should-not-launch" }), now });
  assert.equal(r.upgraded, 1, "找到名字就把待确认草稿的称呼改掉");
  assert.match((await t.emails.get("mm1"))!.text, /^Hi Omar,/);
  const done = (await t.leadSources.list({ where: eq(schema.leadSources.customerId, "m1") })).filter((s) => s.runId === "people-done");
  assert.equal(done.length, 1, "收尾记录只有一条");
});
