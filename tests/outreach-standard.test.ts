/**
 * 开发信通用标准（0123）永久回归。
 *
 * 这一版把「长度」和「主张」两条最容易漂移的口径钉死：
 *   · 长度只认 `lengthRule()`：20–30 词、硬上限 50；中文 40–80 字、上限 140（不再有第二套 FIRST_TOUCH）；
 *   · 主张必须「同主体 + 同谓词 + 同数值」才能放行：
 *       客户 12% 市场份额 ≠ 我们降本 12%；本品牌 12% 退货率 ≠ 降本 12%；
 *   · 标题 ≤6 词（中文 ≤18 字），三个候选都按这个硬门槛；
 *   · 禁会议只拦邀约语境（call-off orders 放过）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SUBJECT_MAX_WORDS, checkOutreachStandard, claimIssues, hasMeetingInvite, proseBody } from "../lib/outreach-standard";
import { countProse, lengthRule } from "../lib/mail-language";

const words = (n: number, w = "linen") => Array.from({ length: n }, () => w).join(" ");
const SIGN = "Best regards,\nAlice Chen\nAcme Pet Supplies\nsales@acme.test";
const OPTOUT = "Unsubscribe: reply “stop”.";

test("长度口径唯一：20–30 词、硬上限 50（中文 40–80 / 140 字）", () => {
  const en = lengthRule("en");
  assert.deepEqual([en.min, en.max, en.hardMax, en.unit], [20, 30, 50, "词"]);
  const zh = lengthRule("zh");
  assert.deepEqual([zh.min, zh.max, zh.hardMax, zh.unit], [40, 80, 140, "汉字"]);
});

test("恰好 50 词正文 + 真实称呼/具名签名/退订 → 通过；51 词 → 失败", () => {
  const body50 = `Hi Sarah,\n\n${words(50)}\n\n${SIGN}\n\n${OPTOUT}`;
  const ok = checkOutreachStandard({ subject: "Pet bowl supply for hotels", body: body50, language: "en", sellerName: "Alice Chen", signatureText: SIGN });
  assert.deepEqual(ok.issues, [], JSON.stringify(ok.issues));
  assert.equal(ok.words, 50, "称呼/签名/退订都不计入");

  const body51 = `Hi Sarah,\n\n${words(51)}\n\n${SIGN}\n\n${OPTOUT}`;
  const bad = checkOutreachStandard({ subject: "Pet bowl supply for hotels", body: body51, language: "en", sellerName: "Alice Chen", signatureText: SIGN });
  assert.ok(bad.issues.some((i) => i.code === "body_words"));
  assert.equal(bad.words, 51);
});

test("各语言退订句都剥掉（英/德/法/西/意/中）", () => {
  const variants: [string, string][] = [
    ["Unsubscribe: reply stop.", "en"],
    ["Abmelden: antworte mit „stop“.", "de"],
    ["Se désabonner : répondez « stop ».", "fr"],
    ["Darse de baja: responde « stop ».", "es"],
    ["Annulla iscrizione: rispondi « stop ».", "it"],
    ["退订：回复「停止」。", "zh"],
  ];
  for (const [v, lang] of variants) {
    const body = `${words(50)}\n\n${SIGN}\n\n${v}`;
    const n = countProse(proseBody(body, "Alice Chen", SIGN), lang);
    assert.ok(n <= 50, `${v} 没剥干净：${n}`);
  }
});

test("带重音字母的单词不能少算（fr/de）", () => {
  assert.equal(countProse("café Müller déjà vu naïve", "fr"), 5);
  const body = `Bonjour,\n\n${"café ".repeat(51).trim()}\n\n${SIGN}`;
  const r = checkOutreachStandard({ subject: "Gamelles pour hôtels", body, language: "fr", sellerName: "Alice Chen", signatureText: SIGN });
  assert.ok(r.issues.some((i) => i.code === "body_words"), JSON.stringify(r.issues));
});

test("同数字不同主体：客户 12% 不能证明「我们降本 12%」", () => {
  const body = "We cut your landed cost by 12% this year.";
  assert.deepEqual(claimIssues(body, { customer: "market share grew 12% in 2025" }).map((i) => i.code), ["claim_subject_mismatch"]);
  assert.deepEqual(claimIssues(body, { brand: "case study: landed cost down 12%" }), []);
  assert.ok(claimIssues(body, {}).some((i) => i.code === "claim_number"));
});

test("同主体不同谓词：本品牌 12% 退货率不能证明降本 12%", () => {
  const body = "We cut your sourcing cost by 12%.";
  const issues = claimIssues(body, { brand: "our return rate is 12% for 2025" });
  assert.equal(issues.length > 0, true, "退货率被当成了降本证据");
  assert.equal(issues[0]!.code, "claim_number");
});

test("客户观察可以带数字，但只能用客户证据（12% 市场份额）", () => {
  const body = "Your 12% market share in Qatar leaves room to test a second SKU.";
  assert.deepEqual(claimIssues(body, { customer: "company profile: 12% market share in Qatar" }), []);
  assert.ok(claimIssues(body, { brand: "we grew 12% last year" }).some((i) => i.code === "claim_number"));
});

test("型号/尺寸/网址/CTA 里的数字不算主张（不用伪造 40HQ 当安全样例）", () => {
  const body = "Model PF-40, 12 cm height, two cartons per pallet. See https://acme.com/pf40 and reply for a one-page brief.";
  assert.deepEqual(claimIssues(body, {}), []);
});

test("整柜数量仍算主张，必须有证据", () => {
  assert.ok(claimIssues("We ship 3 containers monthly.", {}).some((i) => i.code === "claim_number"));
  assert.deepEqual(claimIssues("We ship 3 containers monthly.", { brand: "capacity: 3 containers per month" }), []);
});

test("禁止约会议只拦邀约语境：call-off orders 放过、15-minute call 拦下", () => {
  assert.equal(hasMeetingInvite("We handle call-off orders weekly."), false);
  assert.equal(hasMeetingInvite("Happy to book a 15-minute call."), true);
  assert.deepEqual(checkOutreachStandard({ subject: "Pet bowls", body: "We handle call-off orders weekly.", language: "en", meetingAllowed: false }).issues, []);
  assert.ok(checkOutreachStandard({ subject: "Pet bowls", body: "Happy to book a 15-minute call.", language: "en", meetingAllowed: false }).issues.some((i) => i.code === "cta_meeting"));
});

test("标题 >6 词判不合格；正好 6 词通过", () => {
  assert.equal(SUBJECT_MAX_WORDS, 6);
  assert.ok(checkOutreachStandard({ subject: "Pet bowl supplier for your retail stores now", body: "a", language: "en" }).issues.some((i) => i.code === "subject_words"));
  const six = "Pet bowls for hotel groups";
  assert.equal(checkOutreachStandard({ subject: six, body: "a", language: "en" }).issues.some((i) => i.code === "subject_words"), false);
});

test("同数字但没有谓词证据不能放行；0.5% 小数不被句号切坏", () => {
  assert.ok(claimIssues("We cut cost by 12%.", { brand: "context mentions 12% only" }).some((i) => i.code === "claim_number"));
  assert.deepEqual(claimIssues("We cut cost by 0.5%.", { brand: "cost down 0.5% in 2025" }), []);
  assert.deepEqual(claimIssues("我们帮助客户降本 12%。", { brand: "我们降本 12%" }), []);
  assert.ok(claimIssues("我们的市场份额是 12%。", { brand: "我们降本 12%" }).some((i) => i.code === "claim_number"));
});

test("r41 REACH：普通动词不判认证；合规断言（含小写/连字符）仍拦", () => {
  const plain = ["Our bowls help you reach pet stores.", "May I reach your buying team?", "This range can reach more shelves."];
  for (const body of plain) {
    const r = claimIssues(body, { brand: "DEMOFEED makes slow feeder bowls." });
    assert.equal(r.some((i) => i.code === "claim_certification"), false, body);
  }
  const compliance = ["We are REACH compliant.", "reach-compliant materials", "Our line is REACH certified.", "It meets reach requirements.", "REACH registration done", "we comply with REACH",
    "Our products are REACH approved.", "All parts are reach tested.", "REACH certificate available.", "Conform to REACH.", "In accordance with REACH.",
    "REACH (EC 1907/2006) compliant.", "符合REACH法规", "通过REACH检测"];
  for (const body of compliance) {
    const r = claimIssues(body, { brand: "DEMOFEED makes slow feeder bowls." });
    assert.ok(r.some((i) => i.code === "claim_certification"), body);
  }
  const supported = claimIssues("We are REACH compliant.", { brand: "REACH certificate No. 2024-1188 on file." });
  assert.equal(supported.some((i) => i.code === "claim_certification"), false, "有品牌证据应放行");
});
