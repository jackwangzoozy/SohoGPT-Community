import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { call, createUser, schema, setupDb, teardownDb } from "./helpers";
import { asSystem, tenant } from "../lib/tenancy";
import { openSecret, sealSecret } from "../lib/secret-box";
import { secretOf } from "../lib/mail";
import { mailPreset } from "../lib/mail-presets";
import { setCodeSenderForTest } from "../lib/verify-code";
import * as settings from "../app/api/settings/route";
import * as sendCode from "../app/api/auth/send-code/route";
import * as register from "../app/api/auth/register/route";
import * as resetPassword from "../app/api/auth/reset-password/route";
import * as login from "../app/api/auth/login/route";
import { verifyPassword } from "../lib/auth";

before(setupDb);
after(async () => {
  setCodeSenderForTest(null);
  await teardownDb();
});

test("授权码加密存取，篡改或空值都解不开", () => {
  const sealed = sealSecret("BMfcAUTHcode");
  assert.ok(sealed.startsWith("v1:"));
  assert.ok(!sealed.includes("BMfcAUTHcode"));
  assert.equal(openSecret(sealed), "BMfcAUTHcode");
  assert.equal(openSecret(sealed.slice(0, -4) + "AAAA"), "");
  assert.equal(openSecret(""), "");
  assert.equal(secretOf({ secretEnc: sealed, secretEnv: "" }), "BMfcAUTHcode");
  process.env.OLD_STYLE_AUTH = "from-env";
  assert.equal(secretOf({ secretEnc: "", secretEnv: "OLD_STYLE_AUTH" }), "from-env");
});

test("常见邮箱自动识别服务器", () => {
  assert.equal(mailPreset("sales@163.com")?.smtpHost, "smtp.163.com");
  assert.equal(mailPreset("a@QQ.com")?.imapHost, "imap.qq.com");
  assert.equal(mailPreset("me@company.com"), null);
});

test("页面填授权码：加密入库，接口不回传，留空不覆盖，可同时建收信邮箱", async () => {
  const u = await createUser();
  const save = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "smtp.save", email: "sampleuser@163.com", host: "smtp.163.com", port: 465, user: "sales@163.com", secret: "AUTH-123456", dailyLimit: 20, alsoImap: true },
  });
  assert.equal(save.status, 200, JSON.stringify(save.json));
  const id = String(save.json.id);
  const t = tenant(u.id);
  const row = await t.smtpAccounts.get(id);
  assert.ok(row!.secretEnc.startsWith("v1:"));
  assert.equal(secretOf(row!), "AUTH-123456");

  const got = await call(settings.GET, "GET", "/api/settings", { cookie: u.cookie });
  const text = JSON.stringify(got.json);
  assert.ok(!text.includes("AUTH-123456"));
  assert.ok(!text.includes("secretEnc"));
  const box = (got.json.smtpAccounts as { id: string; configured: boolean }[]).find((x) => x.id === id)!;
  assert.equal(box.configured, true);
  const imap = got.json.imapAccounts as { email: string; host: string; configured: boolean }[];
  assert.equal(imap.length, 1);
  assert.equal(imap[0]!.host, "imap.163.com");
  assert.equal(imap[0]!.configured, true);

  // 编辑时授权码留空：原来的还在
  await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "smtp.save", id, email: "sales@163.com", host: "smtp.163.com", port: 465, user: "sales@163.com", secret: "", dailyLimit: 30 },
  });
  const after = await t.smtpAccounts.get(id);
  assert.equal(after!.dailyLimit, 30);
  assert.equal(secretOf(after!), "AUTH-123456");

  // 新建不填授权码：拒绝
  const bad = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "smtp.save", email: "x@163.com", host: "smtp.163.com", port: 465, user: "x@163.com", dailyLimit: 20 },
  });
  assert.equal(bad.status, 400);
});

test("注册验证码：60 秒冷却、错码计次、正确码只能用一次", async () => {
  process.env.REGISTER_VERIFY = "email";
  const sent: { to: string; code: string }[] = [];
  setCodeSenderForTest(async (to, code) => {
    sent.push({ to, code });
  });
  const email = "partner@client099.test";
  assert.equal((await call(sendCode.GET, "GET", "/x")).json.required, true);
  const first = await call(sendCode.POST, "POST", "/x", { body: { email: "Partner@client099.test" }, headers: { "x-forwarded-for": "9.9.9.9" } });
  assert.equal(first.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, email);
  assert.match(sent[0]!.code, /^\d{6}$/);
  const again = await call(sendCode.POST, "POST", "/x", { body: { email } });
  assert.equal(again.status, 429);

  // 没填 / 填错验证码不能注册
  const noCode = await call(register.POST, "POST", "/x", { body: { email, password: "secret123" } });
  assert.equal(noCode.status, 400);
  const wrong = sent[0]!.code === "000000" ? "111111" : "000000";
  const bad = await call(register.POST, "POST", "/x", { body: { email, password: "secret123", code: wrong } });
  assert.equal(bad.status, 400);
  const none = await asSystem((tx) => tx.select().from(schema.users).where(eq(schema.users.email, email)));
  assert.equal(none.length, 0);

  // 正确验证码：入库（进程内没有 Next 请求上下文，写 Cookie 那步会报错，这里只看库）
  await call(register.POST, "POST", "/x", { body: { email, password: "secret123", code: sent[0]!.code } });
  const users = await asSystem((tx) => tx.select().from(schema.users).where(eq(schema.users.email, email)));
  assert.equal(users.length, 1);
  const left = await asSystem((tx) => tx.select().from(schema.emailCodes).where(eq(schema.emailCodes.email, email)));
  assert.equal(left.length, 0, "用过的验证码作废");
  process.env.REGISTER_VERIFY = "off";
});

test("验证码错 5 次作废", async () => {
  process.env.REGISTER_VERIFY = "email";
  let code = "";
  setCodeSenderForTest(async (_to, c) => {
    code = c;
  });
  const email = "brute@client099.test";
  await call(sendCode.POST, "POST", "/x", { body: { email } });
  const wrong = code === "123456" ? "654321" : "123456";
  for (let i = 0; i < 5; i++) await call(register.POST, "POST", "/x", { body: { email, password: "secret123", code: wrong } });
  const r = await call(register.POST, "POST", "/x", { body: { email, password: "secret123", code } });
  assert.equal(r.status, 400);
  assert.match(String(r.json.error), /次数太多/);
  process.env.REGISTER_VERIFY = "off";
});

test("忘记密码：只给已注册邮箱发码，注册码不能拿来重置，重置后新密码生效", async () => {
  const sent: { to: string; code: string; purpose?: string }[] = [];
  setCodeSenderForTest(async (to, code, purpose) => {
    sent.push({ to, code, purpose });
  });
  const u = await createUser();
  // 未注册的邮箱：同样返回成功，但不发码
  const ghost = await call(sendCode.POST, "POST", "/x", { body: { email: "nobody@client099.test", purpose: "reset" } });
  assert.equal(ghost.status, 200);
  assert.equal(sent.length, 0);
  // 注册码不能用来重置
  await call(sendCode.POST, "POST", "/x", { body: { email: u.email } });
  const regCode = sent.at(-1)!.code;
  const wrongPurpose = await call(resetPassword.POST, "POST", "/x", { body: { email: u.email, code: regCode, password: "newpass1" } });
  assert.equal(wrongPurpose.status, 400);
  await new Promise((r) => setTimeout(r, 0));
  await asSystem((tx) => tx.delete(schema.emailCodes).where(eq(schema.emailCodes.email, u.email)));
  const r = await call(sendCode.POST, "POST", "/x", { body: { email: u.email, purpose: "reset" } });
  assert.equal(r.status, 200);
  const last = sent.at(-1)!;
  assert.equal(last.purpose, "reset");
  const ok = await call(resetPassword.POST, "POST", "/x", { body: { email: u.email, code: last.code, password: "newpass1" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const [row] = await asSystem((tx) => tx.select().from(schema.users).where(eq(schema.users.email, u.email)));
  assert.ok(await verifyPassword("newpass1", row!.passwordHash));
  // 同一个码不能再用
  const again = await call(resetPassword.POST, "POST", "/x", { body: { email: u.email, code: last.code, password: "another1" } });
  assert.equal(again.status, 400);
  void login;
});
