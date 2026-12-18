/** 任务 8：客户详情 + 时间线 + 合并去重 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";
import { api, newUser } from "./api";
import { tenant } from "../lib/tenancy";
import type { TestUser } from "./helpers";

before(setupDb);
after(teardownDb);

type Item = { kind: string; title: string; detail?: string };

async function setup(u: TestUser) {
  const t = tenant(u.id);
  const a = await api("POST", "/api/customers", { cookie: u.cookie, body: { action: "create", companyName: "Acme Trading", email: "a@acme.com", website: "acme.com" } });
  const aId = (a.json.customer as { id: string }).id;
  // B：同一家公司的另一条线索（来自采集，带证据）
  const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
  await t.runs.insert({ id: runId, taskId: "task1", kind: "maps", status: "SUCCEEDED", input: JSON.stringify({ searchStringsArray: ["hotel linen"], locationQuery: "Riyadh" }), createdAt: new Date(Date.now() - 86400_000) });
  const bId = crypto.randomUUID();
  await t.customers.insert({ id: bId, companyName: "ACME Trading LLC", email: "sales@acme.com", website: "https://www.acme.com/", phone: "+966 555", stage: "报价中", source: runId, notes: "公开邮箱：sales@acme.com", updatedAt: new Date() });
  await t.campaignEvents.insert({ id: crypto.randomUUID(), campaignId: "camp-1", type: "lead_drafted", payload: JSON.stringify({ leadId: bId, company: "ACME" }), createdAt: new Date() });
  // 往来邮件
  await t.emails.insert({ id: crypto.randomUUID(), to: "a@acme.com", subject: "Offer A", status: "sent", createdAt: new Date(Date.now() - 3600_000) });
  await t.emails.insert({ id: crypto.randomUUID(), to: "sales@acme.com", subject: "Offer B", status: "sent", createdAt: new Date(Date.now() - 1800_000) });
  await t.emails.insert({ id: crypto.randomUUID(), to: "me@client050.test", from: "sales@acme.com", subject: "Re: Offer B", status: "received", createdAt: new Date() });
  await t.emails.insert({ id: crypto.randomUUID(), to: "other@client019.test", subject: "Unrelated", status: "sent", createdAt: new Date() });
  // 阶段变更
  await api("POST", "/api/customers", { cookie: u.cookie, body: { action: "update", id: aId, stage: "已联系" } });
  return { aId, bId, runId };
}

test("详情：字段 + 时间线（邮件/阶段/创建）+ 疑似重复", async () => {
  const u = await newUser();
  const { aId, bId } = await setup(u);
  const r = await api("GET", `/api/customers/${aId}`, { cookie: u.cookie });
  assert.equal(r.status, 200);
  const tl = r.json.timeline as Item[];
  assert.ok(tl.some((i) => i.kind === "email_out" && i.title.includes("Offer A")));
  assert.ok(!tl.some((i) => i.title.includes("Unrelated")), "无关邮件不进时间线");
  assert.ok(tl.some((i) => i.kind === "stage" && i.title.includes("新线索 → 已联系")));
  assert.ok(tl.some((i) => i.kind === "created"));
  const dups = r.json.duplicates as { id: string; reasons: string[] }[];
  assert.equal(dups[0]?.id, bId);
  assert.ok(dups[0]!.reasons.includes("网站相同"));
});

test("合并：副客户数据全部并入主客户后删除；时间线包含副客户的邮件/托管/采集证据", async () => {
  const u = await newUser();
  const { aId, bId } = await setup(u);
  const m = await api("POST", `/api/customers/${aId}/merge`, { cookie: u.cookie, body: { sourceId: bId } });
  assert.equal(m.status, 200, m.text);
  assert.equal(m.json.already, false);
  const c = m.json.customer as { email: string; altEmails: string; altWebsites: string; stage: string; phone: string; notes: string; companyName: string };
  assert.equal(c.email, "a@acme.com");
  assert.deepEqual(JSON.parse(c.altEmails), ["sales@acme.com"]);
  assert.deepEqual(JSON.parse(c.altWebsites), [], "acme.com 与 www.acme.com/ 同域名，去重");
  assert.equal(c.stage, "报价中", "取更靠后的阶段");
  assert.equal(c.phone, "+966 555", "主客户为空的字段取副客户");
  assert.match(c.notes, /合并自 ACME Trading LLC/);
  assert.match(c.notes, /公开邮箱：sales@acme.com/);
  assert.equal(c.companyName, "Acme Trading");

  assert.equal((await api("GET", `/api/customers/${bId}`, { cookie: u.cookie })).status, 404, "副客户已删除");

  const tl = (await api("GET", `/api/customers/${aId}`, { cookie: u.cookie })).json.timeline as Item[];
  assert.ok(tl.some((i) => i.title.includes("Offer B")), "副客户邮箱的去信并入");
  assert.ok(tl.some((i) => i.kind === "email_in" && i.title.includes("Re: Offer B")), "副客户的来信并入");
  assert.ok(tl.some((i) => i.kind === "autopilot"), "托管事件 leadId 已改指主客户");
  assert.ok(tl.some((i) => i.kind === "evidence" && i.detail?.includes("hotel linen")), "采集证据保留");
  assert.ok(tl.some((i) => i.kind === "merged"));
});

test("合并幂等：重复提交 / 10 个并发提交 → 只合并一次", async () => {
  const u = await newUser();
  const { aId, bId } = await setup(u);
  const rs = await Promise.all(Array.from({ length: 10 }, () => api("POST", `/api/customers/${aId}/merge`, { cookie: u.cookie, body: { sourceId: bId } })));
  assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join(","));
  assert.equal(rs.filter((r) => r.json.already === false).length, 1);
  const again = await api("POST", `/api/customers/${aId}/merge`, { cookie: u.cookie, body: { sourceId: bId } });
  assert.equal(again.json.already, true);
  const events = await tenant(u.id).customerEvents.list();
  assert.equal(events.filter((e) => e.type === "merged").length, 1);
  const c = await tenant(u.id).customers.get(aId);
  assert.equal((c!.notes.match(/合并自/g) ?? []).length, 1, "备注不重复拼接");
});

test("疑似重复：企业邮箱域名 = 对方网站域名 → 命中；免费邮箱域名相同 → 不命中", async () => {
  const u = await newUser();
  const mk = async (body: Record<string, string>) =>
    ((await api("POST", "/api/customers", { cookie: u.cookie, body: { action: "create", ...body } })).json.customer as { id: string }).id;
  const x = await mk({ companyName: "Riyadh Linen Co", email: "buyer@client085.test" });
  const y = await mk({ companyName: "Riyadh Linen LLC", website: "https://www.client085.test/" });
  await mk({ companyName: "Someone", email: "john@gmail.com" });
  const z = await mk({ companyName: "Other", email: "mary@gmail.com" });
  const dx = (await api("GET", `/api/customers/${x}`, { cookie: u.cookie })).json.duplicates as { id: string; reasons: string[] }[];
  assert.deepEqual(dx.map((d) => d.id), [y]);
  assert.deepEqual(dx[0]!.reasons, ["企业域名相同"]);
  const dz = (await api("GET", `/api/customers/${z}`, { cookie: u.cookie })).json.duplicates as unknown[];
  assert.equal(dz.length, 0, "gmail 不算同一家公司");
});

test("边界：自身合并 400；合并别人的客户 / 访问别人的客户 → 404；删除后 404", async () => {
  const u = await newUser();
  const other = await newUser();
  const { aId } = await setup(u);
  const theirs = await api("POST", "/api/customers", { cookie: other.cookie, body: { action: "create", companyName: "Theirs" } });
  const theirId = (theirs.json.customer as { id: string }).id;

  assert.equal((await api("POST", `/api/customers/${aId}/merge`, { cookie: u.cookie, body: { sourceId: aId } })).status, 400);
  assert.equal((await api("POST", `/api/customers/${aId}/merge`, { cookie: u.cookie, body: { sourceId: theirId } })).status, 404);
  assert.equal((await api("GET", `/api/customers/${theirId}`, { cookie: u.cookie })).status, 404);
  assert.equal((await api("GET", `/api/customers/${theirId}`, { cookie: other.cookie })).status, 200, "别人的客户没被合并/删除");

  assert.equal((await api("DELETE", `/api/customers/${aId}`, { cookie: u.cookie })).status, 200);
  assert.equal((await api("GET", `/api/customers/${aId}`, { cookie: u.cookie })).status, 404);
  assert.equal((await tenant(u.id).customerEvents.list()).filter((e) => e.customerId === aId).length, 0, "删除时一并清理客户事件");
});

test("彻底删除：背调记录与任务里的这条线索一并清掉，已发邮件保留", async () => {
  const u = await newUser();
  const t = tenant(u.id);
  const created = await api("POST", "/api/customers", { cookie: u.cookie, body: { action: "create", companyName: "Gone Ltd", email: "gone@buyer.test" } });
  const id = (created.json.customer as { id: string }).id;
  const campaignId = crypto.randomUUID();

  const now = new Date();
  await t.leadResearches.insert({ id: crypto.randomUUID(), customerId: id, business: "pet waterers", status: "ready", createdAt: now, updatedAt: now });
  await t.campaignJobs.insert({ id: crypto.randomUUID(), campaignId, customerId: id, status: "researched", qualified: false, createdAt: now });
  await t.emails.insert({ id: crypto.randomUUID(), to: "gone@buyer.test", subject: "Offer", status: "sent", createdAt: new Date() });

  assert.equal((await api("DELETE", `/api/customers/${id}`, { cookie: u.cookie })).status, 200);

  assert.equal((await t.customers.list()).filter((c) => c.id === id).length, 0, "客户行没了");
  assert.equal((await t.leadResearches.list()).filter((r) => r.customerId === id).length, 0, "背调记录跟着删（否则同一家公司再进来会命中旧背调）");
  assert.equal((await t.campaignJobs.list()).filter((j) => j.customerId === id).length, 0, "任务里不再挂着指向已删客户的线索");
  assert.equal((await t.emails.list()).filter((m) => m.to === "gone@buyer.test").length, 1, "发出去的信是发送记录，不跟着客户删");
});
