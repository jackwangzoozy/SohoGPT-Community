/**
 * 补官网域名的花钱闸门（2026-11-29 复核后重做）。
 *
 * 三件必须在**数据库**里成立的事，这一份用例逐条钉住：
 *   ① 同一家同一时刻只有一个付费调用 —— 两个执行上下文同时补同一家，只有一个能进；
 *   ② 冷却 30 分钟、最多 3 次「真的发出去 / 结果未知」的请求；普通 tick 与重启都不清零；
 *   ③ 证据不足（`unverified`）用尽 → 挂起待核查（`domain-hold:`），**不许**写成
 *      「查无此司」（`tavily-miss:`），也不许自动无限重试；
 *      渠道级不可用（没配 / 额度 / 鉴权）不许当成功空结果，更不许每家公司撞一次。
 *
 * 数据全部用业务函数 `importCandidates()` 创建（`finalizeRun` 内部用的同一个），不直接 INSERT。
 * 真实并发语义在真实 Postgres 上跑（`TEST_DATABASE_URL`），进程内 Map 在这份用例里不起作用
 * —— 它调的是 `fillCustomsWebsiteBatch()`（不做进程内单飞）。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb, createUser, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { importCandidates } from "../lib/actors/leads";
import { CHANNELS } from "../lib/actors/catalog";
import { CompanyWebsiteError } from "../lib/search";
import { markProviderChanged } from "../lib/api-center/runtime";
import {
  DOMAIN_FILL_COOLDOWN_MS,
  claimDomainFill,
  fillCustomsWebsiteBatch,
  settleDomainFill,
} from "../lib/autopilot/customs-website";

process.env.TAVILY_API_KEY = "test-tavily-key";

before(async () => { await setupDb(); await markProviderChanged(); });
after(teardownDb);

const customs = CHANNELS.find((c) => c.id === "customs")!;
const MISS = "tavily-miss:";
const HOLD = "domain-hold:";

/** 一条海关买家候选（只有公司名，没有官网）；sourceUrl 必须逐家不同，否则会被 matchCustomer 并成一家 */
function buyer(name: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return {
    companyName: name, website: "", emails: [], phone: "", country: "United States",
    sourceUrl: `https://www.importyeti.com/supplier/${slug}`, evidence: {}, fields: [],
    confidence: "medium" as const, reasons: [], tags: ["海关线索"], nameInferred: false, text: "",
  };
}

async function seed(userId: string, names: string[]) {
  const t = tenant(userId);
  await importCandidates(t, { id: `run-${crypto.randomUUID()}`, actorId: "silentflow/importyeti-scraper", channel: customs }, names.map(buyer), []);
  return t;
}

const markers = async (t: ReturnType<typeof tenant>, prefix: string) =>
  (await t.leadSources.list()).filter((r) => String(r.sourceUrl).startsWith(prefix));

const attemptRow = async (t: ReturnType<typeof tenant>, leadId: string) =>
  (await t.leadSources.list()).find((r) => r.runId === `domain-fill:${leadId}`);

const outcomes = (evidence: string | undefined) =>
  (JSON.parse(evidence || "{}").attempts as { outcome: string }[]).map((a) => a.outcome);

test("两个执行上下文同时补同一家：只有一个拿到付费调用名额（数据库预占，不是内存 Map）", async () => {
  const user = await createUser();
  const t = await seed(user.id, ["Buyer001"]);
  const lead = (await t.customers.list())[0]!;
  const calls: string[] = [];
  const lookup = async (name: string) => { calls.push(name); return null; };
  // 两个独立的 tenant 句柄 = 两个执行上下文；batch 不做进程内单飞
  const a = tenant(user.id);
  const b = tenant(user.id);
  await Promise.all([fillCustomsWebsiteBatch(a, lookup, Date.now()), fillCustomsWebsiteBatch(b, lookup, Date.now())]);
  assert.equal(calls.length, 1, `同一家只能付一次钱（实际 ${calls.length} 次）`);
  assert.deepEqual(outcomes((await attemptRow(t, lead.id))?.evidence), ["miss"], "只留一条合法的零结果记录");
});

test("冷却 30 分钟：刚试过一次，普通 tick 不会再花钱；过了冷却才允许下一次", async () => {
  const user = await createUser();
  const t = await seed(user.id, ["Buyer001"]);
  const now = Date.now();
  let calls = 0;
  const flaky = async () => { calls++; throw new CompanyWebsiteError("upstream", "502"); };

  await fillCustomsWebsiteBatch(t, flaky, now);
  assert.equal(calls, 1);
  await fillCustomsWebsiteBatch(t, flaky, now + 1000);
  await fillCustomsWebsiteBatch(t, flaky, now + DOMAIN_FILL_COOLDOWN_MS - 1);
  assert.equal(calls, 1, "冷却期内不管 tick 多少次都不再查");
  await fillCustomsWebsiteBatch(t, flaky, now + DOMAIN_FILL_COOLDOWN_MS + 1);
  assert.equal(calls, 2);
});

test("证据不足（unverified）用尽 3 次 → 挂起待核查：不落 miss、之后不再自动查", async () => {
  const user = await createUser();
  const t = await seed(user.id, ["Buyer001"]);
  const lead = (await t.customers.list())[0]!;
  let calls = 0;
  const unverified = async () => { calls++; throw new CompanyWebsiteError("unverified", "只有目录页，证据不足"); };
  const now = Date.now();
  for (let i = 0; i < 3; i++) await fillCustomsWebsiteBatch(t, unverified, now + i * (DOMAIN_FILL_COOLDOWN_MS + 1));
  assert.equal(calls, 3, "最多 3 次实际请求");
  assert.deepEqual(outcomes((await attemptRow(t, lead.id))?.evidence), ["unverified", "unverified", "unverified"]);

  await fillCustomsWebsiteBatch(t, unverified, now + 4 * (DOMAIN_FILL_COOLDOWN_MS + 1));
  assert.equal(calls, 3, "第 4 次不再发请求");
  assert.equal((await markers(t, HOLD)).length, 1, "要落挂起标记");
  assert.equal((await markers(t, MISS)).length, 0, "证据不足不是「查无此司」，绝不能落永久 miss");
});

test("渠道级不可用（额度/未配置）：本批立刻收工，不逐家撞，也不记成「查无此司」", async () => {
  const user = await createUser();
  const t = await seed(user.id, ["Buyer001", "Buyer002", "Buyer003"]);
  let calls = 0;
  const quota = async () => { calls++; throw new CompanyWebsiteError("quota", "额度不足"); };
  await fillCustomsWebsiteBatch(t, quota, Date.now());
  assert.equal(calls, 1, `第一批撞到额度就收工（实际 ${calls} 次）`);
  assert.equal((await markers(t, MISS)).length, 0);
  assert.equal((await markers(t, HOLD)).length, 0, "渠道不可用不是这家的问题，不能挂起这家");
});

test("崩溃恢复：预占后没结算 → 冷却期内不重放，冷却后按「结果未知」计入 3 次上限", async () => {
  const user = await createUser();
  const t = await seed(user.id, ["Buyer001"]);
  const lead = (await t.customers.list())[0]!;
  const now = Date.now();
  const claim = await claimDomainFill(t, lead.id, now);
  assert.equal(claim.ok, true);
  // 进程在预占后崩了：不结算

  let calls = 0;
  const lookup = async () => { calls++; return null; };
  await fillCustomsWebsiteBatch(t, lookup, now + 60_000);
  assert.equal(calls, 0, "冷却期内不能立刻重放（那笔钱可能已经花了）");
  await fillCustomsWebsiteBatch(t, lookup, now + DOMAIN_FILL_COOLDOWN_MS + 1);
  assert.equal(calls, 1, "冷却后可以继续，不会永久锁死");
  const row = await attemptRow(t, lead.id);
  assert.deepEqual(outcomes(row?.evidence), ["unknown", "miss"], "超时的预占折叠成「未知」，并留下这次的合法零结果");
});

test("预占是幂等的：同一 token 结算两次不会重复计数", async () => {
  const user = await createUser();
  const t = await seed(user.id, ["Buyer001"]);
  const lead = (await t.customers.list())[0]!;
  const claim = await claimDomainFill(t, lead.id);
  assert.equal(claim.ok, true);
  if (!claim.ok) return;
  await settleDomainFill(t, lead.id, claim.token, "unverified");
  await settleDomainFill(t, lead.id, claim.token, "unverified");
  assert.deepEqual(outcomes((await attemptRow(t, lead.id))?.evidence), ["unverified"]);
});
