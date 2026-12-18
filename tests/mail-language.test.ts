import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countProse,
  defaultGreeting,
  EMAIL_LANGUAGES,
  GREETING_LINE_RE,
  isWordLanguage,
  languageForCountry,
  languageInstruction,
  languageOfLead,
  lengthRule,
  normalizeLanguage,
  salutationOf,
} from "../lib/mail-language";
import { followPlanOf, proseWords, validateChatDraft } from "../lib/write-email";

test("按客户国家选语言：拉丁语系各自对号，认不出来的回英文", () => {
  assert.equal(languageForCountry("Spain"), "es");
  assert.equal(languageForCountry("墨西哥"), "es");
  assert.equal(languageForCountry("MX"), "es");
  assert.equal(languageForCountry("Germany"), "de");
  // 带括号后缀也要认出来
  assert.equal(languageForCountry("Germany (DE)"), "de");
  assert.equal(languageForCountry("Austria"), "de");
  assert.equal(languageForCountry("France"), "fr");
  assert.equal(languageForCountry("Belgium"), "fr");
  assert.equal(languageForCountry("Italy"), "it");
  assert.equal(languageForCountry("中国"), "zh");
  assert.equal(languageForCountry("China"), "zh");
  // 客户在沙特：维持英文
  assert.equal(languageForCountry("Saudi Arabia"), "en");
  assert.equal(languageForCountry("United States"), "en");
  assert.equal(languageForCountry(""), "en");
  assert.equal(languageForCountry(null), "en");
});

test("非法语言值一律收敛成英文，不把脏数据带进提示词", () => {
  for (const lang of EMAIL_LANGUAGES) assert.equal(normalizeLanguage(lang), lang);
  assert.equal(normalizeLanguage("EN"), "en");
  assert.equal(normalizeLanguage("pt-BR"), "en");
  assert.equal(normalizeLanguage(undefined), "en");
  assert.equal(isWordLanguage("zh"), false);
  assert.equal(isWordLanguage("es"), true);
  assert.equal(isWordLanguage(undefined), true);
});

test("长度口径：中文按汉字算，硬上限比英文宽但等效", () => {
  const en = lengthRule("en");
  assert.deepEqual([en.min, en.max, en.hardMax, en.unit], [20, 30, 50, "词"]);
  const zh = lengthRule("zh");
  assert.deepEqual([zh.min, zh.max, zh.hardMax, zh.unit], [40, 80, 140, "汉字"]);
  // 中文没有空格，按词数会算成 1，必须按汉字数
  assert.equal(countProse("你好，我们是做酒店床品的供应商。", "zh"), 14);
  assert.equal(countProse("We supply hotel linen.", "en"), 4);
  assert.ok(proseWords("您好，ACME 团队，\n我们做酒店床品。", "zh") > 0);
});

test("称呼与问候行：多语言都要认，不能只认 Hi/Dear", () => {
  assert.equal(defaultGreeting("zh", "ACME"), "尊敬的ACME团队，");
  assert.equal(defaultGreeting("es", "ACME"), "Estimado equipo de ACME,");
  assert.equal(defaultGreeting("de", "ACME"), "Sehr geehrtes Team von ACME,");
  assert.equal(defaultGreeting("fr", "ACME"), "Bonjour l'équipe ACME,");
  assert.equal(defaultGreeting("it", "ACME"), "Gentile team ACME,");
  assert.equal(defaultGreeting("en", "ACME"), "Dear ACME team,");
  assert.equal(salutationOf("zh"), "您好");
  for (const line of ["Hi Nora,", "Hola Nora,", "Hallo Frau Müller,", "Bonjour Nora,", "Gentile Nora,", "您好，Nora"]) {
    assert.ok(GREETING_LINE_RE.test(line), line);
  }
  assert.equal(GREETING_LINE_RE.test("We supply linen to hotels in Spain,"), false);
});

test("提示词里的语言要求指向目标语言，中文额外要求不中英混排", () => {
  assert.match(languageInstruction("es"), /西班牙语/);
  assert.match(languageInstruction("de"), /德语/);
  assert.match(languageInstruction("zh"), /不要中英混排/);
  assert.match(languageInstruction("en"), /英语/);
});

test("跟进计划：afterDays 夹到 2–4 / 6–8，脏值回落到默认", () => {
  const plan = followPlanOf({ follow1: { afterDays: 0, adds: "补规格对比" }, follow2: { afterDays: 30, adds: "换角度" } });
  assert.equal(plan?.follow1.afterDays, 2);
  assert.equal(plan?.follow2.afterDays, 8);
  assert.equal(plan?.follow1.adds, "补规格对比");
  const fallback = followPlanOf({ follow1: { afterDays: "abc" } });
  assert.equal(fallback?.follow1.afterDays, 3);
  assert.equal(fallback?.follow2.afterDays, 7);
  assert.equal(followPlanOf(null), null);
});

test("对话草稿校验：硬问题拦住，软问题只提醒", () => {
  const placeholder = validateChatDraft({ subject: "Linen", body: "Hi Nora, [your company] supplies linen.", language: "en" });
  assert.ok(placeholder.blocking.some((x) => x.includes("方括号")));
  // 英文信里夹中文是常见事故（内部备注漏进去）
  const mixed = validateChatDraft({ subject: "Linen", body: "Hi Nora,\n我方成立于 2008 年。\nBest,", language: "en" });
  assert.ok(mixed.blocking.includes("正文里有中文"));
  // 中文信有汉字不算问题
  const chinese = validateChatDraft({ subject: "酒店床品", body: "您好，Nora\n我们做酒店床品，想确认一下你们的采购计划。", language: "zh" });
  assert.deepEqual(chinese.blocking, []);
  const soft = validateChatDraft({ subject: "Linen", body: "Hi Nora, see https://acme.com/linen ? And also? Bye.", language: "en" });
  assert.deepEqual(soft.blocking, []);
  assert.ok(soft.warnings.some((x) => x.includes("网址")));
  assert.ok(soft.warnings.some((x) => x.includes("问句")));
  // 资料里没有的认证：编造就拦
  const invented = validateChatDraft({ subject: "Linen", body: "Hi Nora, we are ISO 9001 certified.", language: "en", facts: ["we make linen"] });
  assert.ok(invented.blocking.some((x) => x.includes("ISO")));
});

test("线索级语言覆盖：填了就优先，没填才按国家推断", () => {
  // 西班牙客户，但线索上写明用英语（客户在西班牙的英资公司）
  assert.equal(languageOfLead({ country: "Spain", language: "en" }), "en");
  assert.equal(languageOfLead({ country: "Germany", language: "zh" }), "zh");
  // 没填 / 空串 / 认不出的值 → 回落到国家推断
  assert.equal(languageOfLead({ country: "Spain" }), "es");
  assert.equal(languageOfLead({ country: "Spain", language: "" }), "es");
  assert.equal(languageOfLead({ country: "Spain", language: "   " }), "es");
  assert.equal(languageOfLead({ country: "Spain", language: "klingon" }), "es");
  // 大小写无所谓
  assert.equal(languageOfLead({ country: "Germany", language: "ZH" }), "zh");
  // 都没有 → 英文
  assert.equal(languageOfLead({}), "en");
});
