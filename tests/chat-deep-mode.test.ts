import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createUser, setupDb, teardownDb, userRow } from "./helpers";
import { tenant } from "../lib/tenancy";
import { DEEP_MODE_OFF, chatToolGate, toolRisk } from "../lib/tools";
import { findEmailsForLeads } from "../lib/chat-email-lookup";

before(setupDb);
after(teardownDb);

test("深度模式开着：采集、找邮箱直接执行，不再弹确认；没开：服务端拦住", () => {
  for (const name of ["run_channel", "call_actor", "search_leads", "find_emails"]) {
    assert.equal(toolRisk(name), "paid", name);
    assert.equal(chatToolGate(toolRisk(name), true), "run");
    assert.equal(chatToolGate(toolRisk(name), false), "blocked");
  }
  assert.equal(chatToolGate("read", false), "run");
  assert.equal(chatToolGate("write", true), "confirm", "写客户库、存草稿仍要用户确认");
  assert.match(DEEP_MODE_OFF.error!, /深度模式/);
});

test("找邮箱：查到的写回客户，每查到 1 家扣 2 积分，没查到的不扣", async () => {
  const u = await createUser(100);
  const t = tenant(u.id);
  for (const [id, name, website] of [["a", "Alpha Linen", "alpha.example"], ["b", "Beta Hotel Supply", "beta.example"], ["c", "No Site Co", ""]] as const) {
    await t.customers.insert({ id, companyName: name, email: "", website, country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  }
  let asked: string[] = [];
  const r = await findEmailsForLeads(u.id, {}, {
    find: async (sites) => {
      asked = sites.map((s) => s.id).sort();
      return { a: ["sales@alpha.example"], b: [] };
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(asked, ["a", "b"], "没官网的不查");
  assert.equal(r.ok && r.data.found, 1);
  assert.equal(r.ok && r.data.creditsCharged, 2);
  assert.equal((await t.customers.get("a"))!.email, "sales@alpha.example");
  assert.equal((await t.customers.get("b"))!.email, "");
  assert.equal((await userRow(u.id))!.credits, 98);
});

test("找邮箱：联网失败不扣积分；积分不够就不查", async () => {
  const u = await createUser(1);
  const t = tenant(u.id);
  await t.customers.insert({ id: "x", companyName: "X Co", email: "", website: "x.example", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  const poor = await findEmailsForLeads(u.id, {}, { find: async () => ({ x: ["a@x.example"] }) });
  assert.equal(poor.ok, false);
  assert.match(!poor.ok ? poor.error : "", /积分不足/);

  const rich = await createUser(50);
  await tenant(rich.id).customers.insert({ id: "y", companyName: "Y Co", email: "", website: "y.example", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  const failed = await findEmailsForLeads(rich.id, {}, { find: async () => null });
  assert.equal(failed.ok, false);
  assert.equal((await userRow(rich.id))!.credits, 50);
});

test("list_leads 给 AI 的客户带官网、邮箱、电话、来源，AI 才能像 sohobot 那样列表格", async () => {
  const { runTool } = await import("../lib/tools");
  const u = await createUser(10);
  await tenant(u.id).customers.insert({ id: "p1", companyName: "Example Boutique Hotel", email: "info@almashreq.example", phone: "+1 202 555 0111", website: "https://www.almashreq.example", sourceUrl: "https://www.almashreq.example/contact", country: "Saudi Arabia", notes: "", stage: "新线索", updatedAt: new Date() });
  const r = await runTool("list_leads", "{}", { userId: u.id, conversationId: "c" });
  const lead = (r.data as { leads: Record<string, string>[] }).leads[0]!;
  assert.equal(lead.email, "info@almashreq.example");
  assert.equal(lead.phone, "+1 202 555 0111");
  assert.equal(lead.website, "https://www.almashreq.example");
  assert.equal(lead.sourceUrl, "https://www.almashreq.example/contact");
});
