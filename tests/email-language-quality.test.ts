/**
 * 开发信多语言口径的回归用例。
 *
 * 语言从「只有英文」扩到 en/es/de/fr/it/zh 之后，好几处质检规则还是英文专用写法，
 * 结果不是漏拦（中文/西语信的多问句、垃圾词）就是误算（把问候行算进正文词数、开头相似度恒为 1）。
 * 这一组把那些口径钉住。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModelEmail, proseWords, questionCount, tooSimilar, openingOf } from "../lib/write-email";
import { defaultGreeting, stripGreetingLine } from "../lib/mail-language";

test("问句计数：全角「？」和西语倒问号都要算", () => {
  assert.equal(questionCount("Would a spec help?"), 1);
  assert.equal(questionCount("要不要我把规格整理一份发给您？"), 1);
  assert.equal(questionCount("要不要规格表？顺便问下交期？"), 2, "中文两个问号要被算成两句");
  assert.equal(questionCount("¿Abre en enero? ¿Necesita muestras?"), 2, "西语倒问号不能算成两个");
  assert.equal(questionCount("¿Abre en enero?"), 1);
  assert.equal(questionCount("没有问句。"), 0);
});

test("问候行剥离：六种语言的问候都不算正文，词数才准", () => {
  const core = "We make bed linen for hotels and ship in 30 days. Would a spec help?";
  for (const lang of ["en", "es", "de", "fr", "it"] as const) {
    const greeting = defaultGreeting(lang, "ACME");
    // 有问候和没问候必须算出同一个词数：这就是「问候不算正文」
    assert.equal(
      proseWords(`${greeting}\n${core}`, lang),
      proseWords(core, lang),
      `${lang} 的问候行「${greeting}」没有被剥掉`,
    );
    assert.equal(stripGreetingLine(`${greeting}\n${core}`), core, `${lang} 剥离后应只剩正文`);
  }
  assert.equal(proseWords(core, "en"), 15, "正文 15 个词");
  // 中文：问候「尊敬的ACME团队，」后直接跟正文，汉字数不含问候里的「尊敬的」「团队」
  const zhCore = "我们做酒店床品，30 天交货。要不要规格表？";
  assert.equal(proseWords(`尊敬的ACME团队，\n${zhCore}`, "zh"), proseWords(zhCore, "zh"));
  assert.equal(proseWords(zhCore, "zh"), 16, "正文 16 个汉字");
});

test("开头相似度不能只看问候：两封不同公司的信开头不该判成撞车", () => {
  const a = "Estimado equipo de ACME,\nWe supply bed linen to hotels in Madrid and ship in 30 days.";
  const b = "Estimado equipo de Beltrán,\nOur towels are used by three hotel groups in Barcelona.";
  // 开头（第一句）去掉问候后确实不同
  assert.notEqual(openingOf(a).slice(0, 20), openingOf(b).slice(0, 20));
  assert.equal(tooSimilar(a, [b]), false, "不同内容的西语信不应判成相似");
});

test("中文信之间也能算出相似度：复述首封要被认出来", () => {
  const first = "尊敬的ACME团队，\n我们是酒店床品供应商，为马德里三家酒店供货，30 天交货。要不要规格表？";
  const copy = "尊敬的ACME团队，\n我们是酒店床品供应商，为马德里三家酒店供货，30 天交货。要不要规格表？";
  const different = "尊敬的ACME团队，\n看到您下月新开一家酒店。我们做过同城两家精品酒店的布草，可以给一份选型对照。方便发房型清单吗？";
  assert.equal(tooSimilar(copy, [first]), true, "几乎一样的跟进信必须被认出来");
  assert.equal(tooSimilar(different, [first]), false, "讲了新东西的跟进信不应被误杀");
});

test("垃圾词不能只查英文：德语/西语/中文的高危词也要拦", () => {
  const base = { subjects: ["Bedding for your hotel", "Bed linens for ACME", "Duvet inserts for rooms"], personalization: "用了新开业信号。" };
  const bad = {
    de: "Sehr geehrtes Team von ACME,\nWir liefern Bettwäsche kostenlos und unverbindlich. Passt das?",
    es: "Estimado equipo de ACME,\nEntregamos ropa de cama gratis y sin riesgo. ¿Le interesa?",
    zh: "尊敬的ACME团队，\n我们免费赠送样品，限时优惠。要不要？",
  };
  for (const [lang, body] of Object.entries(bad)) {
    const r = parseModelEmail(JSON.stringify({ ...base, body }), "bedding", { language: lang });
    assert.equal(r.ok, false, `${lang} 的垃圾词没有被拦下`);
    assert.match(!r.ok ? r.reason : "", /垃圾词/);
  }
  // 正常说法不能被误伤：「免费样品」在外贸里是正常表达
  const okBody = "尊敬的ACME团队，\n我们做酒店床品，可以免费样品给贵司确认手感，30 天交货。要不要先看规格表？";
  const ok = parseModelEmail(JSON.stringify({ ...base, body: okBody }), "酒店床品", { language: "zh" });
  assert.equal(ok.ok, true, `正常中文信被误判：${!ok.ok ? ok.reason : ""}`);
});

test("跟进信复述首封就丢掉：宁可没有，也不要发一封一样的", () => {
  const body = "Hi Nora,\nWe make bed linen for hotels in Madrid and ship in 30 days. Would a spec help?";
  const payload = {
    subjects: ["Bedding for your hotel", "Bed linens for ACME", "Duvet inserts for rooms"],
    personalization: "用了新开业信号。",
    body,
    // 模型最常见的偷懒：换个开头，正文照抄
    follow1: "Hi Nora,\nJust following up: we make bed linen for hotels in Madrid and ship in 30 days. Would a spec help?",
    follow2: "Hi Nora,\nWe have added a new 300-thread-count range for boutique rooms. Want the comparison sheet?",
    followPlan: { follow1: { afterDays: 3, adds: "补规格" }, follow2: { afterDays: 7, adds: "换角度" } },
  };
  const r = parseModelEmail(JSON.stringify(payload), "bed linen hotels Madrid");
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.follow1, "", "复述首封的 follow1 必须被丢掉");
  assert.equal(r.ok && r.followDropped?.includes("follow1"), true, "丢掉的原因要能被上层记录");
  assert.ok(r.ok && r.follow2.length > 0, "讲了新价值的 follow2 要留下");
});
