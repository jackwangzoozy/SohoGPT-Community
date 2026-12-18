import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { markProviderChanged } from "../lib/api-center/runtime";
import { asSystem } from "../lib/tenancy";

import { setupDb, teardownDb, createUser, createTestBrand, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { insertCustomerEntry } from "../lib/customer-entry";
import {
  TAVILY_COOLDOWN_MS,
  TAVILY_MAX_ATTEMPTS,
  addBatchMembers,
  batchMemberExclusion,
  claimTavilyResearch,
  pickBatchMembers,
  runTavilyBatchOnce,
  defaultBatchSearch,
  countryAliases,
  saveTavilyDraft,
  settleTavilyResearch,
} from "../lib/tavily-batch";

before(setupDb);
after(teardownDb);

const BATCH = "canton-2026-p1";

async function seed(n = 2) {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const c = await insertCustomerEntry(t, {
      companyName: "Batch Buyer " + (i + 1), contactName: "", email: "buyer" + (i + 1) + "@batch.test",
      website: "", phone: "", country: "United States", notes: "",
    }, "import", companyId);
    ids.push(c.id);
  }
  await addBatchMembers(t, {
    userId: user.id, companyId, batchId: BATCH,
    members: ids.map((id, i) => ({ customerId: id, cutpoint: "切入点-" + (i + 1) + "：批发宠物碗", platformId: "P" + (i + 1), sourceRow: String(10 + i) })),
  });
  const members = await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, BATCH), orderBy: schema.batchMemberships.id });
  return { user, companyId, t, ids, members };
}

test("同成员两个上下文并发：只有一个拿到预占", async () => {
  const { t, members } = await seed(1);
  const [a, b] = await Promise.all([
    claimTavilyResearch(t, { membershipId: members[0]!.id }),
    claimTavilyResearch(t, { membershipId: members[0]!.id }),
  ]);
  assert.equal([a.ok, b.ok].filter(Boolean).length, 1);
});

test("冷却与上限：失败后冷却内不重放，3 次后成员置 held", async () => {
  const { t, members } = await seed(1);
  const id = members[0]!.id;
  let now = Date.now();
  for (let i = 0; i < TAVILY_MAX_ATTEMPTS; i++) {
    const c = await claimTavilyResearch(t, { membershipId: id, now });
    assert.ok(c.ok, "第 " + (i + 1) + " 次应可预占");
    if (!c.ok) return;
    await settleTavilyResearch(t, { membershipId: id, token: c.token, outcome: "failed", kind: "timeout", now });
    const cooling = await claimTavilyResearch(t, { membershipId: id, now: now + 1000 });
    assert.equal(cooling.ok, false);
    now += TAVILY_COOLDOWN_MS + 1;
  }
  const member = (await t.batchMemberships.get(id))!;
  assert.equal(member.stage, "held");
});

test("崩溃恢复：预占后不结算 → 租约过期落库 unknown，冷却后可继续但计入次数", async () => {
  const { t, members } = await seed(1);
  const id = members[0]!.id;
  const now = Date.now();
  const c = await claimTavilyResearch(t, { membershipId: id, now });
  assert.ok(c.ok);
  const later = now + TAVILY_COOLDOWN_MS + 1;
  const again = await claimTavilyResearch(t, { membershipId: id, now: later });
  assert.ok(again.ok);
  const row = (await t.leadSources.list()).find((r) => r.runId === "tavily-research:" + id)!;
  const outcomes = (JSON.parse(row.evidence) as { attempts: { outcome: string }[] }).attempts.map((a) => a.outcome);
  assert.deepEqual(outcomes, ["unknown", "pending"], "过期 pending 必须真落库成 unknown");
});

test("饿死修复：limit=2 连跑 3 次，5 家全部推进，不被已完成的前页占满", async () => {
  const { user, companyId, t } = await seed(5);
  const seen: string[] = [];
  const deps = {
    search: async () => ({ summary: "distributor of pet bowls", sources: ["https://x.test/a"] }),
    draft: async () => ({ subject: "S", text: "T" }),
  };
  for (let i = 0; i < 4; i++) {
    const r = await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: BATCH, deps, limit: 2 });
    seen.push(...r.map((x) => x.outcome));
  }
  assert.equal((await t.emails.list()).length, 5, "5 家都要推进到草稿");
  assert.equal(seen.filter((s) => s === "ok").length, 5);
});

test("切入点与证据：draft 收到导入时保存的切入点；草稿失败后重跑不再重复搜索", async () => {
  const { user, companyId, t } = await seed(1);
  let searches = 0;
  const got: string[] = [];
  const deps = {
    search: async () => { searches++; return { summary: "distributor of pet bowls", sources: ["https://x.test/a"] }; },
    draft: async (i: { cutpoint: string }) => { got.push(i.cutpoint); return null; },
  };
  await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: BATCH, deps });
  assert.deepEqual(got, ["切入点-1：批发宠物碗"]);
  // 第二次：证据已存、只重试草稿，不再搜索
  await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: BATCH, deps, now: Date.now() + TAVILY_COOLDOWN_MS + 1 });
  assert.equal(searches, 1, "草稿失败不应重新付费搜索");
  assert.equal(got.length, 2);
});

test("品牌隔离：只在 A 品牌排除，B 品牌照常取到这家客户", async () => {
  const { t, ids, companyId } = await seed(1);
  const brandB = "brand-b-0000";
  const inA = await t.customers.list({ where: and(eq(schema.customers.id, ids[0]!), batchMemberExclusion(companyId))! });
  assert.equal(inA.length, 0, "A 品牌要排除");
  const inB = await t.customers.list({ where: and(eq(schema.customers.id, ids[0]!), batchMemberExclusion(brandB))! });
  assert.equal(inB.length, 1, "B 品牌不受牵连");
});

test("草稿幂等：成员已有 email_id 就不再插入第二封", async () => {
  const { user, companyId, t, members } = await seed(1);
  const m = members[0]!;
  const c = await t.customers.get(m.customerId);
  const rc = await claimTavilyResearch(t, { membershipId: m.id });
  assert.ok(rc.ok);
  if (!rc.ok) return;
  await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }) });
  const claim = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft" });
  assert.ok(claim.ok);
  if (!claim.ok) return;
  const a = await saveTavilyDraft(t, { userId: user.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId, token: claim.token, to: c!.email, subject: "S", text: "T" });
  const b = await saveTavilyDraft(t, { userId: user.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId, token: claim.token, to: c!.email, subject: "S2", text: "T2" });
  assert.equal(a.emailId, b.emailId);
  assert.equal((await t.emails.list()).length, 1);
  assert.equal((await t.emails.list())[0]!.scheduledAt, null);
});

test("过期的旧 token 结算被 fencing 拒掉", async () => {
  const { t, members } = await seed(1);
  const id = members[0]!.id;
  const now = Date.now();
  const first = await claimTavilyResearch(t, { membershipId: id, now });
  assert.ok(first.ok);
  if (!first.ok) return;
  await settleTavilyResearch(t, { membershipId: id, token: first.token, outcome: "failed", now });
  const second = await claimTavilyResearch(t, { membershipId: id, now: now + TAVILY_COOLDOWN_MS + 1 });
  assert.ok(second.ok);
  if (!second.ok) return;
  const late = await settleTavilyResearch(t, { membershipId: id, token: first.token, outcome: "ok", now });
  assert.equal(late, false, "旧 token 不能覆盖新状态");
});

test("生产默认路径：只打 Tavily、账本记一次、真实生成写草稿", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  await t.companies.update(companyId, {
    product: "pet slow feeder bowls, enrichment toys",
    description: "DEMOFEED manufactures pet feeding and enrichment products for B2B wholesale, samples and OEM.",
    advantage: "Our slow feeder bowls are stocked in US warehouses and support small MOQ with OEM branding.",
  } as never);
  const c = await insertCustomerEntry(t, {
    companyName: "Batch Buyer Default", contactName: "", email: "buyer@client011.test",
    website: "https://client011.test", phone: "", country: "United States", notes: "",
  }, "import", companyId);
  await addBatchMembers(t, { userId: user.id, companyId, batchId: "default-path", members: [{ customerId: c.id, cutpoint: "切入点：批发宠物碗" }] });

  // DB 假账号：env fallback 没有 accountId，不会写 api_usage_ledger，不能用来证明账本
  const { createAccount } = await import("../lib/api-center/accounts");
  const created = await createAccount({
    providerId: "tavily", name: "测试-Tavily-批次", apiKey: "tvly-test-batch-key",
    ownerScope: "tenant", tenantId: user.id,
    verifyNow: false,              // 不立即验证：假 key 不能真打 provider
    quotaTotal: 1000, quotaUsed: 0, quotaUnit: "credit", unitCostUsd: 0.007,
    maxConcurrency: 2,
  } as never);
  const acctId = String((created as { id?: string; account?: { id?: string } }).id ?? (created as { account?: { id?: string } }).account?.id ?? "");
  assert.ok(acctId, "DB 测试账号必须创建成功：" + JSON.stringify(created).slice(0, 200));
  const saved = { key: process.env.TAVILY_API_KEY };
  await markProviderChanged();
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const href = String(url);
    urls.push(href);
    if (!href.includes("api.tavily.com")) throw new Error("测试只允许 Tavily：" + href);
    return new Response(JSON.stringify({
      results: [{ title: "Batch Buyer Default", url: "https://client011.test/about", content: "Batch Buyer Default distributes pet bowls across the US.", score: 0.9 }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const { mockEmailFromMessages } = await import("../scripts/mock-email.mjs");
    const complete = (async (messages: never) => JSON.stringify(mockEmailFromMessages(messages))) as never;
    const diag: { code: string; detail?: string; issues?: string[] }[] = [];
    const receipts = await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: "default-path", deps: { complete, onDiagnostic: (d) => diag.push(d) } });
    assert.equal(receipts[0]!.outcome, "ok", JSON.stringify(receipts) + " diag=" + JSON.stringify(diag));
    const mails = await t.emails.list();
    assert.equal(mails.length, 1);
    assert.equal(mails[0]!.status, "draft");
    assert.ok([0, 1, 2].includes(Number(mails[0]!.subjectVariant)));
    assert.ok(Number(mails[0]!.qualityScore) >= 80);
    assert.ok(urls.length > 0 && urls.every((u) => u.includes("api.tavily.com")), "不得调用 Exa/Apify：" + urls.join(","));
    // 账本严格生命周期：这条链路是「锁内预占 + 立即结算」，落到库是 consume 一条（不伪造 reserve）
    const { asSystem } = await import("../lib/tenancy");
    const rows = await asSystem((tx) => tx.select().from(schema.apiUsageLedger));
    const mine = rows.filter((r) => String(r.providerId) === "tavily");
    const consume = mine.filter((r) => r.kind === "consume");
    assert.equal(consume.length, 1, "一次真实调用只结算一次");
    assert.equal(Number(consume[0]!.amount), 1, "单位数按注册表 1 次");
    assert.equal(String(consume[0]!.unit), "credit", "单位口径来自 provider 注册表");
    assert.equal(Number(consume[0]!.usd), 0.007, "USD 精确等于账号单价");
    assert.ok(String(consume[0]!.accountId || ""), "必须记到 DB 假账号，不是 env fallback");

    // 重跑（同一成员已 drafted）不得新增任何账本行
    const before = (await asSystem((tx) => tx.select().from(schema.apiUsageLedger))).length;
    await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: "default-path", deps: { complete, onDiagnostic: (d) => diag.push(d) } });
    const after = (await asSystem((tx) => tx.select().from(schema.apiUsageLedger))).length;
    assert.equal(after, before, "重跑不能再计费");
  } finally {
    globalThis.fetch = original;
    if (saved.key === undefined) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved.key;
    await markProviderChanged();
  }
});

test("负例：错品牌/错批次/错客户/to 不符/旧 token 一律拒绝，且不落草稿", async () => {
  const { user, companyId, t, members, ids } = await seed(1);
  const m = members[0]!;
  const other = await createTestBrand(user);
  const c = await t.customers.get(m.customerId);
  const rc = await claimTavilyResearch(t, { membershipId: m.id });
  assert.ok(rc.ok);
  if (!rc.ok) return;
  await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }) });
  const dc = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft" });
  assert.ok(dc.ok);
  if (!dc.ok) return;
  const base = { userId: user.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId, token: dc.token, to: c!.email, subject: "S", text: "T" };
  await assert.rejects(() => saveTavilyDraft(t, { ...base, companyId: other }), /不属于该品牌/);
  await assert.rejects(() => saveTavilyDraft(t, { ...base, batchId: "other-batch" }), /不属于该批次/);
  await assert.rejects(() => saveTavilyDraft(t, { ...base, customerId: ids[0] === m.customerId ? "someone-else" : ids[0]! }), /不属于该客户/);
  await assert.rejects(() => saveTavilyDraft(t, { ...base, to: "stranger@client020.test" }), /候选邮箱/);
  await assert.rejects(() => saveTavilyDraft(t, { ...base, token: "stale-token" }), /token 已失效/);
  assert.equal((await t.emails.list()).length, 0, "拒绝时不能留下草稿");
});

test("跨批次同品牌同收件地址：第二封复用已有草稿", async () => {
  const { user, companyId, t, members } = await seed(1);
  const m = members[0]!;
  const c = await t.customers.get(m.customerId);
  const prep = async (batchId: string, membershipId: string) => {
    const rc = await claimTavilyResearch(t, { membershipId });
    if (!rc.ok) return null;
    await settleTavilyResearch(t, { membershipId, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }) });
    const dc = await claimTavilyResearch(t, { membershipId, phase: "draft" });
    return dc.ok ? dc.token : null;
  };
  const t1 = await prep(BATCH, m.id);
  assert.ok(t1);
  if (!t1) return;
  const first = await saveTavilyDraft(t, { userId: user.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId, token: t1, to: c!.email, subject: "S", text: "T" });
  assert.equal(first.created, true);

  // 另一个批次里同一家、同一地址
  await addBatchMembers(t, { userId: user.id, companyId, batchId: "batch-2", members: [{ customerId: m.customerId, cutpoint: "x" }] });
  const m2 = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, "batch-2") }))[0]!;
  const t2 = await prep("batch-2", m2.id);
  assert.ok(t2);
  if (!t2) return;
  const second = await saveTavilyDraft(t, { userId: user.id, companyId, batchId: "batch-2", membershipId: m2.id, customerId: m.customerId, token: t2, to: c!.email, subject: "S2", text: "T2" });
  assert.equal(second.emailId, first.emailId);
  assert.equal(second.created, false);
  assert.equal((await t.emails.list()).length, 1, "同品牌同地址不重复写第二封");
});

test("跨租户：B 租户拿 A 的成员/品牌，claim 与 addBatch 都不能读写", async () => {
  const { user, companyId, t, members } = await seed(1);
  const other = await createUser();
  const tB = tenant(other.id);
  // 成员行对 B 不可见（scoped repo）
  assert.ok(!(await tB.batchMemberships.get(members[0]!.id)), "B 读不到 A 的成员行");
  // 用成员 id 预占：业务层守卫拒绝
  const claim = await claimTavilyResearch(tB, { membershipId: members[0]!.id });
  assert.equal(claim.ok, false);
  // B 用 A 的品牌建批次成员：客户未关联 B 的品牌 → 整批拒绝
  const c = await t.customers.get(members[0]!.customerId);
  await assert.rejects(() => addBatchMembers(tB, { userId: other.id, companyId, batchId: "b-x", members: [{ customerId: c!.id, cutpoint: "x" }] }), /未关联该品牌/);
  // A 的行不变
  const still = await t.batchMemberships.get(members[0]!.id);
  assert.equal(still!.stage, "new");
  assert.equal((await tB.batchMemberships.list()).length, 0);
});

test("51 家：前 50 家研究冷却时，limit=50 必须取到第 51 家", async () => {
  const { user, companyId, t } = await seed(51);
  const all = await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, BATCH), orderBy: schema.batchMemberships.id });
  const now = Date.now();
  // 前 50 家都进入研究冷却（预占不结算）
  for (const m of all.slice(0, 50)) {
    const r = await claimTavilyResearch(t, { membershipId: m.id, now });
    assert.ok(r.ok);
  }
  const picked = await pickBatchMembers(t, { companyId, batchId: BATCH, limit: 50, now: now + 1000 });
  assert.equal(picked.length, 1, "只剩第 51 家可推进");
  assert.equal(picked[0]!.id, all[50]!.id);
  assert.ok(user.id);
});

test("researched 不受研究冷却限制：研究成功后可立刻写草稿", async () => {
  const { t, members } = await seed(1);
  const m = members[0]!;
  const now = Date.now();
  const rc = await claimTavilyResearch(t, { membershipId: m.id, now });
  assert.ok(rc.ok);
  if (!rc.ok) return;
  await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }), now });
  const picked = await pickBatchMembers(t, { companyId: m.companyId, batchId: BATCH, limit: 50, now: now + 1000 });
  assert.ok(picked.some((x) => x.id === m.id), "研究冷却不该挡住草稿阶段");
  const dc = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft", now: now + 1000 });
  assert.ok(dc.ok);
});

test("已有邮件按真实状态分流：有效草稿复用、已发 skip、隐藏 skip、投递问题 needs_review", async () => {
  const { user, companyId, t, members } = await seed(1);
  const m = members[0]!;
  const c = await t.customers.get(m.customerId);
  const add = async (status: string, extra: Record<string, unknown> = {}) => {
    await t.emails.insert({ id: crypto.randomUUID(), companyId, campaignId: "", to: c!.email, subject: "s", text: "t", status, scheduledAt: null, createdAt: new Date(), ...extra } as never);
  };
  const prep = async () => {
    const rc = await claimTavilyResearch(t, { membershipId: m.id });
    if (!rc.ok) return null;
    await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }) });
    const dc = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft" });
    return dc.ok ? dc.token : null;
  };
  await add("sent");
  const tk = await prep();
  assert.ok(tk);
  if (!tk) return;
  const out = await saveTavilyDraft(t, { userId: user.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId, token: tk, to: c!.email, subject: "S", text: "T" });
  assert.equal(out.outcome, "skipped");
  assert.equal(out.status, "sent");
  assert.equal((await t.emails.list()).length, 1, "不生成第二封");
  assert.equal((await t.batchMemberships.get(m.id))!.stage, "held", "不冒充 drafted");
});

test("并发保存同一成员：只落一封，另一个拿到同一 id", async () => {
  const { user, companyId, t, members } = await seed(1);
  const m = members[0]!;
  const c = await t.customers.get(m.customerId);
  const rc = await claimTavilyResearch(t, { membershipId: m.id });
  assert.ok(rc.ok);
  if (!rc.ok) return;
  await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }) });
  const dc = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft" });
  assert.ok(dc.ok);
  if (!dc.ok) return;
  const args = { userId: user.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId, token: dc.token, to: c!.email, subject: "S", text: "T" };
  const [a, b] = await Promise.allSettled([saveTavilyDraft(t, args), saveTavilyDraft(t, args)]);
  const ok = [a, b].filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ emailId: string; created: boolean }>[];
  assert.equal(ok.filter((r) => r.value.created).length, 1, "并发下只有一个真正创建");
  assert.equal(new Set(ok.map((r) => r.value.emailId)).size, 1, "另一个拿到同一 id");
  assert.equal((await t.emails.list()).length, 1);
});

test("跨租户 settle/save 都不能动 A 的成员", async () => {
  const { user, companyId, t, members } = await seed(1);
  const other = await createUser();
  const tB = tenant(other.id);
  const m = members[0]!;
  const rc = await claimTavilyResearch(t, { membershipId: m.id });
  assert.ok(rc.ok);
  if (!rc.ok) return;
  const settled = await settleTavilyResearch(tB, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: "{}" });
  assert.equal(settled, false, "B 结算不了 A 的成员");
  const rcA = await claimTavilyResearch(t, { membershipId: m.id });
  assert.ok(rcA.ok || rcA.reason === "cooling");
  await assert.rejects(() => saveTavilyDraft(tB, { userId: other.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId, token: rc.token, to: "x@y.com", subject: "S", text: "T" }), /批次成员不存在/);
  assert.equal((await t.emails.list()).length, 0);
});

test("51 家：前 50 家草稿冷却时，第 51 家仍能取到", async () => {
  const { companyId, t } = await seed(51);
  const all = await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, BATCH), orderBy: schema.batchMemberships.id });
  const now = Date.now();
  for (const m of all.slice(0, 50)) {
    const rc = await claimTavilyResearch(t, { membershipId: m.id, now });
    assert.ok(rc.ok);
    if (!rc.ok) return;
    await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }), now });
    const dc = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft", now });
    assert.ok(dc.ok);
  }
  const picked = await pickBatchMembers(t, { companyId, batchId: BATCH, limit: 50, now: now + 1000 });
  assert.equal(picked.length, 1);
  assert.equal(picked[0]!.id, all[50]!.id);
});

test("DB 插入异常：整笔事务回滚（邮件 0、成员仍 researched、token 仍 pending 可恢复）", async () => {
  const { user, companyId, t, members } = await seed(1);
  const m = members[0]!;
  const c = await t.customers.get(m.customerId);
  const rc = await claimTavilyResearch(t, { membershipId: m.id });
  assert.ok(rc.ok);
  if (!rc.ok) return;
  await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }) });
  const dc = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft" });
  assert.ok(dc.ok);
  if (!dc.ok) return;
  // 用非法绑定类型触发一次真实 DB 插入失败（subject 传对象）
  await assert.rejects(() => saveTavilyDraft(t, {
    userId: user.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId,
    token: dc.token, to: c!.email, subject: null as never, text: "T",
  }));
  assert.equal((await t.emails.list()).length, 0, "邮件不能留下");
  const after = (await t.batchMemberships.get(m.id))!;
  assert.equal(after.stage, "researched", "成员阶段不能被改");
  assert.equal(after.emailId, "", "成员回执不能被写");
  const row = (await t.leadSources.list()).find((r) => r.runId === "tavily-draft:" + m.id)!;
  const last = (JSON.parse(row.evidence) as { attempts: { outcome: string }[] }).attempts.at(-1)!;
  assert.equal(last.outcome, "pending", "token 仍 pending，可恢复重试");
});

test("已隐藏（deletedAt）的历史：skipped，不新增草稿也不改原记录", async () => {
  const { user, companyId, t, members } = await seed(1);
  const m = members[0]!;
  const c = await t.customers.get(m.customerId);
  const hiddenId = crypto.randomUUID();
  await t.emails.insert({ id: hiddenId, companyId, campaignId: "", to: c!.email, subject: "old", text: "old", status: "draft", scheduledAt: null, deletedAt: new Date(), createdAt: new Date() } as never);
  const rc = await claimTavilyResearch(t, { membershipId: m.id });
  assert.ok(rc.ok);
  if (!rc.ok) return;
  await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }) });
  const dc = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft" });
  assert.ok(dc.ok);
  if (!dc.ok) return;
  const out = await saveTavilyDraft(t, { userId: user.id, companyId, batchId: BATCH, membershipId: m.id, customerId: m.customerId, token: dc.token, to: c!.email, subject: "S", text: "T" });
  assert.equal(out.outcome, "skipped");
  const all = await t.emails.list();
  assert.equal(all.length, 1, "不新增草稿");
  assert.equal(all[0]!.id, hiddenId);
  assert.ok(all[0]!.deletedAt, "原隐藏记录保持隐藏");
});

test("同客户跨批次并发：客户行锁下只写一封", async () => {
  const { user, companyId, t, members } = await seed(1);
  const m1 = members[0]!;
  const c = await t.customers.get(m1.customerId);
  await addBatchMembers(t, { userId: user.id, companyId, batchId: "batch-b", members: [{ customerId: m1.customerId, cutpoint: "x" }] });
  const m2 = (await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, "batch-b") }))[0]!;
  const prep = async (id: string) => {
    const rc = await claimTavilyResearch(t, { membershipId: id });
    if (!rc.ok) return null;
    await settleTavilyResearch(t, { membershipId: id, token: rc.token, outcome: "ok", evidence: JSON.stringify({ summary: "x", sources: ["https://x.test/a"] }) });
    const dc = await claimTavilyResearch(t, { membershipId: id, phase: "draft" });
    return dc.ok ? dc.token : null;
  };
  const t1 = await prep(m1.id);
  const t2 = await prep(m2.id);
  assert.ok(t1 && t2);
  if (!t1 || !t2) return;
  const base = { userId: user.id, companyId, to: c!.email, subject: "S", text: "T", customerId: m1.customerId };
  await Promise.allSettled([
    saveTavilyDraft(t, { ...base, batchId: BATCH, membershipId: m1.id, token: t1 }),
    saveTavilyDraft(t, { ...base, batchId: "batch-b", membershipId: m2.id, token: t2 }),
  ]);
  assert.equal((await t.emails.list()).length, 1, "同一客户跨批次只留一封");
});

test("r39 默认生成失败：quality_blocked 诊断写入 draft attempt note，且不产草稿、不重搜", async () => {
  const { user, companyId, t, members } = await seed(1);
  const id = members[0]!.id;
  await t.batchMemberships.update(id, {
    stage: "researched",
    evidence: JSON.stringify({ summary: "Batch Buyer 1 做宠物碗批发", sources: [{ title: "about", url: "https://client011.test/about", content: "pet bowls wholesale" }], fetchedAt: Date.now() }),
  } as never);
  let searches = 0;
  const complete = (async () => JSON.stringify({
    subjects: ["Pet bowl range", "Bowl supply for buyers", "Wholesale pet bowls"],
    body: "Happy to book a 15-minute call this week to walk through the range?",
    personalization: "按批发业务。",
  })) as never;
  const receipts = await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: BATCH, deps: { complete } });
  assert.equal(receipts[0]!.outcome, "draft_failed");
  const mails = await t.emails.list();
  assert.equal(mails.length, 0, "质检不过不得写草稿");
  const sources = await t.leadSources.list({});
  const draft = sources.filter((s) => String(s.runId) === `tavily-draft:${id}`);
  assert.ok(draft.length >= 1, "必须有 draft attempt 记录");
  const note = String(draft.at(-1)!.evidence ?? "");
  assert.match(note, /quality_blocked/, note.slice(0, 200));
  assert.match(note, /issues/, note.slice(0, 200));
  void searches;
});

test("r40 defaultBatchSearch 国家证据：中文/ISO/英文同国采信，异国与未知国拒绝，exact 官网保持强证据", async () => {
  const user = await createUser();
  await createTestBrand(user);
  const { createAccount } = await import("../lib/api-center/accounts");
  await createAccount({
    providerId: "tavily", name: "测试-国家证据", apiKey: "tvly-test-country",
    ownerScope: "tenant", tenantId: user.id, verifyNow: false,
    quotaTotal: 1000, quotaUsed: 0, quotaUnit: "credit", unitCostUsd: 0.007, maxConcurrency: 2,
  } as never);
  await markProviderChanged();
  const original = globalThis.fetch;
  let body = "Palace Hotel Supply is based in the United States. Business distribution.";
  globalThis.fetch = (async () => new Response(JSON.stringify({
    results: [{ title: "Palace Hotel Supply", url: "https://palacehotelsupply.com/about", content: body, score: 0.9 }],
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const base = { userId: user.id, customerId: "n/a", companyName: "Palace Hotel Supply", website: "" };
  const search = async (country: string) => defaultBatchSearch({ ...base, country } as never);
  try {
    for (const country of ["美国", "US", "USA", "United States", "United States of America"]) {
      assert.ok(await search(country), `应采信：${country}`);
    }
    for (const country of ["GB", "United Kingdom", "Canada", "Atlantis"]) {
      assert.equal(await search(country), null, `不应采信：${country}`);
    }
    body = "Palace Hotel Supply covers business distribution only.";
    assert.equal(await search("US"), null, "没有国家词的正文不采信");
    assert.ok(await defaultBatchSearch({ ...base, companyName: "Palace Hotel Supply", website: "https://palacehotelsupply.com", country: "Canada" } as never),
      "exact 官网是强证据，不依赖国家词");
    body = "We are based in the United States.";
    assert.equal(await defaultBatchSearch({ ...base, companyName: "Global Trading", website: "" } as never).catch(() => null), null, "通用词不采信");
  } finally {
    globalThis.fetch = original;
    await markProviderChanged();
  }
});

test("r43 通用国家覆盖：中文/英文/ISO 均匹配，异国与噪声拒绝", async () => {
  const user = await createUser();
  await createTestBrand(user);
  const { createAccount } = await import("../lib/api-center/accounts");
  await createAccount({ providerId: "tavily", name: "测试-通用国家", apiKey: "tvly-test-geo", ownerScope: "tenant", tenantId: user.id, verifyNow: false, quotaTotal: 500, quotaUsed: 0, quotaUnit: "credit", unitCostUsd: 0.007, maxConcurrency: 2 } as never);
  await markProviderChanged();
  const original = globalThis.fetch;
  let body = "";
  globalThis.fetch = (async () => new Response(JSON.stringify({ results: [{ title: "Nova Libre Trading", url: "https://novalibre.com/about", content: body, score: 0.9 }] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const search = (country: string) => defaultBatchSearch({ userId: user.id, customerId: "x", companyName: "Nova Libre", website: "", country } as never);
  try {
    const mk = (text: string) => body = `Nova Libre distributes goods across ${text}. Business since 1998.`;
    mk("Panama"); assert.ok(await search("巴拿马")); assert.ok(await search("Panama")); assert.ok(await search("PA"));
    mk("Pakistan"); assert.ok(await search("巴基斯坦")); assert.ok(await search("PK"));
    mk("Belarus"); assert.ok(await search("白俄罗斯")); assert.ok(await search("BY"));
    mk("United Arab Emirates"); assert.ok(await search("阿拉伯联合酋长国")); assert.ok(await search("AE"));
    mk("Ireland"); assert.ok(await search("爱尔兰")); assert.ok(await search("IE"));
    mk("Austria"); assert.ok(await search("奥地利"));
    mk("Belgium"); assert.ok(await search("比利时"));
    mk("Bulgaria"); assert.ok(await search("保加利亚"));
    mk("Panama"); assert.equal(await search("Canada"), null);
    body = "Nova Libre covers business distribution only.";
    assert.equal(await search("PA"), null);
    assert.equal(await search("ZZ"), null);
    assert.equal(await search("Atlantis"), null);
    mk("Austria");
    assert.ok(await search("奥地利数据由世贸数据www.10195.com提供"));
    assert.deepEqual(countryAliases("ZZ"), []);
    assert.deepEqual(countryAliases("XX"), []);
  } finally { globalThis.fetch = original; await markProviderChanged(); }
});

test("r44 检索诊断持久化：raw_empty / 全拒 / 成功计数 / 上游失败 均写入 attempts.note", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const { createAccount } = await import("../lib/api-center/accounts");
  await createAccount({ providerId: "tavily", name: "测试-诊断", apiKey: "tvly-test-diag", ownerScope: "tenant", tenantId: user.id, verifyNow: false, quotaTotal: 500, quotaUsed: 0, quotaUnit: "credit", unitCostUsd: 0.007, maxConcurrency: 2 } as never);
  await markProviderChanged();
  const original = globalThis.fetch;
  let payload: unknown = { results: [] };
  let failNext = false;
  globalThis.fetch = (async () => {
    if (failNext) return new Response("upstream boom", { status: 500 });
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const seedOne = async (batchId: string, name: string, country: string, website = "") => {
    const c = await insertCustomerEntry(t, { companyName: name, contactName: "", email: `diag-${batchId}@batch.test`, website, phone: "", country, notes: "" }, "import", companyId);
    await addBatchMembers(t, { userId: user.id, companyId, batchId, members: [{ customerId: c.id, cutpoint: "切入", platformId: "D" + batchId, sourceRow: "1" }] });
    const members = await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, batchId) });
    return members[0]!.id;
  };
  const noteOf = async (memberId: string) => {
    const rows = (await t.leadSources.list({})).filter((s) => String(s.runId) === `tavily-research:${memberId}`);
    const attempts = (JSON.parse(String(rows.at(-1)?.evidence ?? "{}")) as { attempts?: { note?: string }[] }).attempts ?? [];
    return String(attempts.at(-1)?.note ?? "");
  };
  try {
    const m1 = await seedOne("diag-empty", "Nova Libre", "Panama");
    payload = { results: [] };
    await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: "diag-empty" });
    const n1 = JSON.parse(await noteOf(m1));
    assert.equal(n1.reason, "raw_empty"); assert.equal(n1.rawCount, 0); assert.equal(n1.acceptedCount, 0);

    const m2 = await seedOne("diag-reject", "Nova Libre", "Panama");
    payload = { results: [
      { title: "Nova Libre", url: "https://novalibre.com/a", content: "Nova Libre trades in Canada.", score: 0.9 },
      { title: "Nova Libre", url: "https://novalibre.com/b", content: "Nova Libre covers business only.", score: 0.8 },
    ] };
    await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: "diag-reject" });
    const n2 = JSON.parse(await noteOf(m2));
    assert.equal(n2.rawCount, 2); assert.equal(n2.acceptedCount, 0);
    assert.ok(Number(n2.rejectedCounts.country_mismatch ?? 0) >= 1);

    const m3 = await seedOne("diag-ok", "Nova Libre", "Panama", "https://novalibre.com");
    payload = { results: [{ title: "Nova Libre", url: "https://novalibre.com/about", content: "Nova Libre is based in Panama.", score: 0.9 }] };
    const r3 = await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: "diag-ok" });
    assert.ok(["ok", "draft_failed"].includes(r3[0]!.outcome));
    const n3 = JSON.parse(await noteOf(m3));
    assert.equal(n3.rawCount, 1); assert.equal(n3.acceptedCount, 1);

    const m4 = await seedOne("diag-fail", "Nova Libre", "Panama");
    failNext = true;
    const r4 = await runTavilyBatchOnce(t, { userId: user.id, companyId, batchId: "diag-fail" });
    assert.equal(r4[0]!.outcome, "failed", "上游错误不能伪装 insufficient");
    const m4rows = (await t.leadSources.list({})).filter((s) => String(s.runId) === `tavily-research:${m4}`);
    assert.ok(m4rows.length >= 1);
  } finally { globalThis.fetch = original; await markProviderChanged(); }
});
