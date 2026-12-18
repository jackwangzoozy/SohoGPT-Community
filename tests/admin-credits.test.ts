import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { call, createUser, schema, setupDb, teardownDb, userRow } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { chatCreditsFor } from "../lib/billing";
import { CREDIT_PER_LEAD } from "../lib/autopilot/budget";
import * as register from "../app/api/auth/register/route";
import * as me from "../app/api/auth/me/route";
import * as adminUsers from "../app/api/admin/users/route";
import * as adminCredits from "../app/api/admin/users/[id]/credits/route";
import * as adminUser from "../app/api/admin/users/[id]/route";
import * as settings from "../app/api/settings/route";
import * as adminCodes from "../app/api/admin/redeem-codes/route";
import * as adminPackages from "../app/api/admin/packages/route";
import * as redeem from "../app/api/billing/redeem/route";
import * as packages from "../app/api/billing/packages/route";

before(setupDb);
after(teardownDb);

test("对话按累计 tokens 每 1 万扣 1 积分（与 sohobot 实测账本一致）", () => {
  assert.equal(chatCreditsFor(0, 9_919), 0);
  assert.equal(chatCreditsFor(0, 10_000), 1);
  // sohobot 样本：此前累计 118595，本次 103576 → 扣 11
  assert.equal(chatCreditsFor(118_595, 103_576), 11);
  // 零头累计：两次各 6000 tokens，第一次 0、第二次 1
  assert.equal(chatCreditsFor(0, 6_000) + chatCreditsFor(6_000, 6_000), 1);
});

test("托管写信默认每封 10 积分", () => {
  assert.equal(CREDIT_PER_LEAD, 10);
});

test("注册送 1000 积分并记一条赠送流水", async () => {
  // 进程内没有 Next 请求上下文，写 Cookie 那步会失败；这里只看注册入库与流水
  await call(register.POST, "POST", "/api/auth/register", { body: { email: "new-user@client099.test", password: "secret123" } });
  const [u] = await asSystem((tx) => tx.select().from(schema.users).where(eq(schema.users.email, "new-user@client099.test")));
  assert.equal(u!.credits, 1000);
  const rows = await asSystem((tx) => tx.select().from(schema.transactions).where(eq(schema.transactions.userId, u!.id)));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "gift");
  assert.equal(rows[0]!.delta, 1000);
});

test("非管理员进不了管理接口，管理员可以", async () => {
  const boss = await createUser(0);
  const someone = await createUser(1000);
  process.env.ADMIN_EMAILS = `other@xdemo.test, ${boss.email.toUpperCase()}`;
  assert.equal((await call(adminUsers.GET, "GET", "/api/admin/users", { cookie: someone.cookie })).status, 403);
  assert.equal((await call(adminUsers.GET, "GET", "/api/admin/users")).status, 401);
  const ok = await call(adminUsers.GET, "GET", "/api/admin/users", { cookie: boss.cookie });
  assert.equal(ok.status, 200);
  const list = ok.json.users as { id: string; admin: boolean }[];
  assert.ok(list.find((u) => u.id === boss.id)?.admin);
  assert.equal(list.find((u) => u.id === someone.id)?.admin, false);
  assert.equal((await call(me.GET, "GET", "/api/auth/me", { cookie: boss.cookie })).json.isAdmin, true);
  assert.equal((await call(me.GET, "GET", "/api/auth/me", { cookie: someone.cookie })).json.isAdmin, false);
  // 别人不能给自己加积分
  const hack = await call(adminCredits.POST, "POST", "/x", { cookie: someone.cookie, params: { id: someone.id }, body: { delta: 99999 } });
  assert.equal(hack.status, 403);
  assert.equal((await userRow(someone.id))!.credits, 1000);
});

test("管理员加积分、扣积分（最多扣到 0），都记流水", async () => {
  const boss = await createUser(0);
  process.env.ADMIN_EMAILS = boss.email;
  const u = await createUser(100);
  const add = await call(adminCredits.POST, "POST", "/x", { cookie: boss.cookie, params: { id: u.id }, body: { delta: 500, note: "内测赠送" } });
  assert.equal(add.status, 200);
  assert.equal(add.json.balance, 600);
  const cut = await call(adminCredits.POST, "POST", "/x", { cookie: boss.cookie, params: { id: u.id }, body: { delta: -99999 } });
  assert.equal(cut.json.applied, -600);
  assert.equal((await userRow(u.id))!.credits, 0);
  const txs = await call(adminCredits.GET, "GET", "/x", { cookie: boss.cookie, params: { id: u.id } });
  const rows = txs.json.transactions as { kind: string; delta: number; note: string }[];
  assert.deepEqual(rows.map((r) => r.delta).sort((a, b) => a - b), [-600, 500]);
  assert.ok(rows.some((r) => r.note === "内测赠送"));
  assert.equal((await call(adminCredits.POST, "POST", "/x", { cookie: boss.cookie, params: { id: u.id }, body: { delta: 0 } })).status, 400);
});

test("管理员生成充值码，用户能兑换一次", async () => {
  const boss = await createUser(0);
  process.env.ADMIN_EMAILS = boss.email;
  const u = await createUser(0);
  const made = await call(adminCodes.POST, "POST", "/x", { cookie: boss.cookie, body: { credits: 300, count: 2 } });
  const codes = made.json.codes as string[];
  assert.equal(codes.length, 2);
  const r1 = await call(redeem.POST, "POST", "/x", { cookie: u.cookie, body: { code: codes[0] } });
  assert.equal(r1.status, 200);
  assert.equal((await userRow(u.id))!.credits, 300);
  assert.notEqual((await call(redeem.POST, "POST", "/x", { cookie: u.cookie, body: { code: codes[0] } })).status, 200);
  const list = await call(adminCodes.GET, "GET", "/x", { cookie: boss.cookie });
  assert.ok((list.json.codes as { code: string; usedBy: string }[]).some((c) => c.code === codes[0] && c.usedBy === u.id));
});

test("下架套餐后用户看不到", async () => {
  const boss = await createUser(0);
  process.env.ADMIN_EMAILS = boss.email;
  const u = await createUser(0);
  const all = (await call(adminPackages.GET, "GET", "/x", { cookie: boss.cookie })).json.packages as { id: string; name: string; credits: number; priceCents: number; active: boolean }[];
  assert.equal(all.length, 4);
  const first = all[0]!;
  const r = await call(adminPackages.PATCH, "PATCH", "/x", { cookie: boss.cookie, body: { ...first, active: false } });
  assert.equal(r.status, 200);
  const visible = (await call(packages.GET, "GET", "/x", { cookie: u.cookie })).json.packages as { id: string }[];
  assert.ok(!visible.some((p) => p.id === first.id));
  assert.equal(visible.length, 3);
  // 恢复，避免共用真实 Postgres 测试库时影响其它测试文件
  await call(adminPackages.PATCH, "PATCH", "/x", { cookie: boss.cookie, body: { ...first, active: true } });
});

test("管理员能看到用户的公司、发信邮箱和最近邮件，但看不到授权码", async () => {
  const boss = await createUser(0);
  process.env.ADMIN_EMAILS = boss.email;
  const u = await createUser(100);
  await call(settings.POST, "POST", "/x", { cookie: u.cookie, body: { action: "company.save", name: "HEMU", product: "hotel bed linen", description: "factory", advantage: "since 1998", website: "https://w.test", signature: "W" } });
  await call(settings.POST, "POST", "/x", { cookie: u.cookie, body: { action: "smtp.save", email: "sales@163.com", host: "smtp.163.com", port: 465, user: "sales@163.com", secret: "SECRET-AUTH-9", dailyLimit: 20 } });
  const t = (await import("../lib/tenancy")).tenant(u.id);
  await t.emails.insert({ id: crypto.randomUUID(), to: "buyer@x.test", subject: "Hotel linen", text: "Hello", status: "sent", createdAt: new Date(), sendingAt: new Date() });
  const list = await call(adminUsers.GET, "GET", "/x", { cookie: boss.cookie });
  const row = (list.json.users as { id: string; brands: string[]; mailboxes: string[] }[]).find((x) => x.id === u.id)!;
  assert.deepEqual(row.brands, ["HEMU"]);
  assert.deepEqual(row.mailboxes, ["sales@163.com"]);
  const d = await call(adminUser.GET, "GET", "/x", { cookie: boss.cookie, params: { id: u.id } });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  const text = JSON.stringify(d.json);
  assert.ok(!text.includes("SECRET-AUTH-9") && !text.includes("secretEnc") && !text.includes("secretEnv"), "不能返回授权码");
  assert.equal((d.json.companies as { name: string }[])[0]!.name, "HEMU");
  assert.equal((d.json.mailboxes as { configured: boolean }[])[0]!.configured, true);
  assert.equal((d.json.stats as { sent: number }).sent, 1);
  assert.equal((d.json.recent as { subject: string }[])[0]!.subject, "Hotel linen");
  const denied = await call(adminUser.GET, "GET", "/x", { cookie: u.cookie, params: { id: boss.id } });
  assert.equal(denied.status, 403);
});
