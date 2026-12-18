import assert from "node:assert/strict";
import { after, before, test, mock } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, createUser, createTestBrand, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { saveFileBytes } from "../lib/files-store";
import * as intake from "../app/api/company/intake/route";
import * as chat from "../app/api/chat/route";
import * as settings from "../app/api/settings/route";
import { STEP, onboardingTurn, profileStatus } from "../lib/onboarding";

let dir = "";
const env = { ...process.env };
before(async () => {
  await setupDb();
  dir = await mkdtemp(join(tmpdir(), "soho-profile-"));
  process.env.FILES_DIR = dir;
  process.env.MAIL_SEND_MODE = "redirect";
  process.env.DEEPSEEK_API_KEY = "test-only";
  process.env.DEEPSEEK_BASE_URL = "https://ai.example.test/v1";
});
after(async () => {
  mock.restoreAll();
  for (const key of ["FILES_DIR", "MAIL_SEND_MODE", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"]) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  await rm(dir, { recursive: true, force: true });
  await teardownDb();
});

function fakeAi(answer: (messages: string) => unknown) {
  return mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const result = answer(body.messages.map((m: { content: string }) => m.content).join("\n"));
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(result) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
}

test("导入：上传文件和粘贴文字一起识别，已有字段不覆盖", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  await tenant(u.id).companies.update(id, { description: "Keep this description." });
  const file = await saveFileBytes(u.id, { name: "catalog.txt", mime: "text/plain", companyId: id,
    bytes: Buffer.from("Test Brand manufactures inspection lamps. Attachment product: UV lamp.") });
  let material = "";
  const stub = fakeAi((text) => { material = text; return { product: "UV lamp", advantage: "Custom packaging", description: "Replacement" }; });
  try {
    const r = await call(intake.POST, "POST", "/api/company/intake", { cookie: u.cookie,
      body: { companyId: id, fileId: file.id, text: "Pasted supplement: custom packaging is available." } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(material, /Attachment product: UV lamp/);
    assert.match(material, /Pasted supplement/);
    const company = await tenant(u.id).companies.get(id);
    assert.equal(company?.description, "Keep this description.");
    assert.equal(company?.product, "UV lamp");
    assert.equal(company?.advantage, "Custom packaging");
  } finally { stub.mock.restore(); }
});

test("导入：不接受其他租户或其他公司的文件引用", async () => {
  const u = await createUser();
  const other = await createUser();
  const id = await createTestBrand(u);
  const otherId = await createTestBrand(u);
  for (const [owner, companyId] of [[other.id, ""], [u.id, otherId]]) {
    const file = await saveFileBytes(owner, { name: "private.txt", mime: "text/plain", companyId,
      bytes: Buffer.from("Private company profile information must never cross brands or users.") });
    const r = await call(intake.POST, "POST", "/api/company/intake", { cookie: u.cookie,
      body: { companyId: id, fileId: file.id, text: "Supplementary company materials for importing." } });
    assert.ok(r.status === 404 || r.status === 409, JSON.stringify(r.json));
  }
});

test("项目建档：附件完整正文进入事实提取，确认之前不写档案", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  await tenant(u.id).companies.update(id, { onboardingStep: STEP.ASK });
  const file = await saveFileBytes(u.id, { name: "full-profile.txt", mime: "text/plain", companyId: id,
    bytes: Buffer.from("Company brochure. ".repeat(300) + "TAIL_PRODUCT: inspection lamp"), textExcerpt: "short preview only" });
  let source = "";
  const stub = fakeAi((text) => {
    source += text;
    return text.includes("销售表达类字段") ? { description: "检测灯具制造商。", buyerPersonas: ["Industrial distributors"] }
      : { name: "Test Brand", industry: "Lighting", products: ["inspection lamp"], certifications: [], evidence: [] };
  });
  try {
    const r = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, message: "请根据附件整理公司档案", onboard: true, fileIds: [file.id] } });
    assert.equal(r.status, 200);
    assert.match(source, /TAIL_PRODUCT: inspection lamp/);
    const company = await tenant(u.id).companies.get(id);
    assert.equal(company?.product, "", "未确认不能写档案");
    assert.equal(company?.onboardingStep, STEP.REVIEW);
    assert.match(company?.onboardingData || "", /inspection lamp/);
  } finally { stub.mock.restore(); }
});

test("建档确认：完整档案字段及列表写入，而不是只保存七项", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  const company = (await tenant(u.id).companies.get(id))!;
  const draft = { name: "Test Brand", industry: "Lighting", products: ["UV lamp"], strengths: "Custom tooling",
    founded: "2012", categories: "inspection lighting", markets: ["Germany"], certifications: ["CE"],
    certificationsDetail: [{ name: "CE", source: "catalog.pdf p2" }],
    buyerPersonas: ["Industrial distributors"], applications: ["Factory inspection"],
    differentiators: "Application-specific optics", brandPositioning: "Inspection lighting supplier",
    deliveryCapabilities: "", contentExclusions: "产能未核实", contact: { contactName: "Amy", position: "Sales", email: "amy@example.com", whatsapp: "+8613800000000" },
    evidence: [{ field: "industry", quote: "Lighting", source: "catalog.pdf p1", status: "supported" }] };
  const result = await onboardingTurn({ company: { ...company, onboardingStep: STEP.REVIEW, onboardingData: JSON.stringify({ draft }) },
    answer: "确认", mailboxes: { total: 0, verified: 0 } });
  const patch = result.patch as Record<string, unknown>;
  assert.equal(patch.industry, "Lighting");
  assert.equal(patch.product, "UV lamp");
  assert.equal(patch.advantage, "Custom tooling");
  assert.equal(patch.foundedYear, 2012);
  assert.equal(patch.markets, '["Germany"]');
  assert.equal(patch.certifications, "CE");
  assert.equal(patch.senderName, "Amy");
  assert.match(String(patch.profileEvidence), /catalog.pdf p1/);
});

test("建档现状与参考一致：四个关键字段按官网、行业、介绍、优势计算", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  const company = (await tenant(u.id).companies.get(id))!;
  assert.equal(profileStatus({ ...company, industry: "Lighting", website: "https://example.com" }, { total: 0, verified: 0 }).filledFields, 2);
});

test("混合导入：本次粘贴网址优先，首页及 About/Products 内页与文件和文字都进入识别", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  await tenant(u.id).companies.update(id, { website: "https://old-brand.test" });
  const file = await saveFileBytes(u.id, { name: "brochure.txt", mime: "text/plain", companyId: id,
    bytes: Buffer.from("FILE_FACT: UV inspection lamps; website https://file-brand.test") });
  const visited: string[] = [];
  let combined = "";
  const allowLocal = process.env.SELF_CRAWL_ALLOW_LOCAL;
  process.env.SELF_CRAWL_ALLOW_LOCAL = "1";
  const stub = mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    const value = String(url);
    if (value.includes("ai.example.test")) {
      combined = JSON.parse(String(init?.body)).messages.map((m: { content: string }) => m.content).join("\n");
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ product: "UV lamp", industry: "Industrial lighting" }) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    }
    visited.push(value);
    if (value.endsWith("/robots.txt")) return new Response("User-agent: *\nAllow: /", { headers: { "content-type": "text/plain" } });
    const page = new URL(value).pathname;
    return new Response(`<html><head><title>Company ${page}</title></head><body><a href="/about">About</a><a href="/products">Products</a><main>WEB_FACT:${page} ${"Inspection lighting manufacturer. ".repeat(45)}</main></body></html>`,
      { headers: { "content-type": "text/html" } });
  });
  try {
    const r = await call(intake.POST, "POST", "/api/company/intake", { cookie: u.cookie,
      body: { companyId: id, fileId: file.id, text: "PASTED_FACT: custom packaging. 官网 https://current-profile.test" } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(combined, /FILE_FACT/);
    assert.match(combined, /PASTED_FACT/);
    assert.match(combined, /WEB_FACT:\/about/);
    assert.match(combined, /WEB_FACT:\/products/);
    assert.ok(visited.length >= 3);
    assert.ok(visited.every(url => new URL(url).hostname === "current-profile.test"), visited.join("\n"));
    assert.equal((await tenant(u.id).companies.get(id))?.website, "https://old-brand.test", "导入仍不能覆盖已填写官网");
  } finally {
    stub.mock.restore();
    if (allowLocal === undefined) delete process.env.SELF_CRAWL_ALLOW_LOCAL;
    else process.env.SELF_CRAWL_ALLOW_LOCAL = allowLocal;
  }
});

test("项目建档：只上传附件、不输入文字也可以生成草案", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  await tenant(u.id).companies.update(id, { onboardingStep: STEP.ASK });
  const file = await saveFileBytes(u.id, { name: "file-only.txt", mime: "text/plain", companyId: id,
    bytes: Buffer.from("File-only profile: Test Brand manufactures UV inspection lamps.") });
  const stub = fakeAi(text => text.includes("销售表达类字段") ? { description: "检测灯制造商。" }
    : { name: "Test Brand", industry: "Lighting", products: ["UV lamp"] });
  try {
    const r = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, message: "", onboard: true, fileIds: [file.id] } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await tenant(u.id).companies.get(id))?.onboardingStep, STEP.REVIEW);
  } finally { stub.mock.restore(); }
});

test("项目建档完整三轮：出草案、只改行业、确认后完整档案才落库", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  await tenant(u.id).companies.update(id, { onboardingStep: STEP.ASK });
  const stub = fakeAi(text => {
    if (text.includes("用户修改要求：")) return { industry: "Inspection lighting" };
    if (text.includes("销售表达类字段")) return { description: "检测灯具制造商。", strengths: "Custom optics", buyerPersonas: ["Industrial distributors"],
      applications: ["Factory inspection"], differentiators: "Application-specific optics", brandPositioning: "Inspection lighting supplier", contentExclusions: "产能未核实" };
    return { name: "Test Brand", industry: "Lighting", founded: "2012", categories: ["inspection lighting"], products: ["UV lamp"], markets: ["Germany"],
      certifications: [{ name: "CE", source: "User-provided information" }], contact: { name: "Amy", email: "amy@example.com" },
      evidence: [{ field: "products", quote: "UV lamp", source: "User-provided information" }] };
  });
  try {
    const first = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie, body: { companyId: id, onboard: true,
      message: "Test Brand manufactures UV lamp. Founded 2012. CE. Markets Germany. Contact Amy, amy@example.com." } });
    assert.equal(first.status, 200);
    const t = tenant(u.id);
    const conv = (await t.conversations.list())[0]!;
    const before = (await t.companies.get(id))!;
    const draft = JSON.parse(before.onboardingData).draft;
    assert.equal(before.product, "");
    const revision = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, conversationId: conv.id, message: "把行业改为 Inspection lighting", onboard: true } });
    assert.equal(revision.status, 200);
    const pending = (await t.companies.get(id))!;
    assert.equal(pending.industry, "", "修改草案不能提前保存");
    const revised = JSON.parse(pending.onboardingData).draft;
    assert.deepEqual(revised.products, draft.products);
    assert.deepEqual(revised.certificationsDetail, draft.certificationsDetail);
    const confirm = await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie,
      body: { companyId: id, conversationId: conv.id, message: "确认", onboard: true } });
    assert.equal(confirm.status, 200);
    const saved = (await t.companies.get(id))!;
    assert.equal(saved.onboardingStep, STEP.DONE);
    assert.equal(saved.industry, "Inspection lighting");
    assert.equal(saved.product, "UV lamp");
    assert.equal(saved.foundedYear, 2012);
    assert.equal(saved.markets, '["Germany"]');
    assert.equal(saved.certifications, "CE");
    assert.equal(saved.senderName, "Amy");
    assert.equal(saved.senderEmail, "amy@example.com");
    assert.match(saved.profileEvidence, /User-provided information/);
  } finally { stub.mock.restore(); }
});

test("旧版七字段草案：只修改行业也保留之前整理好的产品和来源", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  const company = (await tenant(u.id).companies.get(id))!;
  const stub = fakeAi(() => ({ industry: "Lighting" }));
  try {
    const r = await onboardingTurn({ company: { ...company, onboardingStep: STEP.REVIEW,
      onboardingData: JSON.stringify({ draft: { name: "Test Brand", product: "UV lamp", advantage: "Custom tooling", profileSource: "old-profile.pdf" } }) },
      answer: "行业改为 Lighting", mailboxes: { total: 0, verified: 0 } });
    const d = JSON.parse(r.session.data).draft;
    assert.deepEqual(d.products, ["UV lamp"]);
    assert.equal(d.strengths, "Custom tooling");
    assert.equal(d.profileSource, "old-profile.pdf");
  } finally { stub.mock.restore(); }
});

test("建档保存后的长字段仍能在公司管理正常编辑保存", async () => {
  const u = await createUser();
  const id = await createTestBrand(u);
  await tenant(u.id).companies.update(id, { onboardingStep: STEP.ASK });
  const stub = fakeAi(text => text.includes("销售表达类字段")
    ? { description: "Inspection lighting manufacturer.", brandPositioning: "Positioning ".repeat(100), deliveryCapabilities: "Delivery ".repeat(100), differentiators: "Optics ".repeat(450) }
    : { name: "Test Brand", industry: "Lighting ".repeat(35), categories: ["Inspection lighting ".repeat(25)], products: ["UV lamp"],
      contact: { name: "Amy ".repeat(35), position: "Sales ".repeat(35), whatsapp: "+1234567890".repeat(8) },
      certifications: Array.from({ length: 40 }, (_, i) => ({ name: `CERT-${i}-WITH-LONG-NAME`, source: "profile.txt" })) });
  try {
    await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie, body: { companyId: id, onboard: true, message: "请根据这些公司资料生成档案。" } });
    const conv = (await tenant(u.id).conversations.list())[0]!;
    await call(chat.POST, "POST", "/api/chat", { cookie: u.cookie, body: { companyId: id, conversationId: conv.id, onboard: true, message: "确认" } });
    const saved = (await tenant(u.id).companies.get(id))!;
    const edit = await call(settings.POST, "POST", "/api/settings", { cookie: u.cookie, body: { ...saved, action: "company.save" } });
    assert.equal(edit.status, 200, JSON.stringify(edit.json));
  } finally { stub.mock.restore(); }
});
