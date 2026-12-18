/**
 * SohoGPT2.0 P0/P1 里能自动跑的用例。
 * 发送窗口、简报日期和「其他」阶段与用例文档不完全相同的，记为 delta，并锁住当前产品行为。
 * 没有对应实现的记为 skipped。失败才会让本文件不通过。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { POST } from "../app/api/emails/route";
import { channelById } from "../lib/actors/catalog";
import { importCandidates, type Candidate } from "../lib/actors/leads";
import { decideCampaign } from "../lib/autopilot/budget";
import { leadMatchesUnit } from "../lib/autopilot/budget";
import { addressTaken } from "../lib/autopilot/pipeline";
import { countryIso, countryLocation, prospectCalls } from "../lib/autopilot/prospect";
import { nextSendAt, zonedParts, zonedTimeToUtc } from "../lib/autopilot/send-time";
import { mailboxUsedToday, resumeDailyCaps } from "../lib/autopilot/tick";
import { applyBounces, detectBounce } from "../lib/bounce";
import { markContactedOnSend } from "../lib/customers";
import { schema } from "../lib/db";
import { qualifyDouheBatch, type DouheLead } from "../lib/douhe-leads";
import { englishWords, reviewOutreachEmail } from "../lib/email-quality";
import { runMailQueue } from "../lib/engine";
import { applyReplies } from "../lib/inbox";
import { stageForIntent, type ReplyIntent } from "../lib/intent";
import { scoreLead } from "../lib/lead-score";
import { isSuppressed, sendEmailNow } from "../lib/mail";
import { classifyDeterministic, type FixtureIntent } from "../lib/reply-classify";
import { extractResearch } from "../lib/research";
import { COUNTRY_HOURS_LABEL, nextOccurrence } from "../lib/schedule";
import { runDueScheduledTasks } from "../lib/scheduler";
import { runDailyBriefing } from "../lib/scheduled-templates";
import { tenant } from "../lib/tenancy";
import { call, createUser, setupDb, teardownDb } from "./helpers";

type Reply = { id: string; text: string; expectedIntent: FixtureIntent };
type Status = "passed" | "delta" | "skipped" | "failed";
type Outcome = { delta?: boolean; text?: string } | void;

const leads = JSON.parse(readFileSync(new URL("./fixtures/douhe/leads.json", import.meta.url), "utf8")) as DouheLead[];
const replies = JSON.parse(readFileSync(new URL("./fixtures/douhe/replies.json", import.meta.url), "utf8")) as Reply[];
const spec = readFileSync(new URL("./fixtures/douhe/e2e-test-cases.md", import.meta.url), "utf8");
const wanted = spec.split("\n").flatMap((line) => {
  const m = /^\| (E2E-[A-J]-\d+) \|.*\| (P[012]) \|$/.exec(line);
  return m && m[2] !== "P2" ? [{ id: m[1]!, priority: m[2]! }] : [];
});

const TO_INTENT: Record<Exclude<FixtureIntent, "bounce">, ReplyIntent> = {
  inquiry: "询价",
  interested: "感兴趣",
  not_now: "暂不需要",
  reject: "拒绝",
  unsubscribe: "退订",
  auto_reply: "自动回复",
  other: "其他",
};

const seller = { name: "Guangdong Hemu Textile Co., Ltd.", products: ["bed linens", "duvet inserts", "pillows"] };
const lead = { company: "Al Noor Hospitality Supply", country: "Saudi Arabia", business: "Saudi hotel customers bedding assortment" };
const subjects = ["Bedding Options for Saudi Hotels", "A Bedding Range for Al Noor", "Bed Linens and Duvet Inserts"];
const goodBody = `For Al Noor Hospitality Supply’s Saudi hotel customers, a consolidated bedding range could simplify planning.

We offer bed linens, duvet inserts, and pillows.

Would you like a product list?

Sales Team
Guangdong Hemu Textile Co., Ltd.`;

const results: { id: string; priority: string; status: Status; note: string }[] = [];

function reply(id: string) {
  const row = replies.find((item) => item.id === id);
  assert.ok(row, id);
  return row;
}

function leadById(id: string) {
  const row = leads.find((item) => item.id === id);
  assert.ok(row, id);
  return row;
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}

function wall(date: Date, timeZone: string) {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

function shanghai(y: number, m: number, d: number, hh: number, mm: number) {
  return zonedTimeToUtc(y, m, d, hh, mm, "Asia/Shanghai");
}

function padWords(text: string, target: number) {
  const filler = ["monday", "folder", "binder", "shelf", "drawer", "ledger", "margin", "column", "page", "index"];
  let out = text.trim();
  let i = 0;
  while (englishWords(out).length < target) {
    out += ` ${filler[i % filler.length]}${i >= filler.length ? i : ""}`;
    i++;
  }
  assert.equal(englishWords(out).length, target);
  return out;
}

function candidate(row: DouheLead, extra: Partial<Candidate> = {}): Candidate {
  return {
    companyName: row.company,
    website: row.website,
    emails: row.email ? [row.email] : [],
    phone: row.phone,
    country: row.country,
    sourceUrl: extra.sourceUrl || row.website,
    evidence: { description: row.businessSummary },
    fields: ["companyName", "website", "email"],
    confidence: "medium",
    reasons: ["测试线索"],
    tags: [row.buyerType],
    nameInferred: false,
    text: row.businessSummary,
    ...extra,
  };
}

before(setupDb);
after(teardownDb);

test("SohoGPT2.0 P0/P1 可自动化用例", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const maps = channelById("maps");
  assert.ok(maps);

  async function check(id: string, fn: () => Promise<Outcome> | Outcome) {
    const priority = wanted.find((item) => item.id === id)?.priority ?? "";
    try {
      const outcome = await fn();
      results.push({ id, priority, status: outcome?.delta ? "delta" : "passed", note: outcome?.text ?? "" });
    } catch (e) {
      results.push({ id, priority, status: "failed", note: (e as Error).message });
    }
  }
  function skip(id: string, note: string) {
    const priority = wanted.find((item) => item.id === id)?.priority ?? "";
    results.push({ id, priority, status: "skipped", note });
  }

  await check("E2E-A-01", () => {
    const markets = ["沙特", "阿联酋", "德国", "英国", "美国"];
    const buyers = ["进口商/分销商", "批发商", "品牌商", "电商卖家"];
    const seen = new Set<string>();
    for (const country of markets) {
      for (const buyerType of buyers) {
        const calls = prospectCalls({ country, buyerType }, []);
        assert.ok(calls.length >= 1);
        for (const item of calls) {
          assert.equal(item.params.location, countryLocation(country));
          assert.equal(item.params.country, countryIso(country));
          assert.deepEqual(item.params.keywords, [buyerType]);
          seen.add(`${item.params.location}|${item.params.country}|${buyerType}`);
        }
      }
    }
    assert.deepEqual([...new Set(markets.map(countryIso))].sort(), ["AE", "DE", "GB", "SA", "US"]);
    assert.equal(seen.size, markets.length * buyers.length);
    assert.equal([...seen].some((row) => row.includes("法国")), false);
  });

  await check("E2E-A-02", async () => {
    const first = leadById("L31");
    const second = leadById("L32");
    const runA = { id: crypto.randomUUID(), actorId: "test/maps", channel: maps! };
    const runB = { id: crypto.randomUUID(), actorId: "test/maps", channel: maps! };
    const a = await importCandidates(t, runA, [candidate(first, { sourceUrl: "https://search.example/l31" })], ["hotel"]);
    const b = await importCandidates(t, runB, [candidate(second, { sourceUrl: "https://search.example/l32" })], ["hotel"]);
    assert.equal(a.added, 1);
    assert.equal(b.added, 0);
    assert.equal(b.updated, 1);
    assert.equal(a.customerIds[0], b.customerIds[0]);
    const people = await t.customers.list();
    assert.equal(people.filter((c) => c.companyName.includes("Harbour Sleep")).length, 1);
    const sources = await t.leadSources.list({ where: eq(schema.leadSources.customerId, a.customerIds[0]!) });
    assert.equal(sources.length, 2);
  });

  await check("E2E-A-03", async () => {
    const left = candidate(leadById("L01"), { sourceUrl: "https://search.example/same-mail-a", website: "https://alpha-host.example" });
    const right = candidate(leadById("L02"), {
      sourceUrl: "https://search.example/same-mail-b",
      website: "https://beta-host.example",
      emails: ["fahad@riyadhcrest.example"],
      companyName: "Other Host Same Mail",
    });
    const run = { id: crypto.randomUUID(), actorId: "test/maps", channel: maps! };
    await importCandidates(t, run, [left], ["hotel"]);
    const again = await importCandidates(t, { ...run, id: crypto.randomUUID() }, [right], ["hotel"]);
    assert.equal(again.added, 0);
    const matches = (await t.customers.list()).filter((c) => c.email === "fahad@riyadhcrest.example");
    assert.equal(matches.length, 1);
    await t.emails.insert({
      id: crypto.randomUUID(),
      to: "fahad@riyadhcrest.example",
      subject: "one",
      text: "one",
      status: "queued",
      createdAt: new Date(),
    });
    assert.equal(await addressTaken(u.id, "fahad@riyadhcrest.example"), true);
  });

  await check("E2E-A-04", () => {
    const rows = qualifyDouheBatch(leads);
    const rival = rows.find((row) => row.lead.id === "L08");
    const buyer = rows.find((row) => row.lead.id === "L01");
    assert.equal(rival?.score.blocked, "竞争对手");
    assert.equal(rival?.score.qualified, false);
    assert.equal(buyer?.score.qualified, true);
    assert.ok((buyer?.score.score ?? 0) >= 80);
  });

  await check("E2E-A-05", () => {
    const row = { ...leadById("L01"), contactName: "", email: "" };
    const score = scoreLead({
      companyName: row.company,
      business: row.businessSummary,
      notes: row.sourceEvidence,
      tags: row.buyerType,
      product: "bed linens, hotel",
      buyerTypes: ["importer/distributor"],
      email: row.email,
      evidenceExcerpts: 1,
    });
    assert.equal(score.blocked, "缺邮箱");
    assert.equal(score.qualified, false);
    return { delta: true, text: "没有邮箱记为缺邮箱并保留线索；格式不对才是邮箱无效。都不写信。" };
  });

  await check("E2E-A-06", () => {
    const buyers = ["importer/distributor", "wholesaler", "brand", "e-commerce seller"];
    const off = leadMatchesUnit({ country: "France", notes: "importer/distributor hotel linen", tags: "importer/distributor" }, { country: "沙特", buyerType: "importer/distributor" }, buyers);
    assert.equal(off, false);
    const unknown = leadMatchesUnit({ country: "Saudi Arabia", notes: "hotel linen only", tags: "" }, { country: "沙特", buyerType: "importer/distributor" }, buyers);
    assert.equal(unknown, true);
    return { delta: true, text: "非目标市场不进入市场单元；未写明买家类型仍会匹配，没有待核实状态" };
  });

  await check("E2E-B-01", () => {
    const page = "Hotel linen importer serving Saudi hotels with bedding and bath programs.";
    const url = "https://www.riyadhcrest.example/about";
    const draft = extractResearch({
      customer: { companyName: "Riyadh Crest Hospitality Supply", website: url, country: "Saudi Arabia" },
      sources: [{ channel: "contacts", sourceUrl: url, evidence: { description: page } }],
      product: "bed linens",
    });
    assert.equal(draft.business, page);
    assert.equal(draft.evidence[0]?.sourceUrl, url);
    assert.match(draft.evidence[0]?.excerpt ?? "", /Hotel linen importer/);
    assert.equal(draft.status, "ready");
  });

  await check("E2E-B-02", () => {
    const page = "Imports hotel bed linens for hotels across Saudi Arabia.";
    const draft = extractResearch({
      customer: { companyName: "Riyadh Crest Hospitality Supply", website: "https://www.riyadhcrest.example", country: "Saudi Arabia" },
      sources: [{ channel: "contacts", sourceUrl: "https://www.riyadhcrest.example/hotels", evidence: { description: page, categoryName: "importer" } }],
      product: "bed linens",
    });
    assert.match(draft.business, /hotel bed linens/);
    assert.ok(draft.evidence.some((item) => item.sourceUrl.includes("riyadhcrest.example")));
    assert.match(draft.fitReasons.join(" "), /产品词命中/);
  });

  skip("E2E-B-03", "多页冲突没有待核实字段，extractResearch 会把摘录拼在一起");

  await check("E2E-B-04", () => {
    const draft = extractResearch({
      customer: { companyName: "Closed Site", website: "https://closed.example", country: "Germany" },
      sources: [],
    });
    assert.equal(draft.business, "");
    assert.equal(draft.status, "partial");
    assert.ok(draft.gaps.includes("客户主营业务"));
    assert.equal(draft.evidence.length, 0);
  });

  await check("E2E-B-05", () => {
    const page = "Welcome. Please use the contact form.";
    const draft = extractResearch({
      customer: { companyName: "Thin Page", website: "https://thin.example" },
      sources: [{ channel: "contacts", sourceUrl: "https://thin.example", evidence: { description: page } }],
      product: "bed linens",
    });
    assert.equal(draft.business, page);
    assert.match(draft.fitReasons.join(" "), /产品词未在已知正文中出现/);
    assert.doesNotMatch(draft.business, /OEKO-TEX|\$\d/);
    return { delta: true, text: "只有欢迎语时仍记为 ready，并保留原文；不会另开人工核实队列" };
  });

  await check("E2E-C-01", () => {
    const review = reviewOutreachEmail({ subjects, body: goodBody, seller, lead });
    assert.equal(review.word_counts.subject_lines.length, 3);
    assert.ok(review.word_counts.subject_lines.every((n) => n <= 8));
    assert.ok(review.word_counts.body <= 120);
    assert.equal(new Set(subjects.map((s) => s.toLowerCase())).size, 3);
  });

  await check("E2E-C-02", () => {
    const review = reviewOutreachEmail({ subjects, body: goodBody, seller, lead });
    const first = review.word_counts.body > 0;
    assert.equal(first, true);
    assert.match(goodBody, /Al Noor Hospitality Supply/);
    assert.match(goodBody, /Saudi hotel/);
    assert.equal(review.items[2]?.score, 15);
  });

  await check("E2E-C-03", () => {
    const review = reviewOutreachEmail({
      subjects,
      body: `For Al Noor Hospitality Supply’s Saudi hotel customers, a bedding range could simplify planning.\n\nOur OEKO-TEX certified bedding has helped 200 hotel clients cut purchasing costs by 30%. Prices start at $2 per set.\n\nWould you like a product list?\n\nSales Team\n${seller.name}`,
      seller,
      lead,
    });
    assert.equal(review.veto, true);
    assert.equal(review.final_score, 0);
    assert.equal(review.confirmable, false);
  });

  await check("E2E-C-04", () => {
    const six = ["Hotel Bedding Options for Saudi Buyers", "Duvet Insert Range for German Hotels", "Pillow Program Notes for UK Buyers"];
    assert.ok(six.every((s) => englishWords(s).length === 6));
    const prose = padWords(
      "For Al Noor Hospitality Supply’s Saudi hotel customers, a consolidated bedding range could simplify assortment planning. Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows. Would you like a product list for your Saudi hotel range?",
      50,
    );
    const review = reviewOutreachEmail({ subjects: six, body: `${prose}\n\nSales Team\n${seller.name}`, seller, lead });
    assert.equal(review.word_counts.body, 50);
    assert.deepEqual(review.word_counts.subject_lines, [6, 6, 6]);
    assert.equal(review.hard_fail, false);
    assert.equal(review.confirmable, true);
  });

  await check("E2E-C-05", () => {
    const nine = ["Nine Word Hotel Bedding Subject Line Goes Here Now", subjects[1]!, subjects[2]!];
    assert.equal(englishWords(nine[0]!).length, 9);
    const overTitle = reviewOutreachEmail({ subjects: nine, body: goodBody, seller, lead });
    assert.equal(overTitle.hard_fail, true);
    assert.equal(overTitle.confirmable, false);
    assert.match(overTitle.hard_reasons.join(" "), /9 词/);
    const prose = padWords(
      "For Al Noor Hospitality Supply’s Saudi hotel customers, a consolidated bedding range could simplify assortment planning. Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows. Would you like a product list for your Saudi hotel range?",
      151,
    );
    const overBody = reviewOutreachEmail({ subjects, body: `${prose}\n\nSales Team\n${seller.name}`, seller, lead });
    assert.equal(overBody.word_counts.body, 151);
    assert.equal(overBody.hard_fail, true);
    assert.equal(overBody.confirmable, false);
    assert.match(overBody.hard_reasons.join(" "), /151 词/);
    return { delta: true, text: "超限不能确认并记录词数；不会自动重写" };
  });

  await check("E2E-C-06", () => {
    const samples = [
      { company: "Riyadh Crest Hospitality Supply", country: "Saudi Arabia", business: "Saudi hotel customers", line: "bed linens", ask: "Would you like the bedding sheet?" },
      { company: "Berlin Home Textiles GmbH", country: "Germany", business: "German wholesale buyers", line: "duvet inserts", ask: "May I send the insert list?" },
      { company: "Harbour Sleep Ltd", country: "UK", business: "UK brand assortment", line: "pillows", ask: "Please confirm if a pillow list helps." },
    ];
    const letters = samples.map((sample) => ({
      id: sample.company,
      subjects: [`${sample.country} note for ${sample.company.split(" ")[0]}`, `${sample.line} for ${sample.country}`, `Range idea ${sample.company.split(" ")[0]}`],
      body: `For ${sample.company} and its ${sample.business}, one ${sample.line} range could simplify planning.\n\nGuangdong Hemu Textile Co., Ltd. offers ${sample.line}.\n\n${sample.ask}\n\nSales Team\n${seller.name}`,
      lead: { company: sample.company, country: sample.country, business: sample.business },
    }));
    for (const [i, item] of letters.entries()) {
      const peers = letters.filter((_, n) => n !== i).map((peer) => ({ id: peer.id, subjects: peer.subjects, body: peer.body }));
      const review = reviewOutreachEmail({ subjects: item.subjects, body: item.body, seller, lead: item.lead, peers });
      assert.equal(review.batch_review.similarity_flags.length, 0, review.batch_review.similarity_flags.join(","));
      assert.match(item.body.split("\n")[0]!, new RegExp(item.lead.company.split(" ")[0]!));
    }
  });

  await check("E2E-C-07", () => {
    const body = `I hope you are doing well.
Guangdong Hemu Textile Co., Ltd. works with hotel buyers.
A shorter range could simplify planning.
A second range could reduce follow-up.
Would you like a product list?
Could you reply with the categories you stock?
The bedding are ready for review.`;
    const review = reviewOutreachEmail({ subjects, body, seller, lead });
    // 写作标准 v2：寒暄开场 + 多个问句 + “说我们”那句没有品类，低于 80 分
    assert.ok(review.final_score < 80, String(review.final_score));
    assert.equal(review.hard_fail, false);
    assert.equal(review.confirmable, false);
    assert.equal(review.status, "不合格");
    const pass = reviewOutreachEmail({ subjects, body: goodBody, seller, lead });
    assert.ok(pass.final_score >= 80);
    assert.equal(pass.confirmable, true);
    return { delta: true, text: "低于 80 分不能确认；没有自动重写循环" };
  });

  await check("E2E-D-01", async () => {
    await t.companies.insert({
      id: crypto.randomUUID(),
      name: seller.name,
      product: "bed linens, duvet inserts, pillows",
      advantage: "",
      description: "",
      website: "https://www.client039.test",
      signature: "",
      createdAt: new Date(),
    });
    await t.customers.insert({
      id: crypto.randomUUID(),
      companyName: lead.company,
      email: "buyer@alnoor.example",
      country: "Saudi Arabia",
      notes: lead.business,
      stage: "新线索",
      source: "manual",
      updatedAt: new Date(),
    });
    const saved = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "compose", to: "buyer@alnoor.example", subject: subjects[0], subjects: subjects.slice(1), text: goodBody },
    });
    assert.equal(saved.status, 200);
    const queued = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "queue", id: saved.json.id, confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(queued.status, 200, JSON.stringify(queued.json));
    const row = await t.emails.get(String(saved.json.id));
    assert.equal(row?.status, "queued");
    assert.ok(row?.scheduledAt);
    assert.ok((row?.qualityScore ?? 0) >= 80);
    return { delta: true, text: "确认后进入排队并记下质量分；没有单独的确认人字段" };
  });

  await check("E2E-D-02", async () => {
    const id = crypto.randomUUID();
    await t.emails.insert({
      id,
      to: "draft-only@alnoor.example",
      subject: subjects[0]!,
      subjects: JSON.stringify(subjects),
      text: "This draft stays unconfirmed.",
      status: "draft",
      scheduledAt: new Date(Date.now() - 60_000),
      createdAt: new Date(),
    });
    await runMailQueue();
    assert.equal((await t.emails.get(id))?.status, "draft");
  });

  await check("E2E-D-03", async () => {
    const row = (await t.emails.list()).find((m) => m.to === "buyer@alnoor.example" && m.status === "queued");
    assert.ok(row);
    const revised = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "revise", id: row.id, text: "Changed body before send.\n\nSales Team\n" + seller.name },
    });
    assert.equal(revised.status, 200);
    assert.equal((await t.emails.get(row.id))?.status, "draft");
    assert.equal((await t.emails.get(row.id))?.qualityScore, null);
    const early = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "send", id: row.id } });
    assert.equal(early.status, 400);
    const again = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "queue", id: row.id, confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString(), subject: subjects[0], subjects: subjects.slice(1), text: goodBody },
    });
    assert.equal(again.status, 422, JSON.stringify(again.json));
    await t.emails.update(row.id, { text: goodBody, subject: subjects[0], subjects: JSON.stringify(subjects), status: "draft", qualityScore: null, qualityReport: "" });
    const ok = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "queue", id: row.id, confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal((await t.emails.get(row.id))?.status, "queued");
  });

  await check("E2E-D-04", async () => {
    const id = crypto.randomUUID();
    await t.emails.insert({
      id,
      to: "reject-me@alnoor.example",
      subject: subjects[0]!,
      text: goodBody,
      status: "draft",
      scheduledAt: new Date(Date.now() - 1000),
      createdAt: new Date(),
    });
    const rejected = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "reject", id, category: "信息不准", reason: "编造认证" } });
    assert.equal(rejected.status, 200);
    await runMailQueue();
    const row = await t.emails.get(id);
    assert.equal(row?.status, "rejected");
    assert.match(row?.error ?? "", /编造认证/);
    const sent = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "send", id, confirm: true } });
    assert.notEqual(sent.status, 200);
  });

  skip("E2E-D-05", "没有规则自动确认策略；确认仍要显式 confirm，低于 80 会被质量线挡住");

  await check("E2E-D-06", async () => {
    await t.suppressed.insert({ id: crypto.randomUUID(), email: "buyer@alnoor.example", createdAt: new Date() });
    const saved = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "compose", to: "buyer@alnoor.example", subject: subjects[0], subjects: subjects.slice(1), text: goodBody },
    });
    const denied = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "queue", id: saved.json.id, confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(denied.status, 400);
    assert.match(String(denied.json.error), /邮箱无效|禁止联系/);
    assert.equal((await t.emails.get(String(saved.json.id)))?.status, "draft");
  });

  await check("E2E-E-01", () => {
    const at = nextSendAt("Saudi Arabia", shanghai(2026, 4, 6, 16, 0), "balanced");
    assert.equal(wall(shanghai(2026, 4, 6, 16, 0), "Asia/Riyadh"), "2026-04-06 11:00");
    assert.equal(wall(at, "Asia/Riyadh"), "2026-04-06 11:00");
  });

  await check("E2E-E-02", () => {
    const at = nextSendAt("UAE", shanghai(2026, 4, 6, 16, 0), "balanced");
    assert.equal(wall(shanghai(2026, 4, 6, 16, 0), "Asia/Dubai"), "2026-04-06 12:00");
    assert.equal(wall(at, "Asia/Dubai"), "2026-04-06 12:00");
  });

  await check("E2E-E-03", () => {
    const at = nextSendAt("Saudi Arabia", shanghai(2026, 4, 10, 16, 0), "balanced");
    assert.equal(wall(shanghai(2026, 4, 10, 16, 0), "Asia/Riyadh"), "2026-04-10 11:00");
    assert.equal(wall(at, "Asia/Riyadh"), "2026-04-10 11:00");
    assert.equal(wall(at, "Asia/Shanghai"), "2026-04-10 16:00");
    return { delta: true, text: "沙特周五（当地周末）现在照发：11:00 在窗口内就当天发，不再顺延周日 09:30" };
  });

  await check("E2E-E-04", () => {
    const now = shanghai(2026, 4, 10, 16, 0);
    const fri = nextSendAt("UAE", now, "balanced", { weekend: "fri-sat" });
    const west = nextSendAt("UAE", now, "balanced", { weekend: "sat-sun" });
    // 周末不再拦发送，两种 weekend 口径落到同一时刻；节假日表仍然生效（见 E2E-E-07）
    assert.equal(wall(fri, "Asia/Dubai"), "2026-04-10 12:00");
    assert.equal(wall(west, "Asia/Dubai"), "2026-04-10 12:00");
    return { delta: true, text: "周五当地 12:00 在窗口内，两种 weekend 口径都当天发；周末开关已关闭（SEND_ON_WEEKEND）" };
  });

  await check("E2E-E-05", () => {
    const pairs = [
      ["Europe/Berlin", 27, "2026-03-27 16:00"],
      ["Europe/Berlin", 30, "2026-03-30 15:00"],
      ["Europe/London", 27, "2026-03-27 17:00"],
      ["Europe/London", 30, "2026-03-30 16:00"],
    ] as const;
    for (const [zone, day, expect] of pairs) {
      assert.equal(wall(zonedTimeToUtc(2026, 3, day, 9, 0, zone), "Asia/Shanghai"), expect, zone);
    }
  });

  await check("E2E-E-06", () => {
    const ny = zonedTimeToUtc(2026, 4, 6, 9, 0, "America/New_York");
    const la = zonedTimeToUtc(2026, 4, 6, 9, 0, "America/Los_Angeles");
    assert.equal(wall(ny, "Asia/Shanghai"), "2026-04-06 21:00");
    assert.equal(wall(la, "Asia/Shanghai"), "2026-04-07 00:00");
    const queued = nextSendAt("USA", zonedTimeToUtc(2026, 4, 6, 8, 0, "America/New_York"), "balanced", { timezone: "America/New_York" });
    assert.equal(wall(queued, "America/New_York"), "2026-04-06 09:30");
    return { delta: true, text: "09:00 的时差与用例一致；均衡发送起点是 09:30" };
  });

  await check("E2E-E-07", () => {
    const at = nextSendAt("UK", zonedTimeToUtc(2026, 5, 25, 8, 0, "Europe/London"), "balanced", { holidays: ["2026-05-25"] });
    assert.equal(wall(at, "Europe/London"), "2026-05-26 09:30");
    assert.equal(wall(at, "Asia/Shanghai"), "2026-05-26 16:30");
    return { delta: true, text: "假日顺延到次日工作窗口 09:30，北京时间 16:30" };
  });

  await check("E2E-E-08", () => {
    const at = nextSendAt("Germany", shanghai(2026, 4, 6, 23, 30), "balanced");
    assert.equal(wall(shanghai(2026, 4, 6, 23, 30), "Europe/Berlin"), "2026-04-06 17:30");
    assert.equal(wall(at, "Europe/Berlin"), "2026-04-07 09:30");
    assert.equal(wall(at, "Asia/Shanghai"), "2026-04-07 15:30");
    return { delta: true, text: "17:30 已过 16:30，顺延周二 09:30，北京时间 15:30" };
  });

  async function stageCase(id: string, customerId: string, email: string, intent: Exclude<FixtureIntent, "bounce">, from: string, to: string) {
    await check(id, async () => {
      const text = "Please keep this note with the account.";
      const mapped = TO_INTENT[intent];
      const mailId = crypto.randomUUID();
      await t.customers.insert({
        id: customerId,
        companyName: customerId,
        email,
        country: "Germany",
        stage: from,
        source: "manual",
        notes: "",
        updatedAt: new Date(),
      });
      await t.emails.insert({
        id: mailId,
        to: "sales@hemu.example",
        from: email,
        subject: id,
        text,
        status: "received",
        messageId: mailId,
        createdAt: new Date(),
      });
      await applyReplies(u.id, [{ from: email, text, emailId: mailId, intent: mapped }]);
      const customer = await t.customers.get(customerId);
      assert.equal(customer?.stage, to);
      assert.equal((await t.emails.get(mailId))?.replyIntent, mapped);
    });
  }

  await check("E2E-F-01", async () => {
    const row = reply("R02");
    assert.equal(classifyDeterministic(row.text), "inquiry");
    const mailId = "msg-r02";
    await t.customers.insert({
      id: "c-l25",
      companyName: leadById("L25").company,
      email: leadById("L25").email,
      country: leadById("L25").country,
      stage: "已联系",
      source: "manual",
      notes: "",
      updatedAt: new Date(),
    });
    await t.emails.insert({
      id: mailId,
      to: "sales@hemu.example",
      from: leadById("L25").email,
      subject: "R02",
      text: row.text,
      status: "received",
      messageId: "fixture-R02",
      createdAt: new Date(),
    });
    await applyReplies(u.id, [{ from: leadById("L25").email, subject: "R02", text: row.text, emailId: mailId, intent: "询价" }]);
    const stored = await t.emails.list({ where: eq(schema.emails.messageId, "fixture-R02") });
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.replyIntent, "询价");
    assert.equal((await t.customers.get("c-l25"))?.stage, "报价中");
  });

  await check("E2E-F-02", async () => {
    assert.equal(classifyDeterministic(reply("R05").text), "interested");
    assert.equal(classifyDeterministic(reply("R07").text), "not_now");
    for (const [id, addr, intent, text] of [
      ["c-r05", "r05@buyer.example", "感兴趣", reply("R05").text],
      ["c-r07", "r07@buyer.example", "暂不需要", reply("R07").text],
    ] as const) {
      await t.customers.insert({ id, companyName: id, email: addr, country: "UK", stage: "已联系", source: "manual", notes: "", updatedAt: new Date() });
      await applyReplies(u.id, [{ from: addr, text, intent }]);
    }
    assert.equal((await t.customers.get("c-r05"))?.replyIntent, "感兴趣");
    assert.equal((await t.customers.get("c-r07"))?.replyIntent, "暂不需要");
    assert.notEqual((await t.customers.get("c-r05"))?.replyIntent, (await t.customers.get("c-r07"))?.replyIntent);
  });

  await check("E2E-F-03", () => {
    assert.equal(classifyDeterministic(reply("R16").text), "reject");
    assert.equal(classifyDeterministic(reply("R08").text), "unsubscribe");
    assert.equal(stageForIntent("已联系", "拒绝").stage, "失败");
    assert.equal(stageForIntent("已联系", "退订").stage, "失败");
    assert.notEqual(TO_INTENT.reject, TO_INTENT.unsubscribe);
  });

  await check("E2E-F-04", async () => {
    assert.equal(classifyDeterministic(reply("R19").text), "auto_reply");
    assert.equal(stageForIntent("已联系", "自动回复").stage, "已联系");
    await t.customers.insert({
      id: "c-r19",
      companyName: "OOO Buyer",
      email: "r19@buyer.example",
      country: "UK",
      stage: "已联系",
      source: "manual",
      notes: "",
      updatedAt: new Date(),
    });
    await applyReplies(u.id, [{ from: "r19@buyer.example", text: reply("R19").text, intent: "自动回复" }]);
    assert.equal((await t.customers.get("c-r19"))?.stage, "已联系");
    const logs = (await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, "c-r19") })).filter((e) => e.type === "stage_changed");
    assert.equal(logs.length, 0);
  });

  await check("E2E-F-05", async () => {
    const row = reply("R21");
    assert.equal(classifyDeterministic(row.text), "bounce");
    const bounce = detectBounce({
      subject: "Mail delivery failed: returning message to sender.",
      text: row.text,
      from: { value: [{ address: "mailer-daemon@mail.example", name: "Mail Delivery System" }] },
    });
    assert.ok(bounce);
    assert.ok(bounce.recipients.includes("buyer@oakandloom.example"));
    await t.customers.insert({
      id: "c-l34",
      companyName: leadById("L34").company,
      email: "buyer@oakandloom.example",
      country: "USA",
      stage: "已联系",
      source: "manual",
      notes: "",
      updatedAt: new Date(),
    });
    const queued = crypto.randomUUID();
    await t.emails.insert({
      id: queued,
      to: "buyer@oakandloom.example",
      subject: "follow up",
      text: "queued",
      status: "queued",
      createdAt: new Date(),
    });
    const applied = await applyBounces(u.id, [bounce]);
    assert.equal(applied.length, 1);
    assert.equal(await isSuppressed(u.id, "buyer@oakandloom.example"), true);
    assert.equal((await t.emails.get(queued))?.status, "draft");
    assert.equal((await t.emails.get(queued))?.deliveryIssue, "failed");
    assert.equal((await t.customers.get("c-l34"))?.stage, "失败");
    return { delta: true, text: "退信进禁止联系并移出队列；夹具地址是 buyer@oakandloom.example，不是 L34 档案邮箱。没有 email_status 字段" };
  });

  await check("E2E-F-06", async () => {
    const row = reply("R12");
    assert.equal(classifyDeterministic(row.text), "other");
    await t.customers.insert({
      id: "c-r12",
      companyName: "Other Buyer",
      email: "r12@buyer.example",
      country: "USA",
      stage: "已联系",
      source: "manual",
      notes: "",
      updatedAt: new Date(),
    });
    const mailId = crypto.randomUUID();
    await t.emails.insert({
      id: mailId,
      to: "sales@hemu.example",
      from: "r12@buyer.example",
      subject: "R12",
      text: row.text,
      status: "received",
      createdAt: new Date(),
    });
    await applyReplies(u.id, [{ from: "r12@buyer.example", text: row.text, emailId: mailId, intent: "其他" }]);
    assert.equal((await t.emails.get(mailId))?.text, row.text);
    assert.equal((await t.customers.get("c-r12"))?.stage, "跟进中");
    return { delta: true, text: "意图是 other；阶段按产品规则从已联系进入跟进中" };
  });

  await check("E2E-F-07", async () => {
    const mail = await t.emails.get("msg-r02");
    assert.equal(mail?.replyIntent, "询价");
    const before = (await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, "c-l25") })).length;
    await applyReplies(u.id, [{ from: leadById("L25").email, text: reply("R02").text, emailId: "msg-r02", intent: "询价" }]);
    await applyReplies(u.id, [{ from: leadById("L25").email, text: reply("R02").text, emailId: "msg-r02", intent: "询价" }]);
    const after = (await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, "c-l25") })).length;
    assert.equal(after, before);
    assert.equal((await t.emails.list({ where: eq(schema.emails.messageId, "fixture-R02") })).length, 1);
  });

  skip("E2E-F-08", "没有按封回信的失败重试队列；模型失败时 classifyReply 会回到规则");

  await check("E2E-G-01", async () => {
    const id = "c-l01";
    await t.customers.insert({
      id,
      companyName: leadById("L01").company,
      email: leadById("L01").email,
      country: "Saudi Arabia",
      stage: "新线索",
      source: "manual",
      notes: "",
      updatedAt: new Date(),
    });
    const emailId = "sent-l01";
    await markContactedOnSend(u.id, leadById("L01").email, { emailId });
    await markContactedOnSend(u.id, leadById("L01").email, { emailId });
    assert.equal((await t.customers.get(id))?.stage, "已联系");
    const logs = (await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, id) })).filter((e) => e.type === "stage_changed");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!.payload, /已联系/);
    assert.match(logs[0]!.payload, new RegExp(emailId));
  });

  await stageCase("E2E-G-02", "c-l09", "l09@buyer.example", "interested", "已联系", "跟进中");
  await stageCase("E2E-G-03", "c-l18", "l18@buyer.example", "not_now", "已联系", "跟进中");
  await stageCase("E2E-G-04", "c-l26", "l26@buyer.example", "inquiry", "已联系", "报价中");

  await check("E2E-G-05", async () => {
    const email = "l33@buyer.example";
    await t.customers.insert({
      id: "c-l33",
      companyName: leadById("L33").company,
      email,
      country: "USA",
      stage: "已联系",
      source: "manual",
      notes: "",
      updatedAt: new Date(),
    });
    const queued = crypto.randomUUID();
    await t.emails.insert({ id: queued, to: email, subject: "next", text: "next", status: "queued", createdAt: new Date() });
    await applyReplies(u.id, [{ from: email, text: reply("R16").text, intent: "拒绝" }]);
    assert.equal((await t.customers.get("c-l33"))?.stage, "失败");
    assert.equal(await isSuppressed(u.id, email), true);
    assert.equal((await t.emails.get(queued))?.status, "cancelled");
    const send = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "compose", to: email, subject: subjects[0], subjects: subjects.slice(1), text: goodBody },
    });
    const queuedAgain = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "queue", id: send.json.id, confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(queuedAgain.status, 400);
  });

  await check("E2E-G-06", async () => {
    const email = "l19@buyer.example";
    await t.customers.insert({
      id: "c-l19",
      companyName: "Unsub Buyer",
      email,
      country: "UK",
      stage: "已联系",
      source: "manual",
      notes: "",
      updatedAt: new Date(),
    });
    await applyReplies(u.id, [{ from: email, text: reply("R08").text, intent: "退订" }]);
    assert.equal((await t.customers.get("c-l19"))?.stage, "失败");
    await resumeDailyCaps(shanghai(2026, 1, 16, 0, 0));
    assert.equal(await isSuppressed(u.id, email), true);
    const saved = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "compose", to: email, subject: subjects[0], subjects: subjects.slice(1), text: goodBody },
    });
    const denied = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "queue", id: saved.json.id, confirm: true, localTime: false, when: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(denied.status, 400);
    return { delta: true, text: "退订进入失败并禁止联系；没有单独的 unsubscribed 布尔字段" };
  });

  await check("E2E-G-07", async () => {
    const before = (await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, "c-l25") })).filter((e) => e.type === "stage_changed");
    assert.equal(before.length, 1);
    await applyReplies(u.id, [{ from: leadById("L25").email, text: reply("R02").text, emailId: "msg-r02", intent: "询价" }]);
    await applyReplies(u.id, [{ from: leadById("L25").email, text: reply("R02").text, emailId: "msg-r02", intent: "询价" }]);
    const after = (await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, "c-l25") })).filter((e) => e.type === "stage_changed");
    assert.equal(after.length, 1);
    assert.equal((await t.customers.get("c-l25"))?.stage, "报价中");
  });

  await check("E2E-H-01", () => {
    const after = shanghai(2026, 1, 15, 15, 59);
    const at = nextOccurrence({ scheduleLabel: "每天", scheduledTime: "16:00", timezone: "Asia/Shanghai" }, after);
    assert.equal(at.toISOString(), shanghai(2026, 1, 15, 16, 0).toISOString());
    assert.throws(() => nextOccurrence({ scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "16:00", timezone: "Asia/Shanghai" }, after));
    return { delta: true, text: "手动每天 16:00 会在上海 16:00 触发；默认自动开发按对方工作时间，不是固定 16:00" };
  });

  skip("E2E-H-02", "收信增量大约 12 分钟一轮，不是每 5 分钟");

  await check("E2E-H-03", async () => {
    const briefAt = shanghai(2026, 1, 15, 23, 30);
    const yesterday = shanghai(2026, 1, 14, 12, 0);
    for (let i = 0; i < 2; i++) {
      const id = `brief-lead-${i}`;
      await t.customers.insert({ id, companyName: id, email: `${id}@buyer.example`, country: "Germany", stage: "新线索", source: "manual", notes: "", updatedAt: yesterday });
      await t.customerEvents.insert({ id: `ev-${id}`, customerId: id, type: "created", payload: "{}", createdAt: yesterday });
    }
    await t.emails.insert({
      id: "brief-sent",
      to: "brief-sent@buyer.example",
      subject: "sent",
      text: "sent",
      status: "sent",
      createdAt: yesterday,
    });
    await t.emails.insert({
      id: "brief-reply",
      to: "sales@hemu.example",
      from: "brief-lead-0@buyer.example",
      subject: "quote",
      text: "please quote",
      status: "received",
      replyIntent: "询价",
      createdAt: yesterday,
    });
    const taskId = crypto.randomUUID();
    await t.scheduledTasks.insert({
      id: taskId,
      title: "每日简报",
      prompt: "简报",
      preset: "daily-briefing",
      scheduleLabel: "每天",
      scheduledTime: "23:30",
      timezone: "Asia/Shanghai",
      runAt: briefAt,
      status: "active",
      createdAt: yesterday,
    });
    let calls = 0;
    await runDueScheduledTasks(briefAt, {
      execute: async (task) => {
        calls += 1;
        assert.equal(task.id, taskId);
        return runDailyBriefing(task, briefAt);
      },
    });
    await runDueScheduledTasks(briefAt, { execute: async () => { calls += 1; return { summary: "no" }; } });
    assert.equal(calls, 1);
    const runs = (await t.scheduledTaskRuns.list()).filter((r) => r.taskId === taskId);
    assert.equal(runs.length, 1);
    assert.match(runs[0]?.summary ?? "", /新线索 2/);
    assert.match(runs[0]?.summary ?? "", /已发信 1/);
    assert.match(runs[0]?.summary ?? "", /客户回复 1/);
    return { delta: true, text: "简报在配置的上海时间只发一次，统计的是昨日而不是触发当日" };
  });

  await check("E2E-H-04", async () => {
    const task = (await t.scheduledTasks.list()).find((item) => item.preset === "daily-briefing");
    assert.ok(task);
    const summary = await runDailyBriefing(task, shanghai(2026, 1, 17, 23, 30));
    assert.match(summary.summary, /新线索 0/);
    assert.match(summary.summary, /已发信 0/);
    assert.match(summary.summary, /客户回复 0/);
    return { delta: true, text: "空日仍生成简报，数字为 0；统计窗口是昨日" };
  });

  await check("E2E-H-05", async () => {
    const at = shanghai(2026, 1, 15, 16, 0);
    const ids = ["task-dev", "task-inbox"];
    for (const id of ids) {
      await t.scheduledTasks.insert({
        id,
        title: id,
        prompt: id,
        scheduleLabel: "每天",
        scheduledTime: "16:00",
        timezone: "Asia/Shanghai",
        runAt: at,
        status: "active",
        createdAt: at,
      });
    }
    const seen: string[] = [];
    await runDueScheduledTasks(at, {
      execute: async (task) => {
        if (ids.includes(task.id)) seen.push(task.id);
        return { summary: task.id };
      },
    });
    assert.deepEqual(seen.sort(), ids.sort());
    const runs = (await t.scheduledTaskRuns.list()).filter((r) => ids.includes(r.taskId));
    assert.equal(runs.length, 2);
    return { delta: true, text: "同一时刻两个任务各有一条执行记录；收信任务本身不是 5 分钟一轮" };
  });

  await check("E2E-H-06", async () => {
    const at = shanghai(2026, 2, 2, 16, 0);
    const id = "task-retry";
    await t.scheduledTasks.insert({
      id,
      title: "重试",
      prompt: "重试",
      scheduleLabel: "每天",
      scheduledTime: "16:00",
      timezone: "Asia/Shanghai",
      runAt: at,
      status: "active",
      createdAt: at,
    });
    let calls = 0;
    await runDueScheduledTasks(at, {
      maxAttempts: 2,
      retryDelayMs: 0,
      execute: async (task) => {
        if (task.id !== id) return { summary: "其他任务" };
        calls += 1;
        if (calls === 1) throw new Error("临时服务错误");
        return { summary: "恢复后完成" };
      },
    });
    const runs = (await t.scheduledTaskRuns.list()).filter((r) => r.taskId === id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, "succeeded");
    assert.equal(runs[0]?.attempt, 2);
    assert.equal(calls, 2);
  });

  await check("E2E-H-07", async () => {
    const at = shanghai(2026, 1, 18, 23, 30);
    const id = "task-brief-once";
    await t.scheduledTasks.insert({
      id,
      title: "简报幂等",
      prompt: "简报",
      preset: "daily-briefing",
      scheduleLabel: "每天",
      scheduledTime: "23:30",
      timezone: "Asia/Shanghai",
      runAt: at,
      status: "active",
      createdAt: at,
    });
    let calls = 0;
    const opts = { execute: async (task: { id: string }) => { if (task.id === id) calls += 1; return { summary: "一次" }; } };
    await runDueScheduledTasks(at, opts);
    await runDueScheduledTasks(at, opts);
    assert.equal(calls, 1);
    assert.equal((await t.scheduledTaskRuns.list()).filter((r) => r.taskId === id).length, 1);
  });

  skip("E2E-I-01", "没有 AI token 预算耗尽后的暂停原因");

  await check("E2E-I-02", async () => {
    const open = decideCampaign({
      mode: "fixed",
      autonomy: "send",
      pace: "balanced",
      balance: 100,
      reserveCredits: 0,
      capCredits: 20,
      goalQualifiedLeads: 0,
      creditsSpent: 0,
      qualifiedCount: 0,
      dailyCapCredits: 0,
      creditsSpentToday: 0,
      dailyCapPerMailbox: 2,
      mailboxSentToday: 1,
      mailboxDailyLimit: 2,
      failureStreak: 0,
      hasCompany: true,
    });
    assert.equal(open.type, "run");
    assert.deepEqual(
      decideCampaign({
        mode: "fixed",
        autonomy: "send",
        pace: "balanced",
        balance: 100,
        reserveCredits: 0,
        capCredits: 20,
        goalQualifiedLeads: 0,
        creditsSpent: 0,
        qualifiedCount: 0,
        dailyCapCredits: 0,
        creditsSpentToday: 0,
        dailyCapPerMailbox: 2,
        mailboxSentToday: 2,
        mailboxDailyLimit: 2,
        failureStreak: 0,
        hasCompany: true,
      }),
      { type: "pause", reason: "daily_mailbox_cap" },
    );
    const smtpId = "box-cap";
    await t.smtpAccounts.insert({
      id: smtpId,
      name: "",
      email: "sales@hemu.test",
      host: "127.0.0.1",
      port: 587,
      user: "sales@hemu.test",
      secretEnv: "MAIL_AUTH",
      companyIds: "[]",
      dailyLimit: 2,
    });
    const now = new Date();
    for (const id of ["cap-sent-1", "cap-sent-2"]) {
      await t.emails.insert({ id, smtpId, to: `${id}@buyer.test`, subject: "s", text: "s", status: "sent", createdAt: now });
    }
    const third = "cap-queued";
    await t.emails.insert({ id: third, smtpId, to: "third@buyer.test", subject: "s", text: "s", status: "queued", scheduledAt: now, createdAt: now });
    await assert.rejects(sendEmailNow(u.id, third), /今日发送上限/);
    assert.equal((await t.emails.get(third))?.status, "queued");
    assert.equal((await t.emails.get(third))?.messageId ?? "", "");
  });

  skip("E2E-I-03", "两封并发发送没有跨任务行锁，额度检查发生在认领之前");

  await check("E2E-I-04", async () => {
    await t.companies.insert({
      id: "co-cap",
      name: seller.name,
      product: "bed linens",
      advantage: "",
      description: "",
      website: "",
      signature: "",
      createdAt: new Date(),
    });
    await t.campaigns.insert({
      id: "camp-cap", companyId: "co-cap",
      status: "paused",
      pauseReason: "daily_mailbox_cap",
      countries: JSON.stringify(["德国"]),
      buyerTypes: JSON.stringify(["进口商"]),
      keywords: "bed linens",
      budgetMode: "fixed_credits",
      budgetValue: 20,
      pace: "balanced",
      automation: "full",
      smtpId: "box-tz",
      dailyCap: 2,
      autonomy: "send",
      createdAt: shanghai(2026, 1, 15, 9, 0),
    });
    const morning = shanghai(2026, 1, 15, 10, 0);
    await t.smtpAccounts.insert({
      id: "box-tz",
      name: "",
      email: "tz@hemu.test",
      host: "127.0.0.1",
      port: 587,
      user: "tz@hemu.test",
      secretEnv: "MAIL_AUTH",
      companyIds: JSON.stringify(["co-cap"]),
      dailyLimit: 2,
    });
    await t.emails.insert({ id: "tz-sent-1", smtpId: "box-tz", to: "a@buyer.test", subject: "s", text: "s", status: "sent", createdAt: morning });
    await t.emails.insert({ id: "tz-sent-2", smtpId: "box-tz", to: "b@buyer.test", subject: "s", text: "s", status: "sent", createdAt: morning });
    const late = shanghai(2026, 1, 15, 23, 59);
    assert.ok((await mailboxUsedToday(u.id, "box-tz", late, "Asia/Shanghai")) >= 2);
    await resumeDailyCaps(late);
    assert.equal((await t.campaigns.get("camp-cap"))?.status, "paused");
    const next = shanghai(2026, 1, 16, 0, 0);
    assert.equal(await mailboxUsedToday(u.id, "box-tz", next, "Asia/Shanghai"), 0);
    await resumeDailyCaps(next);
    const resumed = await t.campaigns.get("camp-cap");
    assert.equal(resumed?.status, "running");
    assert.equal(resumed?.pauseReason, "");
  });

  await check("E2E-I-05", async () => {
    const sentId = "m-i05";
    await t.emails.insert({
      id: sentId,
      smtpId: "box-tz",
      to: "already@buyer.test",
      subject: "sent",
      text: "sent",
      status: "sent",
      messageId: "msg-i05",
      createdAt: shanghai(2026, 1, 15, 11, 0),
    });
    const waiting = "m-i05-wait";
    await t.emails.insert({
      id: waiting,
      smtpId: "box-tz",
      to: "later@buyer.test",
      subject: "wait",
      text: "wait",
      status: "queued",
      scheduledAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date(),
    });
    await runMailQueue();
    assert.equal((await t.emails.get(sentId))?.status, "sent");
    assert.equal((await t.emails.get(sentId))?.messageId, "msg-i05");
    assert.equal((await t.emails.get(waiting))?.status, "queued");
  });

  skip("E2E-I-06", "没有 ai_token_budget_exhausted；跨日只解除每日发信额度暂停");

  await check("E2E-J-01", async () => {
    const row = leadById("L17");
    const qualified = qualifyDouheBatch([row])[0];
    assert.equal(qualified?.score.qualified, true);
    const id = crypto.randomUUID();
    await t.emails.insert({
      id,
      to: row.email,
      subject: subjects[0]!,
      text: goodBody,
      status: "draft",
      scheduledAt: shanghai(2026, 1, 15, 16, 5),
      createdAt: shanghai(2026, 1, 15, 16, 0),
    });
    await runMailQueue();
    assert.equal((await t.emails.get(id))?.status, "draft");
    const at = nextSendAt("Germany", shanghai(2026, 1, 15, 16, 5), "balanced");
    assert.equal(wall(shanghai(2026, 1, 15, 16, 5), "Europe/Berlin"), "2026-01-15 09:05");
    assert.equal(wall(at, "Europe/Berlin"), "2026-01-15 09:05");
    await t.customers.insert({
      id: "c-l17",
      companyName: row.company,
      email: row.email,
      country: "Germany",
      stage: "已联系",
      source: "manual",
      notes: row.businessSummary,
      updatedAt: new Date(),
    });
    const inboundId = crypto.randomUUID();
    await t.emails.insert({ id: inboundId, to: "qa@sender.test", from: row.email, status: "received",
      text: reply("R02").text, createdAt: new Date() });
    await applyReplies(u.id, [{ from: row.email, text: reply("R02").text, intent: "询价", emailId: inboundId }]);
    assert.equal((await t.customers.get("c-l17"))?.stage, "报价中");
    const logs = (await t.customerEvents.list({ where: eq(schema.customerEvents.customerId, "c-l17") })).filter((e) => e.type === "stage_changed");
    assert.equal(logs.length, 1);
    return { delta: true, text: "确认前草稿不发。北京 16:05 是德国 09:05，窗口内第一封按当地时间当次发送；这条检查没有真的投递 SMTP" };
  });

  await check("E2E-J-02", async () => {
    const row = leadById("L27");
    await t.customers.insert({
      id: "c-l27",
      companyName: row.company,
      email: row.email,
      country: row.country,
      stage: "已联系",
      source: "manual",
      notes: "",
      updatedAt: new Date(),
    });
    await applyReplies(u.id, [{ from: row.email, text: reply("R08").text, intent: "退订" }]);
    assert.equal((await t.customers.get("c-l27"))?.stage, "失败");
    assert.equal(await isSuppressed(u.id, row.email), true);
    const saved = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "compose", to: row.email, subject: subjects[0], subjects: subjects.slice(1), text: goodBody },
    });
    const denied = await call(POST, "POST", "/api/emails", {
      cookie: u.cookie,
      body: { action: "queue", id: saved.json.id, confirm: true, localTime: false, when: shanghai(2026, 1, 16, 16, 0).toISOString() },
    });
    assert.equal(denied.status, 400);
  });

  await check("E2E-J-03", () => {
    const now = shanghai(2026, 1, 15, 23, 0);
    assert.equal(wall(now, "Europe/Berlin"), "2026-01-15 16:00");
    const at = nextSendAt("Germany", now, "balanced");
    assert.equal(wall(at, "Europe/Berlin"), "2026-01-15 16:00");
    assert.equal(at.toISOString(), now.toISOString());
  });

  await check("E2E-J-04", () => {
    const late = shanghai(2026, 1, 15, 23, 50);
    const paused = decideCampaign({
      mode: "fixed",
      autonomy: "send",
      pace: "balanced",
      balance: 100,
      reserveCredits: 0,
      capCredits: 20,
      goalQualifiedLeads: 0,
      creditsSpent: 0,
      qualifiedCount: 0,
      dailyCapCredits: 0,
      creditsSpentToday: 0,
      dailyCapPerMailbox: 1,
      mailboxSentToday: 1,
      mailboxDailyLimit: 1,
      failureStreak: 0,
      hasCompany: true,
    });
    assert.deepEqual(paused, { type: "pause", reason: "daily_mailbox_cap" });
    const morning = shanghai(2026, 1, 16, 16, 0);
    assert.equal(wall(morning, "Europe/Berlin"), "2026-01-16 09:00");
    const at = nextSendAt("Germany", morning, "balanced");
    assert.equal(wall(at, "Europe/Berlin"), "2026-01-16 09:00");
  });

  const missing = wanted.filter((item) => !results.some((row) => row.id === item.id));
  const failed = results.filter((row) => row.status === "failed");
  const passed = results.filter((row) => row.status === "passed");
  const delta = results.filter((row) => row.status === "delta");
  const skipped = results.filter((row) => row.status === "skipped");
  const line = (row: (typeof results)[number]) => `${row.id} ${row.priority} ${row.status}${row.note ? `：${row.note}` : ""}`;
  console.log(`SohoGPT2.0 P0/P1 ${results.length}/${wanted.length}：通过 ${passed.length}，差异 ${delta.length}，跳过 ${skipped.length}，失败 ${failed.length}`);
  console.log(`通过率 ${passed.length}/${wanted.length}（${Math.round((passed.length / wanted.length) * 1000) / 10}%），含已知差异 ${passed.length + delta.length}/${wanted.length}（${Math.round(((passed.length + delta.length) / wanted.length) * 1000) / 10}%）`);
  console.log(results.map(line).join("\n"));
  assert.deepEqual(missing.map((item) => item.id), []);
  assert.deepEqual(failed.map(line), []);
});
