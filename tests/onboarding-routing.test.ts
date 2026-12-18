import assert from "node:assert/strict";
import { after, before, test, mock } from "node:test";
import { call, createUser, createTestBrand, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import * as chat from "../app/api/chat/route";
import * as conversations from "../app/api/conversations/route";
import { onboardingTurn, STEP } from "../lib/onboarding";

before(setupDb);
after(teardownDb);

const oldDraft = { name: "我的公司", website: "https://old.example.com", description: "附件是我们的产品手册", products: [] };
async function fixture(step = STEP.REVIEW as string) {
  const u = await createUser();
  const id = await createTestBrand(u);
  const data = JSON.stringify({ draft: oldDraft });
  await tenant(u.id).companies.update(id, { name: "DEMOFEED", product: "SAVED_PET_FEEDERS", industry: "Pet products",
    description: "SAVED_PROFILE_DESCRIPTION", advantage: "SAVED_CUSTOMIZATION", onboardingStep: step, onboardingData: data });
  return { u, id, data, company: (await tenant(u.id).companies.get(id))! };
}
function captureAi(reply = "已根据当前保存的档案回答。") {
  const env = { ...process.env };
  process.env.DEEPSEEK_API_KEY = "qa-routing";
  process.env.DEEPSEEK_BASE_URL = "https://routing.invalid/v1";
  process.env.AI_MOCK = "0";
  const prompts: string[] = [];
  const stub = mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    prompts.push(body.messages.map((m: { content: string }) => m.content).join("\n"));
    const answer = body.messages[0].content.includes("档案编辑") ? "{}" : reply;
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  return { prompts, restore() { stub.mock.restore(); for (const key of ["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "AI_MOCK"]) {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  } } };
}

test("新建项目不被公司遗留的待确认草案接管，实际请求使用已保存档案", async () => {
  const { u, id, data } = await fixture();
  const c = await call(conversations.POST, "POST", "/api/conversations", { cookie: u.cookie, body: { companyId: id } });
  const ai = captureAi();
  try {
    const r = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, conversationId: c.json.id, message: "介绍一下我们主营产品" } });
    assert.equal(r.status, 200);
    assert.ok(ai.prompts.some(p => p.includes("SAVED_PET_FEEDERS")), "普通项目消息没有走已保存档案上下文");
    assert.ok(ai.prompts.every(p => !p.includes("附件是我们的产品手册")), "旧草案混进了新对话");
    assert.equal((await tenant(u.id).companies.get(id))?.onboardingData, data, "新对话改写了旧草案");
  } finally { ai.restore(); }
});

test("询问档案配置好了吗只报告已保存资料和草案状态，不调用修改模型", async () => {
  const { u, id, data } = await fixture();
  const ai = captureAi();
  try {
    const r = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, message: "公司档案配置好了吗", onboard: true } });
    assert.equal(ai.prompts.length, 0, "查询状态却调用模型修改草案");
    assert.match(String(r.json._text), /DEMOFEED/);
    assert.match(String(r.json._text), /已保存/);
    assert.doesNotMatch(String(r.json._text), /已按你的要求更新草案/);
    assert.equal((await tenant(u.id).companies.get(id))?.onboardingData, data);
  } finally { ai.restore(); }
});

test("已完成建档后询问状态不会重新收集资料或生成空草案", async () => {
  const { u, id } = await fixture(STEP.DONE);
  const ai = captureAi();
  try {
    const r = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, message: "公司档案配置好了吗" } });
    assert.equal(ai.prompts.length, 0);
    assert.match(String(r.json._text), /已保存/);
    assert.equal((await tenant(u.id).companies.get(id))?.onboardingStep, STEP.DONE);
  } finally { ai.restore(); }
});

test("公司建档已完成，重新分析客户不应误触发重建公司档案", async () => {
  const { u, id } = await fixture(STEP.DONE);
  const ai = captureAi();
  try {
    await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, message: "重新分析这个客户" } });
    assert.ok(ai.prompts.some(p => p.includes("SAVED_PET_FEEDERS")));
    assert.equal((await tenant(u.id).companies.get(id))?.onboardingStep, STEP.DONE);
  } finally { ai.restore(); }
});

test("过期旧草案不能用确认覆盖已经更新的公司档案", async () => {
  const { company } = await fixture();
  const r = await onboardingTurn({ company, answer: "确认", mailboxes: { total: 0, verified: 0 } });
  assert.equal(r.patch, undefined);
  assert.match(r.message, /旧草案|过期|重新/);
});

test("刷新原建档对话仍能继续回答，新项目对话不会接管它", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  const start = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
    body: { companyId: id, message: "配置公司档案", onboard: true, onboardStart: true } });
  assert.equal(start.status, 200);
  const t = tenant(u.id);
  const company = (await t.companies.get(id))!;
  const session = JSON.parse(company.onboardingData);
  assert.ok(session.conversationId);
  const prompts: string[] = [];
  const env = { ...process.env };
  process.env.DEEPSEEK_API_KEY = "qa-owner";
  process.env.AI_MOCK = "0";
  const stub = mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    prompts.push(String(init?.body));
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ name: "Test Brand", industry: "Lighting", products: ["UV lamp"] }) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    const answer = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, conversationId: session.conversationId, message: "我们生产 UV lamp，属于 Lighting 行业。" } });
    assert.equal(answer.status, 200);
    assert.ok(prompts.some(p => p.includes("抽取**事实**")), "刷新原对话后没续接建档");
    const review = (await t.companies.get(id))!;
    assert.equal(review.onboardingStep, STEP.REVIEW);
    assert.equal(JSON.parse(review.onboardingData).conversationId, session.conversationId);
    assert.ok(JSON.parse(review.onboardingData).profileFingerprint);
  } finally {
    stub.mock.restore();
    for (const key of ["DEEPSEEK_API_KEY", "AI_MOCK"]) { if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key]; }
  }
});

test("草案生成后其他入口更新档案，旧确认必须被版本检查拦截", async () => {
  const { company } = await fixture("");
  const started = await onboardingTurn({ company, answer: "", start: true, mailboxes: { total: 0, verified: 0 } });
  const session = JSON.parse(started.session.data);
  session.draft = { name: "DEMOFEED", product: "OLD_DRAFT_PRODUCT" };
  const result = await onboardingTurn({ company: { ...company, product: "NEW_SAVED_PRODUCT", onboardingStep: STEP.REVIEW,
    onboardingData: JSON.stringify(session) }, answer: "确认", mailboxes: { total: 0, verified: 0 } });
  assert.equal(result.patch, undefined);
  assert.equal(result.readOnly, true);
  assert.match(result.message, /过期/);
});

test("已显示过旧更新草案回复的项目，也不能继续被无版本旧草案接管", async () => {
  const { u, id } = await fixture();
  const c = await call(conversations.POST, "POST", "/api/conversations", { cookie: u.cookie, body: { companyId: id } });
  const ai = captureAi("已按你的要求更新草案：这是旧消息。");
  try {
    await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, conversationId: c.json.id, message: "第一句普通项目消息" } });
    await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, conversationId: c.json.id, message: "我们主要卖什么产品" } });
    assert.equal(ai.prompts.length, 2);
    assert.ok(ai.prompts[1].includes("SAVED_PET_FEEDERS"));
    assert.ok(!ai.prompts[1].includes("附件是我们的产品手册"));
  } finally { ai.restore(); }
});
