/**
 * 邮箱账号卡片的接口面：收件绑定公司、测试邮件、验证收件连接。
 *
 * 这三个动作都是「按钮点下去真的做了事」，所以测试只覆盖**能确定的分支**：
 * 公司校验、缺授权码、发信护栏。真的连服务器发信/收信不在这里测（网络不确定），
 * 那部分由人工在页面上点一次确认。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import * as settings from "../app/api/settings/route";

before(setupDb);
after(teardownDb);

type Imap = { id: string; email: string; companyIds: string[] };

async function makeCompany(cookie: string, name: string) {
  const r = await call(settings.POST, "POST", "/api/settings", { cookie, body: { action: "company.save", name } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return String(r.json.id);
}

test("收件邮箱也能绑定公司，GET 原样带回；绑了不存在的公司要报错", async () => {
  const u = await createUser();
  const co = await makeCompany(u.cookie, "收件测试公司");

  const saved = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "imap.save", email: "sampleuser@163.com", host: "imap.163.com", port: 993, user: "sampleuser@163.com", secret: "AUTH-1", companyIds: [co] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const id = String(saved.json.id);

  const got = await call(settings.GET, "GET", "/api/settings", { cookie: u.cookie });
  const box = (got.json.imapAccounts as Imap[]).find((x) => x.id === id)!;
  assert.deepEqual(box.companyIds, [co]);

  const bad = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "imap.save", id, email: "sampleuser@163.com", host: "imap.163.com", port: 993, user: "sampleuser@163.com", companyIds: ["not-a-company"] },
  });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json.error), /公司/);
});

test("发件邮箱勾选「同时收信」时，收件记录也带上同一批公司", async () => {
  const u = await createUser();
  const co = await makeCompany(u.cookie, "同步公司");

  const saved = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "smtp.save", email: "out@163.com", host: "smtp.163.com", port: 465, user: "out@163.com", secret: "AUTH-2", dailyLimit: 20, alsoImap: true, companyIds: [co] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));

  const got = await call(settings.GET, "GET", "/api/settings", { cookie: u.cookie });
  const imap = (got.json.imapAccounts as Imap[]).find((x) => x.email === "out@163.com")!;
  assert.ok(imap, "勾了同时收信却没有生成收件记录");
  assert.deepEqual(imap.companyIds, [co]);
});

test("验证收件连接：没有授权码时给一句人话，不去连服务器", async () => {
  const u = await createUser();
  // 老数据：授权码放在环境变量里，库里没有密文
  const saved = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "imap.save", email: "old@163.com", host: "imap.163.com", port: 993, user: "old@163.com", secretEnv: "OLD_MAIL_PASS" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const id = String(saved.json.id);

  const r = await call(settings.POST, "POST", "/api/settings", { cookie: u.cookie, body: { action: "imap.verify", id } });
  assert.equal(r.status, 400);
  assert.match(String(r.json.error), /授权码/);
});

test("发送测试邮件：服务器关了真实发信就直说，别让人对着「发送中」等", async () => {
  const u = await createUser();
  const saved = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "smtp.save", email: "test@163.com", host: "smtp.163.com", port: 465, user: "test@163.com", secret: "AUTH-3", dailyLimit: 20 },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const id = String(saved.json.id);

  const before = process.env.MAIL_SEND_MODE;
  process.env.MAIL_SEND_MODE = "off";
  try {
    const r = await call(settings.POST, "POST", "/api/settings", { cookie: u.cookie, body: { action: "smtp.test", id, to: "me@example.com" } });
    assert.equal(r.status, 400);
    assert.match(String(r.json.error), /关闭了真实发信/);
  } finally {
    if (before === undefined) delete process.env.MAIL_SEND_MODE;
    else process.env.MAIL_SEND_MODE = before;
  }
});

test("发送测试邮件：邮箱不存在给 404，收件人格式不对直接拦下（不会真的去连 SMTP）", async () => {
  const u = await createUser();
  const missing = await call(settings.POST, "POST", "/api/settings", { cookie: u.cookie, body: { action: "smtp.test", id: "nope", to: "me@example.com" } });
  assert.equal(missing.status, 404);

  const badTo = await call(settings.POST, "POST", "/api/settings", { cookie: u.cookie, body: { action: "smtp.test", id: "nope", to: "不是邮箱" } });
  assert.equal(badTo.status, 400);
});
