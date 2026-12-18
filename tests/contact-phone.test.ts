import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { cleanPhone, whatsappFromLink } from "../lib/actors/ai-discovery";
import { enrichLead, needsEnrichment } from "../lib/autopilot/pipeline";
import { tenant } from "../lib/tenancy";
import { createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

test("复现（0061）：合格、已有邮箱和联系人、但没电话或 WhatsApp，也要去补一次（以前只有缺邮箱才补）", () => {
  const full = { qualified: true, email: "buyer@x.test", contactName: "Sara", phone: "+12025550111", whatsapp: "+966500000001" };
  assert.equal(needsEnrichment(full), false, "全都有了不再花钱");
  assert.equal(needsEnrichment({ ...full, phone: "" }), true);
  assert.equal(needsEnrichment({ ...full, whatsapp: "" }), true);
  assert.equal(needsEnrichment({ ...full, email: "" }), true, "缺邮箱照旧补");
  assert.equal(needsEnrichment({ ...full, qualified: false }), true, "不合格的补完可能翻盘，照旧");
});

test("号码清洗：国际格式、wa.me 链接；位数不对的不要", () => {
  assert.equal(cleanPhone("+1 202 555 0111"), "+12025550111");
  assert.equal(cleanPhone("00966 50 000 0001"), "+966500000001");
  assert.equal(cleanPhone("123"), "");
  assert.equal(whatsappFromLink("https://wa.me/966500000001"), "+966500000001");
  assert.equal(whatsappFromLink("https://api.whatsapp.com/send?phone=966500000002&text=hi"), "+966500000002");
});

test("补到的电话、WhatsApp 写回客户；已有的不覆盖", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.customers.insert({ id: "c1", companyName: "Rolaco", email: "info@client087.test", website: "https://client087.test", country: "SA", notes: "", stage: "新线索", updatedAt: new Date() });
  await t.customers.insert({ id: "c2", companyName: "Has Phone", email: "", phone: "+966 11 000 0000", website: "https://has.test", country: "SA", notes: "", stage: "新线索", updatedAt: new Date() });
  const info = { business: "x", people: [], emails: [], phones: ["+12025550111"], whatsapp: ["+966500000001"], sources: [] };
  await enrichLead(u.id, { id: "c1", website: "https://client087.test", email: "info@client087.test", contactName: "", phone: "", whatsapp: "" }, info);
  const c1 = (await t.customers.get("c1"))!;
  assert.equal(c1.phone, "+12025550111");
  assert.equal(c1.whatsapp, "+966500000001");
  await enrichLead(u.id, { id: "c2", website: "https://has.test", email: "", contactName: "", phone: "+966 11 000 0000", whatsapp: "" }, info);
  const c2 = (await t.customers.get("c2"))!;
  assert.equal(c2.phone, "+966 11 000 0000", "已有电话不覆盖");
  assert.equal(c2.whatsapp, "+966500000001");
});
