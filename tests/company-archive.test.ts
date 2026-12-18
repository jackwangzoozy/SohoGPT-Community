import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chatToolGate, runTool, type ToolCtx } from "../lib/tools";
import { tenant } from "../lib/tenancy";
import { createTestBrand, createUser, setupDb, teardownDb, type TestUser } from "./helpers";

let user: TestUser;
before(async () => {
  await setupDb();
  user = await createUser();
});
after(teardownDb);

const ctx = (companyId: string): ToolCtx => ({
  userId: user.id,
  conversationId: "company-archive-conversation",
  companyId,
  callId: "call-1",
  signal: new AbortController().signal,
});

test("项目对话里说到的公司信息会写进公司档案，没传的字段保持原样", async () => {
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  await t.companies.update(companyId, { product: "旧产品", advantage: "十年交期稳定" });

  const result = await runTool(
    "save_company",
    JSON.stringify({ product: "宠物美容工具", website: "https://demofeed.com", name: "" }),
    ctx(companyId),
  );
  assert.equal(result.ok, true);

  const company = await t.companies.get(companyId);
  assert.equal(company?.product, "宠物美容工具");
  assert.equal(company?.website, "https://demofeed.com");
  // 没传（或传空）的字段不能被清空
  assert.equal(company?.advantage, "十年交期稳定");
});

test("普通对话（没有绑定公司）不允许写公司档案，也不会顺手改到别人公司", async () => {
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  await t.companies.update(companyId, { product: "保持原样" });

  const result = await runTool("save_company", JSON.stringify({ product: "不该写进去" }), ctx(""));
  assert.equal(result.ok, false);

  const company = await t.companies.get(companyId);
  assert.equal(company?.product, "保持原样");
});

test("记公司档案不需要弹确认框，其它写操作照旧要确认", () => {
  assert.equal(chatToolGate("write", false, "save_company"), "run");
  assert.equal(chatToolGate("write", false, "add_lead"), "confirm");
  assert.equal(chatToolGate("write", false, "save_draft"), "confirm");
  assert.equal(chatToolGate("read", false, "get_company"), "run");
});

test("普通对话读不到公司档案：不拿公司列表第一条顶替", async () => {
  await createTestBrand(user);
  const result = await runTool("get_company", JSON.stringify({}), ctx(""));
  assert.equal(result.ok, false);
  // 必须说清是「普通对话没绑公司」，而不是含糊的「尚未配置」——否则用户会以为档案丢了
  assert.match(result.error ?? "", /普通对话/);
});

test("自动任务没有 companyId 时仍读第一家公司（调度侧不受影响）", async () => {
  await createTestBrand(user);
  const result = await runTool("get_company", JSON.stringify({}), { ...ctx(""), mode: "scheduled" });
  assert.equal(result.ok, true);
});

test("普通对话不允许保存草稿：不盖第一家公司的署名，也不留孤儿草稿", async () => {
  await createTestBrand(user);
  const t = tenant(user.id);
  await t.customers.insert({
    id: "lead-plain", companyName: "Buyer", email: "buyer@plain.test", country: "US",
    notes: "", website: "", phone: "", stage: "新线索", source: "manual", updatedAt: new Date(),
  });
  const result = await runTool(
    "save_draft",
    JSON.stringify({ leadId: "lead-plain", subject: "Quick question", body: "Hi there, are you buying hotel supplies?" }),
    ctx(""),
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /普通对话/);
  // 关键：没有落到任何一家公司名下，也没有悄悄存一封邮件中心看不到的草稿
  assert.equal(await t.emails.count(), 0);
});
