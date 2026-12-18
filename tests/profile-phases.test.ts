import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRevision, assembleDraft, buildSignature, composeMarketing, extractFacts, fitMaterial,
} from "../lib/profile-phases.mjs";

test("两阶段建档：先抽事实，再只把事实交给营销阶段，无来源认证和证据都过滤", async () => {
  const previousFetch = globalThis.fetch;
  const previous = { ...process.env };
  const calls: { model: string; messages: { content: string }[]; max_tokens: number; temperature: number }[] = [];
  process.env.DEEPSEEK_API_KEY = "test-profile-phases-key";
  process.env.DEEPSEEK_BASE_URL = "https://profile.test/v1";
  process.env.DEEPSEEK_MODEL_JUDGE = "facts-test";
  process.env.DEEPSEEK_MODEL_WRITE = "marketing-test";
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    const output = calls.length === 1 ? {
      name: "Example", industry: "Pet supplies", products: ["Pet feeder"],
      certifications: [{ name: "CE", source: "manual.pdf page 4" }, { name: "ISO9001" }],
      contact: { name: "Lily", email: "lily@example.test" },
      evidence: [{ field: "products", quote: "Pet feeder", source: "manual.pdf page 1" },
        { field: "markets", quote: "Europe" }],
    } : {
      description: "Pet feeder supplier", buyerPersonas: ["Pet product importers"],
      inferred: ["buyerPersonas", "certifications"],
    };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(output) } }] })}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  try {
    const stage1 = await extractFacts({ text: "PRIVATE ORIGINAL MATERIAL pet feeder", hint: "整理公司档案", sourceNames: ["manual.pdf"] });
    assert.ok(stage1);
    const stage2 = await composeMarketing({ facts: stage1.facts });
    assert.ok(stage2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, "facts-test");
    assert.equal(calls[0].temperature, 0);
    assert.equal(calls[0].max_tokens, 6000);
    assert.match(calls[0].messages[0].content, /事实抽取器/);
    assert.match(calls[1].messages[0].content, /外贸销售总监/);
    assert.equal(calls[1].model, "marketing-test");
    assert.doesNotMatch(calls[1].messages[1].content, /PRIVATE ORIGINAL MATERIAL/);
    assert.match(calls[1].messages[1].content, /Pet feeder/);
    assert.deepEqual(stage1.facts.certifications.map((record) => record.name), ["CE"]);
    assert.ok(stage1.evidence.every((record) => record.source || record.sourceUrl));
    assert.deepEqual(stage2.inferred, ["buyerPersonas"]);
    assert.equal(stage1.facts.contact.contactName, "Lily");
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

test("草案组装再次过滤无来源认证，旧格式认证数组仍可写入档案", () => {
  const draft = assembleDraft({
    facts: { name: "Example", certifications: [
      { name: "CE", source: "catalog.pdf page 2" },
      { name: "BSCI", sourceUrl: "https://example.test/quality" },
      { name: "ISO9001" },
    ] }, evidence: [], marketing: {}, marketingResult: null,
  });
  assert.deepEqual(draft.certifications, ["CE", "BSCI"]);
  assert.equal(draft.certificationsDetail[0].source, "catalog.pdf page 2");
  assert.ok(!("signatureImageId" in draft));
});

test("模型未配置时不发请求、不虚构事实；没有产品或行业的营销阶段直接留空", async () => {
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  const previousAlias = process.env.AI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.AI_API_KEY;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("不应调用模型"); };
  try {
    assert.equal(await extractFacts({ text: "Example company brochure" }), null);
    assert.equal(await composeMarketing({ facts: { name: "Example" } }), null);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    if (previousAlias === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previousAlias;
  }
});

test("认证条数和文本长度都按写入上限裁剪，并留下未写入数量", () => {
  const draft = assembleDraft({
    facts: { name: "Example", certifications: Array.from({ length: 60 }, (_, index) => ({
      name: `CERT-${index}-${"X".repeat(40)}`, source: `manual.pdf page ${index + 1}`,
    })) }, evidence: [], marketing: {}, marketingResult: null,
  });
  assert.equal(draft.certifications.length, 10, "2.0 表单的 500 字容量应按整条认证裁剪");
  assert.ok(draft.certifications.join("、").length <= 500);
  assert.equal(draft.phases?.facts.droppedCertifications, 50);
});

test("局部修改保留原产品和证据，新增认证必须有来源，签名按字段拼", () => {
  const baseline = assembleDraft({ facts: {
    name: "Example", products: ["Pet feeder"], industry: "Pet supplies",
    website: "https://example.test", contact: { contactName: "Lily" },
    certifications: [{ name: "CE", source: "manual.pdf page 2" }],
  }, evidence: [{ field: "products", quote: "Pet feeder", source: "manual.pdf page 1" }], marketing: {}, marketingResult: null });
  const revised = applyRevision(baseline, { industry: "Smart pet products", certifications: ["CE", "ISO9001"], signature: "20 years of experience" });
  assert.equal(revised.industry, "Smart pet products");
  assert.deepEqual(revised.products, baseline.products);
  assert.deepEqual(revised.evidence, baseline.evidence);
  assert.deepEqual(revised.certifications, ["CE"]);
  assert.match(revised.signature, /Lily/);
  assert.doesNotMatch(revised.signature, /20 years/);
});

test("长资料保留头尾并明确提示裁剪，联系页不会被静默切掉", () => {
  const fitted = fitMaterial("START" + "A".repeat(60_000) + "CONTACT END", 10_000);
  assert.ok(fitted.length <= 10_000);
  assert.match(fitted, /^START/);
  assert.match(fitted, /CONTACT END$/);
  assert.match(fitted, /素材过长已裁剪/);
  assert.equal(buildSignature({ company: "Example", facts: {}, marketing: {} }), "");
});
