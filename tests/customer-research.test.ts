import assert from "node:assert/strict";
import { after, before, beforeEach, afterEach, test, mock } from "node:test";
import http from "node:http";
import { promises as dns } from "node:dns";
import type { AddressInfo } from "node:net";
import { call, createUser, createTestBrand, setupDb, teardownDb, type TestUser } from "./helpers";
import { POST as customers } from "../app/api/customers/route";
import { POST as drafts } from "../app/api/drafts/route";
import { tenant } from "../lib/tenancy";
import { prepareCustomerResearch, finishCustomerResearch, customerResearchIO, websiteIdentity } from "../lib/customer-research";
import { batchDraftCustomer } from "../lib/customer-batch-draft";
import { loadResearchSources } from "../lib/research";
import { clearActorCache, ProviderError } from "../lib/actors/provider";
import { actorStart } from "../lib/actors/runs";
import { checkRecipient } from "../lib/recipient-check";
import { ledgerSpend } from "../lib/api-center/quota";
import type { CrawlResult } from "../lib/actors/self-crawl";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";

let server: http.Server;
let searchItems: unknown[] = [];
let starts: { actor: string; input: Record<string, unknown>; cap: number }[] = [];
let providerStatus = "SUCCEEDED";
const runs = new Map<string, { status: string; items: unknown[] }>();
const bodyText = "Palace Hotel Supply is a hotel linen distributor in the United States. We supply hotel bed linen, towels and bedding to hotel buyers. ".repeat(12);
const good = (url = "https://palace-supply.example.com"): CrawlResult => ({ ok: true, items: [{ url, originalStartUrl: url, text: bodyText,
  metadata: { title: "Palace Hotel Supply" }, emails: ["buyer@palace-supply.example.com"], phone: "+1 202 555 0101" }], chars: bodyText.length, code: "", reason: "" });
const dead = (): CrawlResult => ({ ok: false, items: [], chars: 0, code: "dead", reason: "站点不存在" });

before(async () => {
  process.env.MAIL_SEND_MODE = "redirect"; process.env.MAIL_REDIRECT_TO = "qa@research.invalid";
  delete process.env.DEEPSEEK_API_KEY; delete process.env.AI_API_KEY;
  await setupDb();
  server = http.createServer((req, res) => {
    let raw = ""; req.on("data", c => raw += c); req.on("end", () => {
      const url = new URL(req.url || "/", "http://localhost"); const parts = url.pathname.replace(/^\/v2\//, "").split("/");
      const send = (data: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
      if (url.pathname === "/robots.txt") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("User-agent: *\nAllow: /\n"); }
      if (["/site", "/products"].includes(url.pathname)) { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(`<html><head><title>Palace Hotel Supply</title></head><body><h1>Palace Hotel Supply</h1><p>${bodyText}</p><a href="/products">Products</a></body></html>`); }
      if (parts[0] === "acts" && parts.length === 2) return send({ data: { username: "apify", name: "google-search-scraper", title: "Test search", taggedBuilds: { latest: { buildId: "research-build" } }, pricingInfos: [{ pricingModel: "PRICE_PER_DATASET_ITEM", pricePerUnitUsd: 0.005, unitName: "page" }] } });
      if (parts[0] === "actor-builds") return send({ data: { inputSchema: JSON.stringify({ type: "object", properties: { queries: { type: "string" }, maxPagesPerQuery: { type: "integer" }, mobileResults: { type: "boolean" } }, required: ["queries"] }) } });
      if (parts[0] === "acts" && parts[2] === "runs") {
        const id = `research-run-${starts.length + 1}`; const input = JSON.parse(raw || "{}");
        starts.push({ actor: parts[1], input, cap: Number(url.searchParams.get("maxTotalChargeUsd")) });
        runs.set(id, { status: providerStatus, items: structuredClone(searchItems) });
        return send({ data: { id, status: providerStatus, defaultDatasetId: `ds-${id}`, usageTotalUsd: providerStatus === "SUCCEEDED" ? 0.01 : null } }, 201);
      }
      if (parts[0] === "actor-runs") { const r = runs.get(parts[1]); return send({ data: { id: parts[1], status: r?.status || "FAILED", defaultDatasetId: `ds-${parts[1]}`, usageTotalUsd: r?.status === "SUCCEEDED" ? 0.01 : null } }); }
      if (parts[0] === "datasets") return send(runs.get(parts[1].replace(/^ds-/, ""))?.items || []);
      return send({}, 404);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  process.env.APIFY_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`;
  process.env.APIFY_API_TOKEN = "test-research-token"; process.env.ACTOR_QUEUE_WAIT_SECS = "0";
  process.env.ACTOR_WAIT_SECS = "0"; process.env.SOHOGPT_APIFY_MAX_CHARGE_USD_DAY = "10";
});
after(async () => { server.close(); await teardownDb(); });
beforeEach(() => {
  mock.method(dns, "resolveMx", async () => [{ priority: 10, exchange: "mx.test" }]);
  starts = []; runs.clear(); searchItems = []; providerStatus = "SUCCEEDED"; clearActorCache();
  process.env.LEAD_ENRICH = "on";
  const fetch = globalThis.fetch;
  mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.hostname, "127.0.0.1", `禁止调用其他搜索、邮箱验证或模型服务：${url.hostname}`);
    return fetch(input, init);
  });
});
afterEach(() => { mock.restoreAll(); delete process.env.EMAIL_VERIFY_URL; delete process.env.SELF_CRAWL_ALLOW_LOCAL; });

async function fixture(website = "https://palace-supply.example.com", email = "buyer@palace-supply.example.com") {
  const user: TestUser = await createUser(); const companyId = await createTestBrand(user); const t = tenant(user.id);
  await t.companies.update(companyId, { product: "hotel linen", advantage: "short hotel runs", buyerPersonas: '["hotel"]' });
  const r = await call(customers, "POST", "/api/customers", { cookie: user.cookie, body: { action: "create", companyId,
    companyName: "Palace Hotel Supply", email, website, phone: "+1 202 555 0101", country: "US", notes: "旧名单内容，不作为本次经营依据" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { user, companyId, t, id: (r.json.customer as { id: string }).id };
}
async function advance(f: Awaited<ReturnType<typeof fixture>>, max = 15) {
  let r;
  for (let i = 0; i < max; i++) { r = await prepareCustomerResearch(f.user.id, f.id, f.companyId); if (r.status !== "pending") return r; }
  throw new Error(`背调未在有限步数内结束：${JSON.stringify(r)}`);
}

test("有官网先自建抓取，不用 Apify；只使用本次网页，不混旧搜索与名单备注", async () => {
  const f = await fixture();
  await f.t.leadSources.insert({ id: crypto.randomUUID(), customerId: f.id, runId: "old", channel: "ai_research", sourceUrl: "https://wrong.test", evidence: JSON.stringify({ text: "OLD WRONG EVIDENCE" }), createdAt: new Date() });
  let calls = 0; mock.method(customerResearchIO, "crawl", async () => { calls++; return good(); });
  const r = await advance(f);
  assert.equal(r.status, "ready"); assert.equal(calls, 1); assert.equal(starts.length, 0); assert.equal(r.report.reservedUsd, 0);
  const scoped = await loadResearchSources(f.user.id, f.id, r.scope);
  assert.equal(scoped?.customer.notes, ""); assert.equal(scoped?.customer.contactName, "");
  assert.ok(scoped?.sources.every(s => String(s.evidence.text).includes("Palace Hotel Supply")));
  await finishCustomerResearch(f.user.id, f.id, f.companyId, r.token!, "verified", "已核实");
  assert.equal((await f.t.customers.list()).length, 1);
});

test("真实自建抓取器读取隔离 HTTP 官网并保存网页证据，不调用采集平台", async () => {
  process.env.SELF_CRAWL_ALLOW_LOCAL = "1";
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/site`;
  const f = await fixture(url);
  const r = await advance(f);
  assert.equal(r.status, "ready", JSON.stringify(r)); assert.equal(starts.length, 0);
  assert.ok(r.report.sources.some(s => s.url.includes("/products")));
  const scoped = await loadResearchSources(f.user.id, f.id, r.scope);
  assert.ok(scoped?.sources.some(s => String(s.evidence.text).includes("hotel linen distributor")));
});

test("无官网用公司名 Apify 搜索，候选抓取核对后补空官网，不导入别家公司，保留统一花费记录", async () => {
  const f = await fixture("");
  searchItems = [{ organicResults: [{ title: "Palace Hotel Supply", url: "https://palace-supply.example.com", description: "United States hotel linen distributor" }, { title: "Other Company", url: "https://other-research-0116.com", description: "unrelated" }] }];
  mock.method(customerResearchIO, "crawl", async (url: string) => good(url));
  const r = await advance(f);
  assert.equal(r.status, "ready", JSON.stringify(r)); assert.equal(starts.length, 1);
  assert.match(String(starts[0].input.queries), /Palace Hotel Supply.*United States/);
  assert.equal(starts[0].cap, 0.5);
  assert.equal((await f.t.customers.list()).length, 1, "搜索候选不创建额外客户");
  assert.equal((await f.t.customers.get(f.id))?.website, "https://palace-supply.example.com");
  const actorRuns = await f.t.actorRuns.list(); assert.equal(actorRuns.length, 1); assert.equal(actorRuns[0].importedAdded, 0);
  assert.ok((await ledgerSpend({ providerId: "apify", since: new Date(0) })).usd > 0, "花费仍走统一账本");
});

test("已有官网打不开时允许 Apify 补查；同名同国但无独立身份依据不能写成已核实", async () => {
  const f = await fixture();
  searchItems = [{ organicResults: [{ title: "Palace Hotel Supply", url: "https://another-palace-research-0116.com", description: "United States" }] }];
  mock.method(customerResearchIO, "crawl", async (url: string) => url.replace(/\/$/, "") === "https://palace-supply.example.com" ? dead() : ({ ...good(url), items: [{ url, originalStartUrl: url, text: bodyText, metadata: { title: "Palace Hotel Supply" } }] }));
  const r = await advance(f);
  assert.equal(r.status, "terminal"); assert.equal(r.report.outcome, "needs_review");
  assert.equal(starts.length, 2); assert.equal(r.report.reservedUsd, 1); assert.equal((await f.t.emails.list()).length, 0);
  assert.equal(websiteIdentity({ companyName: "Palace Hotel Supply", country: "US", email: "", phone: "" }, good().items, false).ok, false);
});

test("空搜索有明确无资料结论，重复请求及重启不增加两次机会和一美元上限", async () => {
  const f = await fixture("");
  mock.method(customerResearchIO, "crawl", async () => dead());
  const r = await advance(f);
  assert.equal(r.report.outcome, "no_evidence"); assert.equal(starts.length, 2); assert.equal(r.report.reservedUsd, 1);
  assert.equal((await prepareCustomerResearch(f.user.id, f.id, f.companyId)).status, "terminal");
  assert.equal(starts.length, 2);
});

test("平台运行中只读同一 run，完成后再推进，不重复启动", async () => {
  const f = await fixture(""); providerStatus = "RUNNING";
  mock.method(customerResearchIO, "crawl", async () => dead());
  const first = await prepareCustomerResearch(f.user.id, f.id, f.companyId); assert.equal(first.status, "pending");
  for (let i = 0; i < 3; i++) assert.equal((await prepareCustomerResearch(f.user.id, f.id, f.companyId)).status, "pending");
  assert.equal(starts.length, 1);
  for (const run of runs.values()) run.status = "SUCCEEDED";
  await prepareCustomerResearch(f.user.id, f.id, f.companyId);
  assert.equal(starts.length, 1);
});

test("启动结果未知保留预算并返回需核对，禁止自动重开或换服务", async () => {
  const f = await fixture(""); let attempts = 0;
  mock.method(actorStart, "run", async () => { attempts++; throw new ProviderError("timeout", "模拟响应丢失"); });
  const r = await advance(f);
  assert.equal(r.report.outcome, "needs_review"); assert.equal(r.report.reservedUsd, 0.5); assert.equal(attempts, 1);
  assert.equal((await prepareCustomerResearch(f.user.id, f.id, f.companyId)).status, "terminal"); assert.equal(attempts, 1);
});

test("同一家公司并发只抓一次，跨账号模式请求在任何抓取或付费前拒绝", async () => {
  const f = await fixture(); let release!: () => void; let calls = 0;
  const pause = new Promise<void>(resolve => release = resolve);
  mock.method(customerResearchIO, "crawl", async () => { calls++; await pause; return good(); });
  const first = prepareCustomerResearch(f.user.id, f.id, f.companyId);
  while (!calls) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await prepareCustomerResearch(f.user.id, f.id, f.companyId)).status, "pending");
  release(); assert.equal((await first).status, "ready"); assert.equal(calls, 1);
  const other = await createUser(); const otherBrand = await createTestBrand(other);
  const denied = await call(drafts, "POST", "/api/drafts", { cookie: other.cookie, body: { batch: true, researchMode: "website_apify", customerId: f.id, companyId: otherBrand } });
  assert.equal(denied.status, 404); assert.equal(calls, 1); assert.equal(starts.length, 0);
});

test("身份变更后不能使用旧网页快照评估或写信", async () => {
  const f = await fixture(); mock.method(customerResearchIO, "crawl", async () => good());
  const r = await advance(f);
  await call(customers, "POST", "/api/customers", { cookie: f.user.cookie, body: { action: "update", id: f.id, companyName: "Different Company" } });
  await assert.rejects(loadResearchSources(f.user.id, f.id, r.scope), /身份或官网已变化/);
});

test("新模式禁用外部邮箱验证和联网补资料，复用现有写信并保存证据与切入点", async () => {
  const f = await fixture(); mock.method(customerResearchIO, "crawl", async () => good());
  process.env.EMAIL_VERIFY_URL = "https://must-not-call.test/verify";
  await f.t.customers.update(f.id, { qualifiedBy: "user", qualified: true });
  const r = await batchDraftCustomer(f.user.id, f.id, f.companyId, async m => JSON.stringify(mockEmailFromMessages(m)), { researchMode: "website_apify" });
  assert.equal(r.status, "drafted", JSON.stringify(r)); assert.equal(r.research?.outcome, "drafted");
  assert.ok(r.research?.sources.length); assert.ok(r.research?.opportunity);
  const mail = (await f.t.emails.list())[0]; assert.equal(mail.status, "draft"); assert.equal(mail.scheduledAt, null); assert.equal(mail.campaignId, ""); assert.equal(mail.recipientRisk, "unknown");
  assert.equal(starts.length, 0);
  const recipient = await checkRecipient(f.t, "buyer@palace-supply.example.com", { externalVerification: false }); assert.equal(recipient.verified, undefined);
});

test("没有邮箱也完成官网核查，明确返回需补邮箱而不是跳过背调", async () => {
  const f = await fixture("https://palace-supply.example.com", "");
  let crawled = 0; mock.method(customerResearchIO, "crawl", async () => { crawled++; return good(); });
  const r = await batchDraftCustomer(f.user.id, f.id, f.companyId, undefined, { researchMode: "website_apify" });
  assert.equal(crawled, 1); assert.equal(r.status, "skipped"); assert.equal(r.research?.outcome, "needs_review");
  assert.match(r.reason, /经营资料已核实.*没有收件邮箱/); assert.equal((await f.t.emails.list()).length, 0);
});

test("平台故障与确实空结果分开：两轮均失败不能标成公司没有资料", async () => {
  const f = await fixture(""); providerStatus = "FAILED";
  const r = await advance(f);
  assert.equal(r.report.outcome, "failed"); assert.match(r.report.reason, /不能据此认定公司没有资料/);
  assert.equal(starts.length, 2); assert.equal(r.report.reservedUsd, 1);
});

test("禁止联系在任何抓取或付费前拦住，并持久化这家客户的回执", async () => {
  const f = await fixture();
  await f.t.suppressed.insert({ id: crypto.randomUUID(), email: "buyer@palace-supply.example.com", createdAt: new Date() });
  mock.method(customerResearchIO, "crawl", async () => { throw new Error("不应抓取"); });
  const r = await batchDraftCustomer(f.user.id, f.id, f.companyId, undefined, { researchMode: "website_apify" });
  assert.equal(r.status, "skipped"); assert.ok(r.research); assert.match(r.research.reason, /禁止联系/); assert.equal(starts.length, 0);
  assert.ok((await f.t.leadSources.list()).some(s => s.channel === "manual_research" && JSON.parse(s.evidence).reason.includes("禁止联系")));
});

test("抓取期间客户身份发生改变，不保存旧网页为新公司的证据", async () => {
  const f = await fixture(); let release!: () => void; let started = false;
  const waiting = new Promise<void>(resolve => release = resolve);
  mock.method(customerResearchIO, "crawl", async () => { started = true; await waiting; return good(); });
  const pending = prepareCustomerResearch(f.user.id, f.id, f.companyId);
  while (!started) await new Promise(resolve => setTimeout(resolve, 5));
  await call(customers, "POST", "/api/customers", { cookie: f.user.cookie, body: { action: "update", id: f.id, companyName: "Changed Identity" } });
  release(); const r = await pending;
  assert.equal(r.status, "terminal"); assert.equal(r.report.outcome, "failed");
  assert.equal((await f.t.leadSources.list()).filter(s => s.channel === "content").length, 0);
});
