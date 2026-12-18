/**
 * 通用写作标准的补强项（从已删除的 v3 分支里提炼出来的优点）：
 * ① 事实语料统一（档案填了认证/卖点就能写，不再误判编造）
 * ② 内容禁区机器校验（档案说不许说的话，命中就拦）
 * ③ 结尾按语言出退订句 + WhatsApp 拒收台阶
 * ④ 标题去营销味、首句禁照抄业务标签
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { factCorpus, companyFacts } from "../lib/fact-corpus";
import { parseExclusions, exclusionHits } from "../lib/content-rules";
import { reviewOutreachEmail } from "../lib/email-quality";
import {
  assembleWriteMessages,
  formatOutreachBody,
  proseWords,
  signatureFromSentBody,
  usableSubjects,
  validateChatDraft,
} from "../lib/write-email";
import { LEGACY_OPT_OUT, OPT_OUT, closingLine, hasOptOut, offlineWhatsAppClosing, optOutIndex, stripOptOut } from "../lib/email-closing";
import { templateDraft } from "../lib/draft";
import { buildSignature } from "../lib/write-email";

const seller = { name: "Hemu Textile", products: ["bed linen", "towels"], foundedYear: 1998 };
const lead = { company: "Gulf Linen Trading", country: "Saudi Arabia", business: "distributor of hotel linen" };
const subjects = ["Bed linen for Gulf hotel projects", "Towels for your Riyadh clients", "Guestroom linen from our mill"];
const SIG = "Ahmed / Export Sales / Hemu Textile\nclient039.test · a@client039.test";

const letter = (prose: string, optOut = LEGACY_OPT_OUT, subjectLine = "Hi Ahmed,") =>
  `${subjectLine}\n\n${prose}\n\n${optOut}\n\n${SIG}`;

const goodProse =
  "Gulf Linen Trading supplies hotel linen across Riyadh, and your range covers bed and bath linen.\n\n" +
  "Hemu Textile is a Guangzhou mill since 1998, making bed linen and towels.\n\n" +
  "Would a one-page spec be useful?";

const review = (over: Partial<Parameters<typeof reviewOutreachEmail>[0]> = {}) =>
  reviewOutreachEmail({
    subjects,
    body: letter(goodProse),
    seller,
    lead,
    facts: ["Hemu Textile", "Guangzhou mill"],
    batchCompleted: true,
    ...over,
  });

const reasons = (r: ReturnType<typeof reviewOutreachEmail>) =>
  [...r.veto_reasons, ...r.hard_reasons, ...r.items.flatMap((i) => i.deductions.map((d) => d.reason))].join(" | ");

// ① 事实语料 ---------------------------------------------------------------

test("事实语料取档案白名单字段，故意不收禁区与语气", () => {
  const company = {
    name: "Hemu Textile",
    industry: "家纺",
    product: "bed linen",
    mainCategories: "bed linen, towels",
    certifications: "ISO 9001",
    advantage: "自有织造",
    description: "Guangzhou mill",
    differentiators: "100% inspection before shipment",
    brandPositioning: "hotel guestroom linen",
    deliveryCapabilities: "MOQ 100 sets, 20–35 days",
    profileSource: "官网",
    profileEvidence: "官网｜https://hemu.test｜since 1998",
    contentExclusions: "不许声称 OEKO-TEX",
    tone: "务实",
    website: "client039.test",
  };
  const facts = companyFacts(company).join("\n");
  for (const keep of ["ISO 9001", "100% inspection", "MOQ 100 sets", "since 1998", "Guangzhou mill"]) {
    assert.ok(facts.includes(keep), `事实语料应包含 ${keep}`);
  }
  // 禁区进语料等于给禁令开后门；tone 是软偏好，不是事实
  assert.ok(!facts.includes("OEKO-TEX"), "禁区不能进事实语料");
  assert.ok(!facts.includes("务实"), "tone 不能进事实语料");
  assert.ok(
    factCorpus(company, { companyName: "Gulf Linen Trading", notes: "distributor" }).join("\n").includes("Gulf Linen Trading"),
    "客户侧事实也要进语料",
  );
});

test("档案里填了认证或卖点，信里照写不再被判编造", () => {
  const company = {
    name: "Hemu Textile",
    certifications: "ISO 9001",
    differentiators: "100% inspection before shipment",
    advantage: "Guangzhou mill",
  };
  const body = letter(
    "Gulf Linen Trading supplies hotel linen across Riyadh, and your range covers bed and bath linen.\n\n" +
      "Hemu Textile is a Guangzhou mill since 1998, ISO 9001 certified, with 100% inspection before shipment.\n\n" +
      "Would a one-page spec be useful?",
  );
  const ok = review({ body, facts: factCorpus(company, lead) });
  assert.equal(ok.veto, false, reasons(ok));
  assert.ok(ok.final_score >= 80, `应能进草稿确认，实际 ${ok.final_score}`);

  // 同一封信，语料里没有这些字段时仍然要判编造 —— 不能因为改宽了就变成放行一切
  const bad = review({ body, facts: ["Guangzhou mill"] });
  assert.equal(bad.veto, true);
  assert.equal(bad.final_score, 0);
});

test("打电话用的提示词里带上认证与交付能力", () => {
  const base = { name: "Hemu Textile", product: "bed linen", advantage: "", description: "", website: "hemu.test", signature: "" };
  const leadInput = { companyName: "Gulf Linen Trading", country: "Saudi Arabia", website: "", email: "a@b.test" };
  const research = { business: "hotel linen distributor", fitScore: null, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [], status: "partial" as const };
  const withFacts = JSON.parse(
    assembleWriteMessages({
      company: { ...base, certifications: "ISO 9001", deliveryCapabilities: "MOQ 100 sets" },
      lead: leadInput,
      research,
    })[1]!.content,
  );
  assert.equal(withFacts.company.certifications, "ISO 9001");
  assert.equal(withFacts.company.deliveryCapabilities, "MOQ 100 sets");
  const bare = JSON.parse(assembleWriteMessages({ company: base, lead: leadInput, research })[1]!.content);
  assert.ok(!("certifications" in bare.company));
});

// ② 内容禁区 ---------------------------------------------------------------

test("禁区解析：换行/分号分隔，支持正则前缀，无效正则退回字面", () => {
  const rules = parseExclusions("- patented；行业第一\n正则: \\b\\d+\\.\\d+\\s*mm\n正则: [未闭合");
  assert.equal(rules.length, 4);
  assert.deepEqual(exclusionHits("Our patented design", "- patented"), ["patented"]);
  assert.deepEqual(exclusionHits("厚度 0.8 mm 的板材", "正则: \\b\\d+\\.\\d+\\s*mm"), ["\\b\\d+\\.\\d+\\s*mm"]);
  // 写坏的正则不能悄悄失效
  assert.equal(exclusionHits("[未闭合 bedding", "正则: [未闭合").length, 1);
  // 顿号是列表分隔；中文逗号不拆（逗号拆开会拆出会误伤的碎片）
  assert.equal(parseExclusions("patented、行业第一").length, 2);
  assert.equal(parseExclusions("不能声称行业第一，需要核实").length, 1);
});

test("禁区按词边界匹配：free 不该命中 freedom，中文按子串", () => {
  assert.equal(exclusionHits("freedom to choose", "free").length, 0);
  assert.equal(exclusionHits("risk-free trial", "free").length, 1);
  assert.equal(exclusionHits("这是独家专利工艺", "独家专利").length, 1);
});

test("命中禁区就是硬性不合格，写在正文或标题里都算", () => {
  const body = letter(
    "Gulf Linen Trading supplies hotel linen across Riyadh, and your range covers bed and bath linen.\n\n" +
      "Hemu Textile is a Guangzhou mill since 1998, making patented bed linen.\n\n" +
      "Would a one-page spec be useful?",
  );
  // 第一行是描述句（匹配不到正文），第二行才是要拦的表述
  const r = review({ body, contentExclusions: "不许声称有专利\npatented" });
  assert.equal(r.hard_fail, true);
  assert.match(reasons(r), /使用了档案禁止的表述：patented/);
  assert.equal(r.confirmable, false);

  const titled = review({ subjects: ["Industry leader in linen", subjects[1]!, subjects[2]!], contentExclusions: "industry leader" });
  assert.match(reasons(titled), /使用了档案禁止的表述：industry leader/);
});

test("禁区不进事实语料：写进禁区的话，不能反过来被当成「有据可查」", () => {
  // 场景：品牌没有这张认证（certifications 里没填），于是在禁区里强调「不许提 GOTS」。
  // 如果禁区文本被收进事实语料，GOTS 就会变成「资料里确实有」，编造检测被自己的禁令绕过。
  const company = { name: "Hemu Textile", advantage: "Guangzhou mill", contentExclusions: "GOTS" };
  const body = letter(
    "Gulf Linen Trading supplies hotel linen across Riyadh, and your range covers bed and bath linen.\n\n" +
      "Hemu Textile is a Guangzhou mill since 1998, making GOTS certified bed linen.\n\n" +
      "Would a one-page spec be useful?",
  );
  const r = review({ body, facts: factCorpus(company, lead), contentExclusions: company.contentExclusions });
  assert.equal(r.veto, true, "禁区词不该让「编造认证」检测变成有据可查");
  assert.match(reasons(r), /使用了档案禁止的表述：GOTS/);
});

test("真实认证不是通用禁用词：档案填了就能写，没填才判编造", () => {
  const certified = { name: "Hemu Textile", advantage: "Guangzhou mill", certifications: "ISO 9001, OEKO-TEX" };
  const body = letter(
    "Gulf Linen Trading supplies hotel linen across Riyadh, and your range covers bed and bath linen.\n\n" +
      "Hemu Textile is a Guangzhou mill since 1998, making OEKO-TEX certified bed linen.\n\n" +
      "Would a one-page spec be useful?",
  );
  const ok = review({ body, facts: factCorpus(certified, lead) });
  assert.equal(ok.veto, false, reasons(ok));

  // 同一封信，档案里没有这张认证 → 编造
  const notCertified = { name: "Hemu Textile", advantage: "Guangzhou mill", certifications: "ISO 9001" };
  const bad = review({ body, facts: factCorpus(notCertified, lead) });
  assert.equal(bad.veto, true);
});

test("对话存草稿时禁区命中直接拦住", () => {
  const check = validateChatDraft({
    subject: "Linen for your hotel",
    body: "Hi Ahmed,\n\nWe supply patented linen.",
    facts: ["Hemu Textile"],
    contentExclusions: "patented",
  });
  assert.ok(check.blocking.some((x) => x.includes("档案禁止的表述")), check.blocking.join("|"));
});

// ③ 结尾 -----------------------------------------------------------------

test("0114 起不再生成退订句，但历史信里的那句仍能识别和剥离", () => {
  const body = formatOutreachBody(
    "Hallo Anna,\n\nIhr Sortiment umfasst Hotelwäsche in Riad.\n\nWir weben Bettwäsche und Handtücher seit 1998.\n\nPasst eine kurze Spezifikation?",
    "Gulf Linen Trading",
    "",
    "",
    undefined,
    "de",
  );
  assert.ok(!body.includes(OPT_OUT.de), "新信不该再补退订句");
  assert.ok(!body.includes("unsubscribe"));
  // 老信：这句还在正文里时，不能算进正文词数
  const withLine = `${body}\n\n${OPT_OUT.de}`;
  assert.equal(proseWords(withLine, "de"), proseWords(body, "de"), "退订句不能算进正文词数");
  assert.equal(stripOptOut(withLine).trim(), body.trim());
});

test("六种语言的退订句都能被识别和剥离", () => {
  for (const line of Object.values(OPT_OUT)) {
    assert.equal(hasOptOut(`text\n\n${line}`), true, line);
    assert.equal(stripOptOut(`text\n\n${line}`).trim(), "text", line);
  }
  assert.equal(hasOptOut("Danke, wir melden uns."), false);
});

test("重复调用结果稳定（正则 lastIndex 不会串）", () => {
  const body = `Hi Ahmed,\n\nText.\n\n${LEGACY_OPT_OUT}`;
  // 带 g 的正则被复用时会「第一次 true、第二次 false」，这里固定住行为
  for (let i = 0; i < 3; i++) {
    assert.equal(hasOptOut(body), true);
    assert.equal(stripOptOut(body).includes("unsubscribe"), false);
  }
});

test("WhatsApp 版结尾只在填了号码时用，且自带拒收台阶", () => {
  assert.equal(closingLine("en", { whatsapp: true }), offlineWhatsAppClosing("en"));
  // v2.1 起普通结尾用短句；老信里的长句仍由 LEGACY_OPT_OUT 兜住（见上一个测试）
  assert.equal(closingLine("en"), OPT_OUT.en);
  assert.match(offlineWhatsAppClosing("de"), /WhatsApp/);
  assert.match(offlineWhatsAppClosing("de"), /nicht passt/);
});

test("模板草稿也不再补退订句（0114）", () => {
  const bare = templateDraft({ name: "Hemu Textile", product: "bed linen", website: "hemu.test" }, { companyName: "Gulf Linen" });
  assert.ok(!bare.body.includes(OPT_OUT.en), bare.body);
  const withWa = templateDraft(
    { name: "Hemu Textile", product: "bed linen", website: "hemu.test", whatsapp: "+86 138 0000 0000" },
    { companyName: "Gulf Linen" },
  );
  assert.ok(!withWa.body.includes(OPT_OUT.en));
  assert.ok(!withWa.body.includes(offlineWhatsAppClosing("en")));
  // 正文还是要以落款收尾，别因为删了一行把结构弄乱
  assert.match(bare.body, /Best regards,/);
});

test("签名定位支持非英文退订句", () => {
  const body = `Hallo Anna,\n\nText.\n\n${OPT_OUT.de}\n\n${SIG}`;
  const company = {
    name: "Hemu Textile",
    website: "client039.test",
    signature: "",
    senderName: "Ahmed",
    senderTitle: "Export Sales",
    senderEmail: "a@client039.test",
    whatsapp: "",
  };
  assert.ok(optOutIndex(body) !== null);
  assert.equal(signatureFromSentBody(body, company), buildSignature(company));
});

// ④ 标题与首句 -------------------------------------------------------------

test("标题过滤感叹号与自吹词，但保留 manufacturer 这类事实性定位", () => {
  const corpus = "hemu textile bed linen guangzhou mill";
  const kept = usableSubjects(
    ["Bed linen for Gulf hotels!", "Best linen for Gulf hotels", "Linen manufacturer since 1998", "Towels for Riyadh clients"],
    corpus,
    "en",
  );
  assert.deepEqual(kept, ["Linen manufacturer since 1998", "Towels for Riyadh clients"]);
});

test("评分把标题营销词当硬性不合格", () => {
  const r = review({ subjects: ["Best linen for Gulf hotels!", subjects[1]!, subjects[2]!] });
  assert.equal(r.hard_fail, true);
  assert.match(reasons(r), /感叹号或自吹词/);
});

test("首句照抄「is a … supplier」扣分", () => {
  const body = letter(
    "Gulf Linen Trading is a hotel supplies supplier in Riyadh.\n\n" +
      "Hemu Textile is a Guangzhou mill since 1998, making bed linen and towels.\n\n" +
      "Would a one-page spec be useful?",
  );
  const r = review({ body });
  assert.match(reasons(r), /首句照抄供应商\/经销标签/);
});
