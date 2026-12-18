import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { setupDb, teardownDb, call, createTestBrand } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
before(setupDb);
after(teardownDb);
import { reviewOutreachEmail } from "../lib/email-quality";
import { draftPersonalized, composeLeadDraft } from "../lib/autopilot/pipeline";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import { POST as customerAction } from "../app/api/customers/route";
import { reviewStoredOutreach } from "../lib/send-gate";
const signature = "Jordan Chen\nDEMOFEED Sales Team\nPet Feeding & Enrichment | B2B Wholesale & OEM\n\nEmail: jordan@example.test\nWeChat: demofeed\nStart small, Scale with Confidence!";
const input = {
  subjects: ["Feeding accessories for stores", "A slow feeder range", "Bowls for your retail shelves"],
  seller: { name: "DEMOFEED", products: ["Automatic pet feeders (camera models)\nSlow feeder bowls & plates\nLick mats"] },
  lead: { company: "Store One", country: "US", business: "pet retail stores slow feeder bowls" },
};
const body = "Your US pet retail stores carry slow feeder bowls for daily feeding.\n\nDEMOFEED is a B2B wholesale platform offering slow feeders for store ranges.\n\nWould a bowl list help with your range review?";

test("多段签名不撑大字数，不当重复正文；单复数产品识别说我们的句子", () => {
  const text = `${body}\n\nNot a fit? Reply stop and I won't write again.\n\n${signature}`;
  const result = reviewOutreachEmail({ ...input, body: text, signatureText: signature,
    peers: [{ id: "two", company: "Store Two", subjects: ["Different items", "Other range", "A new assortment"],
      body: `Your specialist online shop offers toys for active dogs.\n\nDEMOFEED is a B2B wholesale platform offering slow feeders for store ranges.\n\nMay I send a short list?\n\n${signature}`, signatureText: signature }],
  });
  assert.equal(result.word_counts.body, 43);
  assert.equal(result.items[3]!.deductions.some(d => d.reason.includes("缺少说我们")), false);
  assert.equal(result.items[8]!.deductions.some(d => d.reason.includes("没有签名")), false);
  assert.equal(result.hard_reasons.includes("与同批信件正文重复"), false);
});

test("连续八词只是提示，整段照搬才拦截，重复摘要保留原始连续片段", () => {
  const repeated = "Our new season collection offers several different practical choices today";
  const review = reviewOutreachEmail({ ...input, body: `${body}\n\n${repeated}\n\n${signature}`,
    signatureText: signature, peers: [{ id: "peer", company: "Another Store", subjects: [],
      body: `A separate customer opening records a different business. ${repeated}\n\n${signature}`, signatureText: signature }],
  });
  assert.equal(review.hard_reasons.includes("与同批信件正文重复"), false);
  assert.ok(review.batch_review.similarity_flags.some(f => f.includes("our new season collection offers several different practical")));
  const clone = reviewOutreachEmail({ ...input, body, peers: [{ id: "clone", subjects: [], body }] });
  assert.ok(clone.hard_reasons.includes("与同批信件正文重复"));
});

test("生成后完整质检拦住复制正文，定向修正后才允许待确认", async () => {
  const f = await generationFixture();
  const first = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", async m => JSON.stringify(mockEmailFromMessages(m)));
  assert.ok(first?.id);
  const mail = (await f.t.emails.get(first.id))!;
  const created = await call(customerAction, "POST", "/api/customers", { cookie: f.user.cookie, body: {
    action: "create", companyName: "Online Hotel Shop", email: "buyer@online-hotel.test", country: "US", companyId: f.companyId,
    notes: "An online shop selling linen for hotel rooms and housekeeping buyers", } });
  const lead = (await f.t.customers.get((created.json.customer as { id: string }).id))!;
  const research = JSON.parse(mail.researchSnapshot);
  research.business = lead.notes;
  const company = (await f.t.companies.get(f.companyId))!;
  let calls = 0;
  const result = await composeLeadDraft(f.user.id, lead, company, company.product, research, f.campaignId, async m => {
    calls++;
    if (calls === 1) {
      // 复制上一封 + 编造认证：新标准下 30 词正文不足以稳定触发“同批重复”阈值，
      // 但“未核实认证”必须仍能拦住并触发定向重写（重复检测由下一条专用用例覆盖）。
      const copied = mockEmailFromMessages(m.map(x => x.role === "user" && x.content.startsWith("{") ? { ...x, content: JSON.stringify({ ...JSON.parse(x.content), lead: { companyName: "Palace Hotel Supply" }, research: JSON.parse(mail.researchSnapshot) }) } : x));
      return JSON.stringify({ ...copied, body: `Happy to book a 15-minute call. ${copied?.body ?? ""}` });
    }
    assert.match(JSON.stringify(m), /本稿完整质检未通过/);
    return JSON.stringify({ subjects: ["Hotel shop linen range", "Linen for online buyers", "Short runs for hotel stores"],
      body: "Your online shop lists linen for hotel rooms and housekeeping buyers. Hemu supplies hotel linen in short runs. Would a compact range list help your online category review?", personalization: "使用网店经营事实，相关酒店布草产品。" });
  });
  assert.equal(calls, 2);
  assert.equal(result.written.degraded, false, JSON.stringify(result.review));
  assert.equal(result.review?.confirmable, true);
});

test("首封不邀约会议；中文正文也能识别复制，签名不参与", () => {
  const meeting = reviewOutreachEmail({ ...input, body: body.replace("Would a bowl list help with your range review?", "A 10-minute call this week could cover your range — does that work?") });
  assert.ok(meeting.hard_reasons.some(s => s.includes("邀约会议")));
  const zh = "贵公司的在线商店销售宠物慢食碗以及日常喂养用品。我们提供适合零售货架的慢食碗。可以给您发一份简短的产品清单吗？";
  const copied = reviewOutreachEmail({ subjects: ["慢食碗清单", "门店喂养用品", "宠物碗产品线"], body: zh, seller: { name: "我方公司", products: ["慢食碗"] },
    lead: { company: "对方门店", country: "中国", business: "宠物用品零售" }, language: "zh", peers: [{ id: "other", subjects: [], body: zh }] });
  assert.ok(copied.hard_reasons.includes("与同批信件正文重复"));
});

test("人工回复采用回复标准，不要求三标题、我方介绍或首封去重", () => {
  const review = reviewOutreachEmail({ ...input, kind: "reply", subjects: ["Re: your question"], body: "Thanks for your note. Which bowl size do you need?", signatureImageId: "saved-image" });
  assert.equal(review.confirmable, true, JSON.stringify(review));
});

test("同批查重按品牌任务隔离，忽略自己、取消、降级、回复及跟进；输入变化使报告指纹变化", async () => {
  const f = await generationFixture();
  process.env.LEAD_ENRICH = "off";
  const result = await draftPersonalized(f.user.id, f.leadId, f.campaignId, "autopilot", async m => JSON.stringify(mockEmailFromMessages(m)));
  assert.ok(result?.id);
  const mail = (await f.t.emails.get(result.id))!;
  const candidate = { ...mail, id: "new-candidate", createdAt: new Date(mail.createdAt.getTime() + 1000) };
  const initial = await reviewStoredOutreach(f.user.id, candidate);
  assert.ok(initial.batch_review.matched_letter_ids.includes(mail.id));
  assert.equal((await reviewStoredOutreach(f.user.id, mail)).batch_review.matched_letter_ids.length, 0);
  assert.equal((await reviewStoredOutreach(f.user.id, { ...candidate, campaignId: "another-campaign" })).batch_review.matched_letter_ids.length, 0);
  const companyId = await createTestBrand(f.user);
  assert.equal((await reviewStoredOutreach(f.user.id, { ...candidate, companyId })).batch_review.matched_letter_ids.length, 0);
  for (const patch of [{ status: "cancelled" }, { degraded: true }, { parentId: "incoming-mail" }, { followUpN: 1 }, { idempotencyKey: "reply:incoming-mail" }]) {
    await f.t.emails.update(mail.id, { status: "draft", degraded: false, parentId: "", followUpN: 0, idempotencyKey: "", ...patch });
    assert.equal((await reviewStoredOutreach(f.user.id, candidate)).batch_review.matched_letter_ids.length, 0, JSON.stringify(patch));
  }
  const changed = await reviewStoredOutreach(f.user.id, { ...candidate, text: candidate.text + "\nA different line." });
  assert.notEqual(changed.input_fingerprint, initial.input_fingerprint);
});
