import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer, type Server } from "node:http";
import { setupDb, teardownDb, createUser, schema } from "./helpers";
import { eq } from "drizzle-orm";
import { findEmails } from "../lib/search";
import { tavilyFindEmails } from "../lib/search/tavily";
import { generationFixture } from "./autopilot-fixture";
import { draftPersonalized } from "../lib/autopilot/pipeline";
import { contactRound } from "../lib/autopilot/tick";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";

let server: Server;
const requests: { path: string; name: string; query: string }[] = [];
let finderHit = true;
let tavilyError = false;
let tavilyEmail = "sara@company.test";
before(async () => {
  await setupDb();
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      const url = new URL(req.url || "/", "http://localhost");
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ path: url.pathname, name: url.searchParams.get("full_name") || "", query: body.query || "" });
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/search") {
        res.statusCode = tavilyError ? 429 : 200;
        res.end(JSON.stringify(tavilyError ? { error: "rate limit" } : { results: [{ title: "Company contact", content: tavilyEmail, url: "https://company.test/team" }] }));
      } else res.end(JSON.stringify({ data: url.pathname === "/email-count" ? { total: 2, personal_emails: 1 } : url.pathname === "/email-finder" ? finderHit ? { value: "sara@company.test", verification: { status: "valid" } } : {} : { emails: [{ value: "other@company.test", verification: { status: "valid" } }] } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  process.env.HUNTER_API_BASE = process.env.TAVILY_API_BASE = `http://127.0.0.1:${address.port}`;
  process.env.HUNTER_API_KEY = process.env.TAVILY_API_KEY = "test-key";
  process.env.SOHOGPT_EMAIL_PROVIDER = "hunter";
});
after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await teardownDb(); });

test("1129 补邮箱只走 Tavily：skip 掉 tavily 就没有第二家可兜", async () => {
  const user = await createUser();
  requests.length = 0;
  const result = await findEmails({ domain: "company.test", company: "Company", personName: "Sara Noor", skip: ["tavily"], context: { tenantId: user.id } });
  // Hunter 已弃用：以前这里会退到 /email-finder 按姓名查，现在直接空手而归
  assert.equal(result.items.length, 0);
  assert.equal(requests.some((r) => r.path === "/email-finder"), false);
  assert.equal(requests.some((r) => r.path === "/domain-search"), false);
});

test("0109 公开网页定向搜索带姓名；供应商全失败不能伪装成查无结果", async () => {
  requests.length = 0;
  const result = await tavilyFindEmails({ domain: "company.test", company: "Company", personName: "Sara Noor" });
  assert.equal(result[0]?.email, "sara@company.test");
  assert.match(requests[0]!.query, /Sara Noor/);
  tavilyError = true;
  await assert.rejects(() => tavilyFindEmails({ domain: "company.test", company: "Company", personName: "Sara Noor" }));
});

test("1129 托管补全全链：网页只有旧公共邮箱，继续用 Tavily 按姓名补到个人邮箱并更新草稿", async () => {
  tavilyError = false;
  tavilyEmail = "sara@company.test";
  requests.length = 0;
  delete process.env.APIFY_TOKEN;
  process.env.LEAD_ENRICH = "off";
  process.env.LEAD_PEOPLE = "off";
  process.env.MAIL_SEND_MODE = "redirect";
  const f = await generationFixture();
  await f.t.customers.update(f.leadId, { website: "https://company.test", email: "info@company.test", contactName: "Sara Noor" });
  const draft = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", async (m) => JSON.stringify(mockEmailFromMessages(m)));
  assert.ok(draft?.id);
  const campaign = (await f.t.campaigns.get(f.campaignId))!;
  await contactRound(campaign, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now());
  const mail = (await f.t.emails.get(draft.id))!;
  // info@（通用）被更优的个人地址替换
  assert.equal(mail.to, "sara@company.test");
  assert.doesNotMatch(mail.text.split("\n")[0] || "", /Sara/, "找到候选邮箱不等于核验了负责人，暂不按人名称呼");
  assert.ok(requests.some((r) => r.path === "/search"));
  const searchesBefore = requests.filter((r) => r.path === "/search").length;
  await contactRound(campaign, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now());
  assert.equal(requests.filter((r) => r.path === "/search").length, searchesBefore, "重跑不重复查已补全的客户");
});

test("1129 高匹配客户也不再走付费追加两档，只轻量查公开邮箱", async () => {
  tavilyError = false;
  tavilyEmail = "info@company.test";
  finderHit = false;
  const f = await generationFixture();
  await f.t.customers.update(f.leadId, { website: "https://company.test", email: "info@company.test", contactName: "Sara Noor" });
  const draft = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", async (m) => JSON.stringify(mockEmailFromMessages(m)));
  assert.ok(draft?.id);
  const job = await f.t.campaignJobs.find(eq(schema.campaignJobs.emailId, draft.id));
  assert.ok(job);
  await f.t.campaignJobs.update(job.id, { score: 85, qualified: true });
  const campaign = (await f.t.campaigns.get(f.campaignId))!;
  const calls: string[] = [];
  const launch = async (_user: string, call: { actorId: string }) => { calls.push(call.actorId); return { ok: true, runId: `fake-${calls.length}` }; };
  await contactRound(campaign, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now(), false, { launch });
  await contactRound(campaign, [{ country: "US", buyerType: "hotel" }], ["linen"], new Set(), Date.now(), false, { launch });
  // neuralverge / blueskyscraper 两档已下线：再高分也不再起 actor，只翻官网 + Tavily
  assert.equal(calls.length, 0, "补邮箱不再启动付费 actor");
  assert.equal((await f.t.emails.get(draft.id))!.status, "draft");
});
