/**
 * 写作标准 v2.1 的四条新口径（都只覆盖「机器真能判」的部分）：
 *  ① CTA 只数真正的行动请求，`let me know …` 这种给台阶的陈述不算第二个问句；
 *  ② 第③句（对口卖点）单列 8 分：不写不扣，写了却罗列才扣；
 *  ③ 语言项加「像人」检验：句子几乎等长要扣；
 *  ④ 事实项加「说过了头」检验：把档案的交期/检验说成更具体的节点、引用对方还没拿到的资料。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewOutreachEmail } from "../lib/email-quality";
import { undeliveredRefs } from "../lib/write-email";
import { OPT_OUT } from "../lib/email-closing";

const seller = { name: "Hemu Textile", products: ["bed linen", "towels"], foundedYear: 1998 };
const lead = { company: "Najd Hospitality Group", country: "Saudi Arabia", business: "Riyadh hotel operator, 4 operating properties" };
const subjects = ["Bed linen for Riyadh hotels", "Towels for 180 rooms", "Guestroom linen from our mill"];
const SIG = "Lance / Export Sales / Hemu Textile\nclient039.test";
const facts = ["Hemu Textile", "Guangzhou mill", "bed linen", "towels", "100% inspection before shipment"];

const letter = (prose: string) => `Hi Nora,\n\n${prose}\n\n${OPT_OUT.en}\n\n${SIG}`;

const review = (prose: string, over: Partial<Parameters<typeof reviewOutreachEmail>[0]> = {}) =>
  reviewOutreachEmail({ subjects, body: letter(prose), seller, lead, facts, batchCompleted: true, ...over });

const reasons = (r: ReturnType<typeof reviewOutreachEmail>) =>
  r.items.flatMap((i) => i.deductions.map((d) => d.reason)).join(" | ");

const base =
  "Your 180-room Riyadh property opens in spring 2027.\n\n" +
  "Hemu Textile is a Guangzhou mill since 1998, making bed linen and towels.\n\n" +
  "Would a one-page spec be useful?";

test("基准信满分：三段齐全、一个问句、退订句自带问号也不算第二个 CTA", () => {
  const r = review(base);
  assert.equal(r.final_score, 100, reasons(r));
  assert.equal(r.status, "可进入草稿确认");
  // 结构项 12 分满分；③ 可选项没写，也不扣
  assert.equal(r.items[3]!.score, 12);
  assert.equal(r.items[4]!.score, 8);
});

test("`Let me know …` 是给台阶不是第二个请求；真有两个请求才扣", () => {
  const step = review(`${base}\n\nLet me know if the spec format is wrong.`);
  assert.equal(step.items[3]!.score, 12, reasons(step));

  const twoAsks = review(`${base}\n\nCould I send pricing as well?`);
  assert.equal(twoAsks.items[3]!.score, 9);
  assert.match(reasons(twoAsks), /有多个问句/);
});

test("第③句写成就罗列才扣分，只主打一条不扣", () => {
  const listy = review(`${base}\n\nWe handle custom sizes, color matching, and logo embroidery on every order.`);
  assert.equal(listy.items[4]!.score, 4, reasons(listy));
  assert.match(reasons(listy), /罗列整串卖点/);

  const single = review(`${base}\n\nEvery piece is inspected before shipment.`);
  assert.equal(single.items[4]!.score, 8, reasons(single));
});

test("句子几乎一样长会扣「像模板」；长短不齐不扣", () => {
  const even =
    "Your Riyadh hotel portfolio runs four properties and adds one more next year.\n\n" +
    "Hemu Textile makes bed linen and towels for hotel rooms since 1998.\n\n" +
    "Every order ships with a written spec your team can check on arrival.\n\n" +
    "Would a one-page spec be useful for your team this month?";
  const r = review(even);
  assert.match(reasons(r), /句子长度几乎一样/);

  const varied = review(base);
  assert.doesNotMatch(reasons(varied), /句子长度几乎一样/);
});

test("把档案说成更具体的工序节点要扣：before shipment 不等于 before packing", () => {
  const drifted = review(`${base}\n\nEvery piece is inspected before packing.`);
  assert.equal(drifted.items[5]!.score, 14, reasons(drifted));
  assert.match(reasons(drifted), /更具体的工序节点：before packing/);

  const faithful = review(`${base}\n\nEvery piece is inspected before shipment.`);
  assert.equal(faithful.items[5]!.score, 20, reasons(faithful));
});

test("跟进信引用「对方还没拿到的资料」：写信侧识别、评分侧扣分", () => {
  assert.deepEqual(undeliveredRefs(`One thing the spec sheet does not show…`), ["the spec sheet"]);
  assert.deepEqual(undeliveredRefs(`Sample sets leave Guangzhou in 7–10 days.`), []);

  // 首封只提议寄规格，对方什么都没收到：传空数组就应当扣
  const fake = review(`${base}\n\nOne thing the spec sheet does not show: the sateen can take your logo.`, {
    priorDeliverables: [],
  });
  assert.match(reasons(fake), /引用了对方还没拿到的资料：the spec sheet/);

  // 确实发过规格表时，同一句话不该被罚
  const real = review(`${base}\n\nOne thing the spec sheet does not show: the sateen can take your logo.`, {
    priorDeliverables: ["spec"],
  });
  assert.doesNotMatch(reasons(real), /引用了对方还没拿到的资料/);
});
