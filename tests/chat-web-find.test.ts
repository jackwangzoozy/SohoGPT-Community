import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { verifyOnSite, webFindCompanies } from "../lib/chat-web-find";
import { contactsFromHtml } from "../lib/actors/self-crawl";
import { sameBrandDomain } from "../lib/actors/leads";
import { chatToolGate, toolRisk, TOOL_DEFS } from "../lib/tools";
import { tenant } from "../lib/tenancy";
import { createUser, setupDb, teardownDb, userRow } from "./helpers";

before(setupDb);
after(teardownDb);

const noSite = async () => ({ ok: false, items: [], reason: "test" });

const co = (i: number, extra: Record<string, string> = {}) => ({
  companyName: `Riyadh Fitout ${i}`,
  website: `https://fitout${i}.sa`,
  city: "Riyadh",
  type: "fit-out contractor",
  summary: "利雅得办公室装修施工",
  email: i % 2 ? `projects@fitout${i}.sa` : "",
  phone: "+12025550112",
  whatsapp: "",
  contactName: i === 1 ? "Omar Saleh" : "",
  contactTitle: i === 1 ? "Managing Director" : "",
  sources: [`https://fitout${i}.sa/contact`],
  ...extra,
});

test("复现（0071）：对话里“找利雅得 50 家装修公司”不用再靠地图关键词：联网分几路找、去重、凑够数、写进客户看板、按新增家数扣积分", async () => {
  const u = await createUser(1000);
  const t = tenant(u.id);
  await t.customers.insert({ id: "old", companyName: "Riyadh Fitout 0", website: "https://fitout0.sa", email: "", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  let calls = 0;
  let n = 0;
  const find = async (input: { segment?: string; count?: number; exclude?: string[] }) => {
    calls++;
    assert.ok(input.exclude?.includes("fitout0.sa"), "看板里已有的告诉模型别再找");
    return Array.from({ length: 6 }, () => co(n++));
  };
  const r = await webFindCompanies(u.id, { need: "interior fit-out contractors", country: "Saudi Arabia", cities: ["Riyadh"], segments: ["office fit-out", "villa renovation"], count: 10 }, { find: find as never, crawl: noSite });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  assert.equal(r.data.found, 10);
  assert.ok(calls >= 2, "按细分方向分几路");
  assert.ok(!r.data.companies.some((c) => c.website === "https://fitout0.sa"), "已有的不重复");
  assert.equal(r.data.creditsCharged, 20);
  assert.equal((await userRow(u.id))!.credits, 980);
  const omar = (await t.customers.list({ limit: 50 })).find((c) => c.contactName === "Omar Saleh");
  assert.ok(omar, "负责人写进客户");
  assert.equal(omar!.source, "ai_web");
  assert.ok(r.data.companies.some((c) => c.contact.includes("Managing Director")));
});

test("找不够时如实说；联网失败不扣积分；积分不够只找付得起的", async () => {
  const u = await createUser(1000);
  const few = await webFindCompanies(u.id, { need: "x", country: "Saudi Arabia", count: 20 }, { find: (async () => [co(101), co(102)]) as never, crawl: noSite });
  assert.equal(few.ok && few.data.found, 2);
  assert.match(few.ok ? few.data.note : "", /只找到 2 家/);

  const down = await webFindCompanies(u.id, { need: "x", country: "Saudi Arabia", count: 5 }, { find: (async () => null) as never, crawl: noSite });
  assert.equal(down.ok, false);
  const before = (await userRow(u.id))!.credits;
  assert.equal(before, 1000 - 4);

  const poor = await createUser(5);
  const r = await webFindCompanies(poor.id, { need: "x", country: "Saudi Arabia", count: 10 }, { find: (async () => Array.from({ length: 10 }, (_, i) => co(200 + i))) as never, crawl: noSite });
  assert.equal(r.ok && r.data.found, 2, "5 积分只够 2 家");
});

test("web_find_companies 是付费工具：深度模式开着直接执行，关着拦住", () => {
  assert.equal(toolRisk("web_find_companies"), "paid");
  assert.equal(chatToolGate("paid", true), "run");
  assert.equal(chatToolGate("paid", false), "blocked");
  assert.ok(TOOL_DEFS.some((d) => d.function.name === "web_find_companies"));
});

test("复现（0071 验收）：ArchiSite 官网 archisite.sa 公开的 info@archi-site.test 是同品牌域名，要收；别家域名仍不收", () => {
  assert.equal(sameBrandDomain("archi-site.test", "archisite.sa"), true);
  assert.equal(sameBrandDomain("archisite.com.sa", "www.archisite.sa"), true);
  assert.equal(sameBrandDomain("wix.com", "archisite.sa"), false);
  assert.equal(sameBrandDomain("abc.com", "abc.sa"), false, "品牌名太短不算，避免误收");
  const html = `<a href="mailto:info@archi-site.test">mail</a> <p>webmaster@client017.test</p>`;
  assert.deepEqual(contactsFromHtml(html, "archisite.sa").emails, ["info@archi-site.test"]);
});

test("复现（0071 验收）：YOF 模型给的邮箱电话和官网现在挂的不一样 → 用官网的，并标核实状态", async () => {
  const yof = co(7, { companyName: "YOF", website: "https://client106.test", email: "old@client106.test", phone: "+966500000000" });
  const site = async () => ({ ok: true, reason: "", items: [{ emails: ["info@client106.test"], phone: "+12025550113" }] });
  const v = await verifyOnSite(yof, site);
  assert.equal(v.email, "info@client106.test");
  assert.equal(v.phone, "+12025550113");
  assert.equal(v.verified, "官网");

  const same = await verifyOnSite(yof, async () => ({ ok: true, reason: "", items: [{ emails: ["sales@client106.test", "old@client106.test"] }] }));
  assert.equal(same.email, "old@client106.test", "模型给的邮箱官网上也有，就保留");

  const empty = await verifyOnSite(yof, async () => ({ ok: true, reason: "", items: [{}] }));
  assert.equal(empty.email, "old@client106.test");
  assert.equal(empty.verified, "联网搜索（官网未见）");

  const rio = await verifyOnSite(yof, noSite);
  assert.equal(rio.verified, "官网打不开", "证书错误等打不开的官网要标出来，不能写已核实");
  assert.equal(rio.email, "old@client106.test");
});

test("对话找公司：返回的每家都带 verified，客户备注里写核实状态", async () => {
  const u = await createUser(100);
  const site = async (url: string) => (url.includes("fitout301") ? { ok: true, reason: "", items: [{ emails: ["hello@client027.test"] }] } : { ok: false, items: [], reason: "x" });
  const r = await webFindCompanies(u.id, { need: "x", country: "Saudi Arabia", count: 2 }, { find: (async () => [co(301), co(302)]) as never, crawl: site });
  assert.ok(r.ok);
  const list = r.data.companies;
  assert.equal(list.find((c) => c.company.endsWith("301"))!.verified, "官网");
  assert.equal(list.find((c) => c.company.endsWith("301"))!.email, "hello@client027.test");
  assert.equal(list.find((c) => c.company.endsWith("302"))!.verified, "官网打不开");
  assert.equal((r.data as { verifiedOnSite: number }).verifiedOnSite, 1);
  const rows = await tenant(u.id).customers.list({ limit: 10 });
  assert.match(rows.find((c) => c.companyName.endsWith("302"))!.notes ?? "", /核实：官网打不开/);
});

test("0085：第一家候选与核实进度在工具返回前可见", async () => {
  const u = await createUser();
  const stages: string[] = [];
  let seenBeforeCrawl = false;
  const deps = {
    find: async () => [co(300)],
    crawl: async () => { seenBeforeCrawl = stages.includes("打开官网核实"); return noSite(); },
    onProgress: async (p: {stage: string; companies: unknown[]; verified: number}) => {
      if (p.companies.length) stages.push(p.stage);
    },
  };
  const r = await webFindCompanies(u.id, { need: "example", country: "test", count: 1 }, deps);
  assert.equal(r.ok, true);
  assert.equal(seenBeforeCrawl, true, "不能等到整个工具结束才显示候选和阶段");
});
