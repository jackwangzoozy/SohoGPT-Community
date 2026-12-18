import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import { POST as mailAction } from "../app/api/emails/route";
import { tenant } from "../lib/tenancy";

before(setupDb);
after(teardownDb);

const post = (cookie: string, body: Record<string, unknown>) => call(mailAction, "POST", "/api/emails", { cookie, body });

const first = { text: "Hi Nora,\n\nWe make hotel linen.", createdAt: new Date("2026-11-10T09:00:00Z") };
const mail = (extra: Record<string, unknown> = {}) => ({
  id: "m1", to: "buyer@hotel.test", subject: "Linen", status: "sent", companyId: "", smtpId: "",
  follow1: "Hi Nora,\n\nDid you get the price list?", follow2: "Hi Nora,\n\nLast note before I close the file.",
  ...first, ...extra,
});

test("跟进标记已发：只影响这一封，撤销能改回，另一封不受牵连", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  await t.emails.insert(mail());

  const r1 = await post(user.cookie, { action: "follow-sent", id: "m1", follow: 1 });
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.ok(typeof r1.json.sentAt === "string" && r1.json.sentAt.length > 0);
  assert.equal(r1.json.follow2SentAt, null);

  let row = await t.emails.get("m1");
  assert.ok(row?.follow1SentAt instanceof Date, "第 1 封没有记下已发时间");
  assert.equal(row?.follow2SentAt, null, "标第 1 封不该把第 2 封也标上");

  const r2 = await post(user.cookie, { action: "follow-sent", id: "m1", follow: 2 });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.follow1SentAt, row?.follow1SentAt?.toISOString());

  // 点错了要能改回来
  const undo = await post(user.cookie, { action: "follow-sent", id: "m1", follow: 1, sent: false });
  assert.equal(undo.status, 200);
  assert.equal(undo.json.sentAt, null);
  row = await t.emails.get("m1");
  assert.equal(row?.follow1SentAt, null);
  assert.ok(row?.follow2SentAt instanceof Date, "撤销第 1 封不该把第 2 封清掉");

  // 重复标记同一封：幂等，不报错
  assert.equal((await post(user.cookie, { action: "follow-sent", id: "m1", follow: 2 })).status, 200);
});

test("没有这封跟进时不能标记：这封信只写了一封跟进", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  await t.emails.insert(mail({ id: "m2", follow2: "" }));

  const bad = await post(user.cookie, { action: "follow-sent", id: "m2", follow: 2 });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json.error), /没有第 2 封跟进/);
  assert.equal((await t.emails.get("m2"))?.follow2SentAt, null);

  // 第 1 封有正文，可以标
  assert.equal((await post(user.cookie, { action: "follow-sent", id: "m2", follow: 1 })).status, 200);
});

test("参数与归属校验：缺 id / 缺 follow / 邮件不存在 / 别人的邮件", async () => {
  const a = await createUser();
  const b = await createUser();
  await tenant(a.id).emails.insert(mail({ id: "m3" }));

  assert.equal((await post(a.cookie, { action: "follow-sent", follow: 1 })).status, 400);
  assert.equal((await post(a.cookie, { action: "follow-sent", id: "m3" })).status, 400);
  assert.equal((await post(a.cookie, { action: "follow-sent", id: "nope", follow: 1 })).status, 404);
  // 跟进序号只能是 1 / 2
  assert.equal((await post(a.cookie, { action: "follow-sent", id: "m3", follow: 3 })).status, 400);

  // 跨租户：B 标不到 A 的信
  assert.equal((await post(b.cookie, { action: "follow-sent", id: "m3", follow: 1 })).status, 404);
  assert.equal((await tenant(a.id).emails.get("m3"))?.follow1SentAt, null);
});
