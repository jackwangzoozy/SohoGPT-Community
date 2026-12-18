import { test } from "node:test";
import assert from "node:assert/strict";
import { exploreSample, normalizeVerdict, quoteFound, tierScore } from "../lib/lead-fit";
import { screenLead } from "../lib/research-report";

const site =
  "Al Masdar Trading is a Riyadh based distributor of hotel supplies. We supply hotel bed linen, towels and bathrobes to hotels across the Kingdom, imported from leading mills in China and Turkey.";

test("A 档必须有原文证据，否则降为 B", () => {
  const ok = normalizeVerdict({ competitor: false, categoryFit: true, tier: "A", score: 92, productEvidence: "We supply hotel bed linen, towels and bathrobes to hotels" }, site);
  assert.equal(ok.tier, "A");
  assert.ok(ok.score! >= 85);
  const made = normalizeVerdict({ competitor: false, categoryFit: true, tier: "A", score: 92, productEvidence: "Leading supplier of premium duvet inserts for five star resorts" }, site);
  assert.equal(made.tier, "B");
  assert.ok(made.score! >= 70 && made.score! <= 84);
  assert.ok(made.reasons!.some((r) => r.includes("降为 B")));
});

test("分档决定分段：默认合格线 70 = A+B，C 永远低于 70", () => {
  assert.equal(tierScore("A", 40), 85);
  assert.equal(tierScore("B", 99), 84);
  assert.equal(tierScore("B", 10), 70);
  assert.equal(tierScore("C", 95), 69);
  const c = normalizeVerdict({ competitor: false, categoryFit: true, tier: "C", score: 90 }, site);
  assert.equal(c.score, 69);
});

test("竞争对手或品类不符一律 C", () => {
  const v = normalizeVerdict({ competitor: true, categoryFit: true, tier: "A", score: 95, productEvidence: "We supply hotel bed linen" }, site);
  assert.equal(v.tier, "C");
  assert.ok(v.score! < 70);
});

test("老格式只有 score 时按分数换算分档", () => {
  assert.equal(normalizeVerdict({ competitor: false, categoryFit: true, score: 78 }, site).tier, "B");
  assert.equal(normalizeVerdict({}, site).score, null);
});

test("原文引用允许标点差异", () => {
  assert.ok(quoteFound("we supply hotel bed-linen, towels & bathrobes", site));
  assert.ok(!quoteFound("marine supplies", site));
});

const base = {
  companyName: "Al Masdar Trading",
  business: site,
  product: "酒店布草",
  buyerTypes: ["分销商"],
  email: "sales@client004.test",
  website: "https://client004.test",
  pageText: site,
  evidenceExcerpts: 2,
};

test("不在目标国家是硬排除", () => {
  const r = screenLead({ ...base, fit: { competitor: false, categoryFit: true, evidence: "", tier: "A", score: 90, inTargetCountry: false } });
  assert.equal(r.qualified, false);
  assert.ok(r.reasons.includes("不在目标市场"));
  assert.equal(r.quick, true);
});

test("B 档在默认合格线下合格，设 85 时只要 A", () => {
  const fit = { competitor: false, categoryFit: true, evidence: "", tier: "B" as const, score: 76 };
  assert.equal(screenLead({ ...base, fit }).qualified, true);
  assert.equal(screenLead({ ...base, fit, threshold: 85 }).qualified, false);
});

test("C 档按 key 稳定抽约 10% 试探，硬排除的不抽", () => {
  const keys = Array.from({ length: 2000 }, (_, i) => `lead-${i}`);
  const share = keys.filter((k) => exploreSample(k, 10)).length / keys.length;
  assert.ok(share > 0.06 && share < 0.14, `share ${share}`);
  assert.equal(exploreSample("lead-1", 0), false);
  const key = keys.find((k) => exploreSample(k, 10))!;
  const fit = { competitor: false, categoryFit: true, evidence: "", tier: "C" as const, score: 60 };
  const r = screenLead({ ...base, fit, exploreKey: key });
  assert.equal(r.qualified, true);
  assert.equal(r.explore, true);
  assert.ok(r.scored.reason.startsWith("试探量"));
  assert.ok(r.scored.score < 70);
  const off = screenLead({ ...base, fit: { ...fit, inTargetCountry: false }, exploreKey: key });
  assert.equal(off.qualified, false);
  assert.equal(off.explore, false);
});
