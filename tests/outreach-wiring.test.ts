/**
 * 0123 接线回归：新标准必须真的进到**生成提示**与**质检/确认**里，而不只是常量。
 *
 * 覆盖：
 *   · assembleWriteMessages 的提示词：20–30/50、标题 ≤6、2–4 句，且不再出现 50–90 / 8 词；
 *   · reviewOutreachEmail：50 词（含真实签名 + 六语言退订）不超限；51 词硬失败；
 *   · 三个标题任一 >6 词即硬失败；≤6 全通过；
 *   · 回复（kind=reply）不套首封的长度/标题规则；
 *   · 保存质量回执由既有 DB 用例覆盖（tests/email-quality.test.ts 的 queue 路径）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleWriteMessages } from "../lib/write-email";
import { reviewOutreachEmail } from "../lib/email-quality";

const company = {
  name: "Guangdong Hemu Textile Co., Ltd.",
  product: "bed linens, duvet inserts, pillows",
  advantage: "",
  description: "",
  website: "https://www.client039.test",
  signature: "Sales Team\nGuangdong Hemu Textile Co., Ltd.",
};
const lead = { company: "Al Noor Hospitality Supply", companyName: "Al Noor Hospitality Supply", country: "Saudi Arabia", website: "", email: "buyer@alnoor.example", business: "Saudi hotel customers bedding assortment" };
const SIGN = "Sales Team\nGuangdong Hemu Textile Co., Ltd.";

function promptText() {
  const messages = assembleWriteMessages({
    company,
    lead,
    research: { summary: "", facts: [], gaps: [], sources: [] } as never,
    language: "en",
  });
  return messages.map((m) => String(m.content)).join("\n");
}

test("0123 生成提示：长度/标题/句数都指向新口径，旧 50–90 与 8 词不再出现", () => {
  const text = promptText();
  assert.ok(text.includes("20–30 个词（硬上限 50）"), "提示里没有新的正文长度");
  assert.ok(text.includes("不超过 6 个词或 18 个汉字"), "标题仍不是 6 词");
  assert.ok(text.includes("2 到 4 句"), "句数仍是旧的 3–5");
  assert.equal(/50–90|50-90/.test(text), false, "提示里仍残留 50–90");
  assert.equal(/不超过 8 个词/.test(text), false, "提示里仍残留 8 词");
});

/** 精确 n 词：客户句 + 我方句 + 填充 + 问句 */
function bodyWords(n: number) {
  const head = "For Al Noor Saudi hotel customers a consolidated bedding range simplifies planning".split(" ");
  const mid = "We supply hotel bedding to distributors".split(" ");
  const q = "Would you like our product list".split(" ");
  const filler = Math.max(0, n - head.length - mid.length - q.length);
  const words = [...head, ...mid, ...Array.from({ length: filler }, () => "linen"), ...q].slice(0, n);
  return `${words.join(" ")}.`;
}

test("0123 质检：50 词 + 真实签名 + 六语言退订 → 不因字数硬失败", () => {
  const variants = [
    "Unsubscribe: reply stop.",
    "Abmelden: antworte mit „stop“.",
    "Se désabonner : répondez « stop ».",
    "Darse de baja: responde « stop ».",
    "Annulla iscrizione: rispondi « stop ».",
    "退订：回复「停止」。",
  ];
  const subjects = ["Bedding for Saudi hotels", "A bedding range for Al Noor", "Hotel linens and pillows"];
  for (const v of variants) {
    const body = `${bodyWords(50)}\n\n${SIGN}\n\n${v}`;
    const review = reviewOutreachEmail({ subjects, body, seller: { name: company.name, products: ["bed linens"] }, lead });
    assert.equal(review.word_counts.body, 50, `退订句没剥干净：${v}`);
    assert.equal(review.hard_reasons.some((r) => r.includes("正文")), false, `${v}: ${JSON.stringify(review.hard_reasons)}`);
  }
});

test("0123 质检：51 词硬失败；50 词不失败（边界）", () => {
  const subjects = ["Bedding for Saudi hotels", "A bedding range for Al Noor", "Hotel linens and pillows"];
  const ok = reviewOutreachEmail({ subjects, body: `${bodyWords(50)}\n\n${SIGN}`, seller: { name: company.name, products: ["bed linens"] }, lead });
  assert.equal(ok.hard_reasons.some((r) => r.includes("51")), false);
  const bad = reviewOutreachEmail({ subjects, body: `${bodyWords(51)}\n\n${SIGN}`, seller: { name: company.name, products: ["bed linens"] }, lead });
  assert.equal(bad.hard_reasons.some((r) => r.includes("51")), true, JSON.stringify(bad.hard_reasons));
  assert.equal(bad.confirmable, false);
});

test("0123 质检：三个标题任一 >6 词即硬失败；≤6 通过", () => {
  const body = `${bodyWords(28)}\n\n${SIGN}`;
  const seller = { name: company.name, products: ["bed linens"] };
  const seven = reviewOutreachEmail({
    subjects: ["Bedding for Saudi hotels", "A hotel bedding range for Al Noor today", "Hotel linens and pillows"],
    body, seller, lead,
  });
  assert.equal(seven.hard_reasons.some((r) => /标题 2/.test(r)), true, JSON.stringify(seven.hard_reasons));

  const six = reviewOutreachEmail({
    subjects: ["Bedding for Saudi hotels", "A bedding range for Al Noor", "Hotel linens and pillows"],
    body, seller, lead,
  });
  assert.equal(six.hard_reasons.some((r) => /标题/.test(r)), false, JSON.stringify(six.hard_reasons));
});

test("0123 质检：回复不套首封长度/标题规则（kind=reply）", () => {
  const long = Array.from({ length: 160 }, () => "linen").join(" ");
  const review = reviewOutreachEmail({
    kind: "reply",
    subjects: ["Re: A very long reply subject that would fail the first touch rule"],
    body: `${long}\n\n${SIGN}`,
    seller: { name: company.name, products: ["bed linens"] },
    lead,
  });
  assert.equal(review.hard_reasons.some((r) => r.includes("正文") || r.includes("标题")), false, JSON.stringify(review.hard_reasons));
  assert.equal(review.hard_reasons.some((r) => r.includes("回复缺少标题")), false);
});
