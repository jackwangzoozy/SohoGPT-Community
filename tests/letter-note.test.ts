import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { POST } from "../app/api/emails/route";
import { findUnsendable, formatOutreachBody, outboundBody, PERSONALIZATION_MARK, splitPersonalization } from "../lib/write-email";
import { tenant } from "../lib/tenancy";
import { call, createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

const letter = "Dear AlSultan team,\n\nYour Jeddah stores sell bedding and towels.\n\nWould a sample help?";
const note = "使用了客户在吉达开展零售业务；未提供我方成立年份。";

test("个性化说明和正文分开：标准分隔、用户删了分隔线，都认得出，不会发出", () => {
  assert.deepEqual(splitPersonalization(`${letter}${PERSONALIZATION_MARK}${note}`), { body: letter, note });
  assert.deepEqual(splitPersonalization(`${letter}\n\n个性化说明：${note}`), { body: letter, note });
  assert.deepEqual(splitPersonalization(`${letter}\n  ----  \n个性化说明:${note}`), { body: letter, note });
  assert.equal(outboundBody(letter), letter);
  assert.equal(findUnsendable("Bedding", `${letter}${PERSONALIZATION_MARK}${note}`), null);
});

test("正文里只要有汉字就不能发（最后一道拦截）", () => {
  assert.equal(findUnsendable("Bedding", `${letter}\n\n我方成立于 2008 年。`), "正文里有中文");
  assert.equal(findUnsendable("床品样品", letter), "正文里有中文");
});

test("公司名是阿拉伯文：英文信的问候写 Dear team,，不放阿拉伯文原名", () => {
  const out = formatOutreachBody("Dear مفارش السلطان team,\n\nYour Jeddah stores sell bedding.\n\nWould a sample help?", "مفارش السلطان");
  assert.match(out, /^Dear team,\n\n/);
  assert.doesNotMatch(out, /\p{Script=Arabic}/u);
  const mixed = formatOutreachBody("Your Riyadh stores sell bedding. Would a sample help?", "Royal bed KSA مفروشة");
  assert.match(mixed, /^Dear Royal bed KSA team,/, "前面有英文名就用英文名");
  assert.match(formatOutreachBody("Your stores sell bedding. Would a sample help?", "INREST HOME"), /^Dear INREST HOME team,/);
});

test("待确认里编辑正文：编辑框只有正文，保存后个性化说明还在，发出去的仍然没有", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await t.emails.insert({ id: "d1", to: "care@alsultan.test", from: "", subject: "Bedding", text: `${letter}${PERSONALIZATION_MARK}${note}`, status: "draft", createdAt: new Date() });
  const edited = letter.replace("Would a sample help?", "Could I send a sample set?");
  const r = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "revise", id: "d1", subject: "Bedding", text: edited } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const saved = (await t.emails.get("d1"))!.text;
  assert.equal(splitPersonalization(saved).body, edited);
  assert.equal(splitPersonalization(saved).note, note);
  assert.equal(outboundBody(saved), edited);
});
