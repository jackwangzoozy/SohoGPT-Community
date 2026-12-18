/**
 * 服务故障 ≠ 查无此人（2026-11-29 Codex 复核）。
 *
 * 两个洞：
 *   ① `aiFindEmailsTracked` 对「成功但没搜到」和「429/超时/额度/上游」都返回 `found[id] = []`，
 *      调用方只能靠 trace 猜，猜错就把一次平台抖动写成「这家没有邮箱」；
 *   ② `contactRound` 只要重试用尽就无条件把 job 置 `no_email` —— 那是**终态**，
 *      看板归「合格·查不到邮箱」，以后再也不会查。
 *
 * 现在：逐家失败清单（`failed`）决定 attempt 的 outcome；重试用尽且原因是服务故障时，
 * job 保持 `need_contact`（看板归「在补邮箱」），另落一条 `contact-hold:<campaignId>` 挂起记录 +
 * 一条 `contact_route`（outcome=held）说明，并停止重复处理（不无限循环）。
 * 冷却 30 分钟、最多 3 次的老规则不变。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer, type Server } from "node:http";
import { and, eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { contactRound, LOOKUP_SETTLE_MS } from "../lib/autopilot/tick";
import { insertCustomerEntry } from "../lib/customer-entry";
import { CONTACT_RETRY_MS, contactLookupKey } from "../lib/autopilot/contact-enrichment";
import { claimContactSearch, finishContactSearch } from "../lib/autopilot/contact-search-state";
import { markProviderChanged } from "../lib/api-center/runtime";
import { campaignStats } from "../lib/autopilot/campaign-stats";
import { buildCampaignDetail } from "../lib/autopilot/dashboard";
import { applyCampaignAction } from "../lib/autopilot/actions";
import { readContactHolds } from "../lib/autopilot/contact-search-state";
import { createTestBrand } from "./helpers";
import { decideCampaign } from "../lib/autopilot/budget";

process.env.TAVILY_API_KEY = "test-tavily-key";

let server: Server;
/** 每次 /search 请求的 query */
const queries: string[] = [];

before(async () => {
  await setupDb();
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const query = String(body.query || "");
      queries.push(query);
      res.setHeader("content-type", "application/json");
      // 补邮箱的查询串是按域名拼的（site:flaky.test …），公司名不一定在里面
      if (query.includes("flaky.test") || query.includes("Flaky Supply")) {
        // 平台限流：这是「没问成」，绝不能被当成「这家没有邮箱」
        res.statusCode = 429;
        res.end(JSON.stringify({ error: "rate limit exceeded" }));
        return;
      }
      // 成功但知识库里没有邮箱
      res.statusCode = 200;
      res.end(JSON.stringify({ results: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  process.env.TAVILY_API_BASE = `http://127.0.0.1:${address.port}`;
  await markProviderChanged();
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await teardownDb();
});

/** 一个只跑补邮箱的任务 + 若干「有官网、没邮箱」的合格线索 */
async function campaign(companies: { name: string; domain: string }[]) {
  const user = await createUser();
  const t = tenant(user.id);
  // 真实入口 `retry_email` 要求任务能解析到品牌，所以品牌用业务函数建、任务绑上去
  const companyId = await createTestBrand(user);
  await t.campaigns.insert({
    id: `c-${crypto.randomUUID()}`, status: "running", countries: "[]", buyerTypes: JSON.stringify(["hotel"]),
    keywords: "linen", excluded: "", budgetMode: "fixed_credits", budgetValue: 200, capCredits: 200, pace: "balanced",
    automation: "draft_only", smtpId: "", dailyCap: 20, createdAt: new Date(), autonomy: "draft", companyId,
  });
  const campaignId = (await t.campaigns.list())[0]!.id;
  for (const c of companies) {
    const lead = await insertCustomerEntry(t, { companyName: c.name, contactName: "", website: `https://${c.domain}`, email: "", phone: "", country: "United States", notes: "" }, "manual");
    await t.campaignJobs.insert({
      id: `j-${lead.id}`, campaignId, customerId: lead.id, status: "need_contact",
      qualified: true, score: 90, createdAt: new Date(),
    });
  }
  return { user, t, campaignId, row: (await t.campaigns.get(campaignId))! };
}

const holdRows = async (t: ReturnType<typeof tenant>, campaignId: string) =>
  (await t.leadSources.list()).filter((r) => r.runId === `contact-hold:${campaignId}`);

test("混合批次：一家成功空结果、一家 429 —— 只有成功那家判 no_email，429 的保留待办并挂起", async () => {
  const { t, campaignId, row } = await campaign([
    { name: "Empty Co", domain: "empty.test" },
    { name: "Flaky Supply", domain: "flaky.test" },
  ]);
  queries.length = 0;
  await contactRound(row, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now());

  const jobs = await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, campaignId) });
  const byCompany = async (name: string) => {
    const lead = (await t.customers.list()).find((c) => c.companyName === name)!;
    return { lead, job: jobs.find((j) => j.customerId === lead.id)! };
  };
  const empty = await byCompany("Empty Co");
  const flaky = await byCompany("Flaky Supply");

  /**
   * 收尾判定在「本轮查询之前」算，而且要求最后一步发起满 LOOKUP_SETTLE_MS（10 分钟），
   * 所以这一轮两家都还停在 need_contact。把发起事件的时间往前挪，等价于「过了一个 tick」，
   * 下一轮才看得出谁该收口、谁不能收口。
   */
  assert.equal(empty.job.status, "need_contact");
  assert.equal(flaky.job.status, "need_contact");
  const startedEv = (await t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, campaignId) }))
    .filter((e) => e.type === "contact_lookup_started").at(-1)!;
  await t.campaignEvents.update(startedEv.id, { createdAt: new Date(Date.now() - LOOKUP_SETTLE_MS - 1000) });
  await contactRound(row, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now() + 1000);
  const jobs2 = await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, campaignId) });
  assert.equal(jobs2.find((j) => j.customerId === empty.lead.id)!.status, "no_email", "成功但没搜到 → 这才是「查不到邮箱」");
  assert.equal(jobs2.find((j) => j.customerId === flaky.lead.id)!.status, "need_contact", "429 是服务故障，不能写进 no_email 终态");

  // 持久化的尝试结果：一个 empty、一个 error
  const attempts = await t.leadSources.list({ where: eq(schema.leadSources.channel, "contact_search") });
  const outcomeOf = (customerId: string) => {
    const rows = attempts.filter((r) => r.customerId === customerId && r.runId.startsWith("contact-search:"));
    const last = rows.at(-1);
    const parsed = last ? (JSON.parse(last.evidence) as { attempts: { outcome: string }[] }) : { attempts: [] };
    return parsed.attempts.at(-1)?.outcome;
  };
  assert.equal(outcomeOf(empty.lead.id), "empty");
  assert.equal(outcomeOf(flaky.lead.id), "error", "失败的家必须记 error（可重试），不是 empty（终态）");

  // 只失败过 1 次（上限 3 次）：还轮不到挂起，保持 need_contact 等冷却后重试 —— 这是正确的
  assert.equal((await holdRows(t, campaignId)).length, 0, "第一次故障先按冷却重试，不该立刻挂起");
});

test("连续 3 次服务故障：仍是 need_contact、只挂起一次、之后不再发请求（不无限循环）", async () => {
  const { user, t, campaignId, row } = await campaign([{ name: "Flaky Supply Two", domain: "flaky2.test" }]);
  queries.length = 0;
  const units = [{ country: "US", buyerType: "hotel" }];
  const lead = (await t.customers.list())[0]!;
  const key = contactLookupKey(lead);
  // 用业务接口把「三次失败」造出来（冷却 30 分钟是真实时钟，测试里不可能等，所以把时间点往前放）
  for (let i = 3; i >= 1; i--) {
    const at = Date.now() - i * (CONTACT_RETRY_MS + 60_000);
    const token = await claimContactSearch(user.id, campaignId, lead.id, key, at);
    assert.ok(token, `第 ${4 - i} 次预占应该成功`);
    await finishContactSearch(t, campaignId, lead.id, key, token, "error");
  }

  // 次数已用完：这一轮只做结论，不再发起查询
  await contactRound(row, units, ["linen"], new Set(), Date.now());
  const job = (await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, campaignId) }))[0]!;
  assert.equal(job.status, "need_contact", "服务故障用尽重试后仍然不是 no_email");
  assert.equal(queries.length, 0, "次数用完就该停手，不再重复收费");

  const holds = await holdRows(t, campaignId);
  assert.equal(holds.length, 1, "挂起记录只写一条（幂等）");
  assert.equal(holds[0]!.customerId, lead.id);
  assert.match(holds[0]!.evidence, /service_failure/);
  const events = await t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, campaignId) });
  assert.equal(events.filter((e) => e.type === "contact_route" && e.payload.includes("挂起")).length, 1, "挂起要有且只有一条说明");

  // 再跑两轮：仍不查、不再发事件、状态不变（不无限循环）
  await contactRound(row, units, ["linen"], new Set(), Date.now() + 1000);
  await contactRound(row, units, ["linen"], new Set(), Date.now() + 2000);
  assert.equal(queries.length, 0);
  assert.equal((await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, campaignId) }))[0]!.status, "need_contact");
  const later = await t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, campaignId) });
  assert.equal(later.filter((e) => e.type === "contact_route" && e.payload.includes("挂起")).length, 1);
});

test("历史上有一次故障、这次成功空结果：正常收敛成 no_email（不被历史 error 永久吊住）", async () => {
  const { user, t, campaignId, row } = await campaign([{ name: "Recover Co", domain: "recover.test" }]);
  queries.length = 0;
  const units = [{ country: "US", buyerType: "hotel" }];
  const lead = (await t.customers.list())[0]!;
  // 先造一次「30 分钟前失败过」的持久化记录（用业务接口，不直接写表）
  const key = contactLookupKey(lead);
  const earlier = Date.now() - CONTACT_RETRY_MS - 1000;
  const token = await claimContactSearch(user.id, campaignId, lead.id, key, earlier);
  assert.ok(token, "上一次预占应该成功");
  await finishContactSearch(t, campaignId, lead.id, key, token, "error");

  // 冷却已过：这次服务正常（200 空结果）→ 结论是「查不到邮箱」，应当收敛
  await contactRound(row, units, ["linen"], new Set(), Date.now());
  const afterFirst = queries.length;
  assert.ok(afterFirst > 0, "冷却已过 → 这一轮要真的发起查询（账号池内部可能重试几次，所以只断言「发了」）");
  // 收尾是在「本轮查询之前」算的，而且要等最后一步发起满 LOOKUP_SETTLE_MS 才判「各渠道都没有」，
  // 所以同轮不会立刻落 no_email —— 下一次 tick 才收敛。断言按真实时序写。
  // 「发起时间」记在事件上，用的是真实时钟；把这条事件的时间往前挪 11 分钟，等价于「等了一个 tick 间隔」。
  const started = (await t.campaignEvents.list({ where: eq(schema.campaignEvents.campaignId, campaignId) }))
    .filter((e) => e.type === "contact_lookup_started").at(-1)!;
  await t.campaignEvents.update(started.id, { createdAt: new Date(Date.now() - LOOKUP_SETTLE_MS - 1000) });
  await contactRound(row, units, ["linen"], new Set(), Date.now() + 1000);
  const job = (await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, campaignId) }))[0]!;
  assert.equal(job.status, "no_email", "最近一次是成功空结果，下一 tick 就该收敛，不能被历史 error 永久吊在 need_contact");
  assert.equal(queries.length, afterFirst, "收敛那一轮不再重复收费");
});

test("收尾与可见性：挂起算「待核查」而不是「正在补邮箱」，任务能收尾，页面给得出重开入口", async () => {
  const { user, t, campaignId, row } = await campaign([{ name: "Held Buyer", domain: "held.test" }]);
  const lead = (await t.customers.list())[0]!;
  const key = contactLookupKey(lead);
  for (let i = 3; i >= 1; i--) {
    const at = Date.now() - i * (CONTACT_RETRY_MS + 60_000);
    const token = await claimContactSearch(user.id, campaignId, lead.id, key, at);
    await finishContactSearch(t, campaignId, lead.id, key, token, "error");
  }
  await contactRound(row, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now());

  const jobs = await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, campaignId) });
  const people = await t.customers.list();
  const held = new Set((await readContactHolds(t, campaignId)).keys());

  // ① 统计口径（tick 的 judge 与页面都用它）：pending 归零 → 任务能收尾；但单独一档「待核查」
  const counts = campaignStats(jobs, [], people, held).unwritten;
  assert.equal(counts.email_hold, 1, "挂起必须单独一档");
  assert.equal(counts.pending, 0, "挂起不能再算「正在补邮箱」，否则任务永远收不了尾");
  assert.equal(counts.no_email, 0, "也不能冒充「确认没有邮箱」");
  assert.equal(counts.closed, 1);

  // ② 收尾判定（tick 用的就是 decideCampaign + 这个 pending 数）：只剩挂起时应当判定「达标收尾」
  const snapshot = {
    mode: "goal" as const, autonomy: "draft" as const, pace: "balanced" as const,
    balance: 1000, reserveCredits: 0, capCredits: 0, goalQualifiedLeads: 1, creditsSpent: 0,
    qualifiedCount: 1, dailyCapCredits: 0, creditsSpentToday: 0,
    dailyCapPerMailbox: 0, mailboxSentToday: 0, mailboxDailyLimit: 0, failureStreak: 0, hasCompany: true,
  };
  assert.equal(decideCampaign({ ...snapshot, pendingQualified: counts.pending }).type, "complete", "只剩挂起时任务能收尾");
  assert.equal(decideCampaign({ ...snapshot, pendingQualified: 1 }).type, "run", "对照：如果还按「在补邮箱」算，任务就永远收不了尾");

  // ③ 页面入口（真实 buildCampaignDetail）：同一份数字
  const detail = await buildCampaignDetail(t, campaignId);
  assert.ok(detail);
  assert.equal(detail.stats.unwritten!.email_hold, 1);
  assert.equal(detail.stats.unwritten!.pending, 0);

  // ④ 任务确实已结束过，然后真实调用 retry_email 能通过（以前只允许 done:goal）
  await t.campaigns.update(campaignId, { status: "done", pauseReason: "done:goal" });
  const res = await applyCampaignAction(t, user.id, campaignId, "retry_email");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await t.campaigns.get(campaignId))!.status, "running");
});

test("重开之后真的能再查一次：3 次旧失败不能把 contactAttemptAllowed 永久钉死", async () => {
  const { user, t, campaignId } = await campaign([{ name: "Retry Co", domain: "retry.test" }]);
  const lead = (await t.customers.list())[0]!;
  const key = contactLookupKey(lead);
  for (let i = 3; i >= 1; i--) {
    const at = Date.now() - i * (CONTACT_RETRY_MS + 60_000);
    const token = await claimContactSearch(user.id, campaignId, lead.id, key, at);
    await finishContactSearch(t, campaignId, lead.id, key, token, "error");
  }
  const campaignRow = (await t.campaigns.get(campaignId))!;
  await contactRound(campaignRow, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now());
  assert.equal((await holdRows(t, campaignId)).length, 1, "先挂起");

  // 真实动作入口：用户点「继续补这 N 家」→ 任务回到 running，并写下 email_retry 水位线
  await t.campaigns.update(campaignId, { status: "done", pauseReason: "done:goal" });
  const res = await applyCampaignAction(t, user.id, campaignId, "retry_email");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const retried = (await t.campaigns.get(campaignId))!;
  assert.equal(retried.status, "running");

  queries.length = 0;
  await contactRound(retried, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now());
  assert.ok(queries.length > 0, "重开之后必须真的再发一次查询（旧实现被 3 次旧 error 永久挡住）");
});
