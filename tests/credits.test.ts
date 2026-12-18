/**
 * 任务 4.2：积分并发双花。
 * 断言：并发下余额永不为负；总扣减 ≤ 初始余额；成功次数 = 余额能支撑的次数；流水与余额一致。
 *
 * 进程内（PGlite，单连接串行执行事务）验证的是“条件 UPDATE + 同事务记流水”的逻辑；
 * 真正的多连接竞争请用真实 Postgres 跑：TEST_DATABASE_URL=postgres://… npm test（见 tests/README.md）。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, userRow, schema } from "./helpers";
import { api, E2E, newUser } from "./api";
import { spendCredits } from "../lib/billing";
import { asSystem } from "../lib/tenancy";

const N = 20;

before(async () => {
  if (!E2E) await setupDb();
});
after(async () => {
  if (!E2E) await teardownDb();
});

async function ledger(userId: string) {
  return asSystem((tx) => tx.select().from(schema.transactions).where(eq(schema.transactions.userId, userId)));
}

async function setCredits(userId: string, credits: number) {
  await asSystem((tx) => tx.update(schema.users).set({ credits }).where(eq(schema.users.id, userId)));
}

test(`spendCredits：余额 10，${N} 个并发各扣 1 → 恰好 10 次成功，余额 0`, { skip: E2E }, async () => {
  const u = await newUser(10);
  const results = await Promise.all(Array.from({ length: N }, (_, i) => spendCredits(u.id, 1, `并发 ${i}`)));
  const ok = results.filter(Boolean).length;
  const after = (await userRow(u.id))!.credits;
  assert.equal(ok, 10);
  assert.equal(after, 0);
  assert.ok(after >= 0, "余额不能为负");
  const rows = await ledger(u.id);
  assert.equal(rows.length, ok, "每次成功扣费对应一条流水");
  assert.equal(rows.reduce((n, r) => n - r.delta, 0), 10, "总扣减 = 初始余额");
});

test(`spendCredits：余额 10，${N} 个并发各扣 3 → 3 次成功，余额 1（不会扣成 -2）`, { skip: E2E }, async () => {
  const u = await newUser(10);
  const results = await Promise.all(Array.from({ length: N }, () => spendCredits(u.id, 3, "并发扣 3")));
  assert.equal(results.filter(Boolean).length, 3);
  assert.equal((await userRow(u.id))!.credits, 1);
  // balance_after 单调递减且与最终余额一致
  const after = (await ledger(u.id)).map((r) => r.balanceAfter).sort((a, b) => b - a);
  assert.deepEqual(after, [7, 4, 1]);
});

test("spendCredits 拒绝非法金额（0 / 负数 / 小数），防止“负扣费”加积分", { skip: E2E }, async () => {
  const u = await newUser(10);
  for (const bad of [0, -5, 1.5, Number.NaN]) assert.equal(await spendCredits(u.id, bad, "bad"), false);
  assert.equal((await userRow(u.id))!.credits, 10);
});

test(`/api/chat：余额 5，${N} 个并发对话 → 最多 5 个被受理，其余 402，余额不为负`, async () => {
  const u = await newUser();
  // 进程内把余额设为 5；E2E 模式下不能改库，用注册赠送的余额跑，只断言“不为负 / 不超扣”
  if (!E2E) await setCredits(u.id, 5);
  const initial = Number((await api("GET", "/api/credits", { cookie: u.cookie })).json.balance);
  const rs = await Promise.all(
    Array.from({ length: N }, (_, i) => api("POST", "/api/chat", { cookie: u.cookie, body: { message: `并发消息 ${i}` } })),
  );
  const accepted = rs.filter((r) => r.status === 200).length;
  const rejected = rs.filter((r) => r.status === 402).length;
  const final = Number((await api("GET", "/api/credits", { cookie: u.cookie })).json.balance);

  assert.equal(accepted + rejected, N);
  assert.ok(final >= 0, `余额为负：${final}`);
  assert.ok(initial - final <= initial, "总扣减不超过初始余额");
  if (!E2E) {
    assert.equal(accepted, 5, "预扣机制下，受理数 = 余额");
    // 对话按累计 1 万 tokens 扣 1 积分：模拟回复不足 1 积分时退回预扣，余额回到 0–5 之间
    assert.ok(final >= 0 && final <= 5, `余额 ${final}`);
  }
});

test(`/api/billing/redeem：同一张兑换码 ${N} 个并发兑换 → 只有 1 次成功`, { skip: E2E }, async () => {
  const u = await newUser(0);
  const code = `TEST${crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;
  await asSystem((tx) => tx.insert(schema.redeemCodes).values({ id: crypto.randomUUID(), code, credits: 50, createdAt: new Date() }));
  const rs = await Promise.all(Array.from({ length: N }, () => api("POST", "/api/billing/redeem", { cookie: u.cookie, body: { code } })));
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(rs.filter((r) => r.status === 409).length, N - 1);
  assert.equal((await userRow(u.id))!.credits, 50);
});

test(`模拟支付：同一订单 ${N} 次并发“支付” → 只加一次积分`, { skip: E2E }, async () => {
  const u = await newUser(0);
  const o = await api("POST", "/api/billing/orders", { cookie: u.cookie, body: { packageId: "pkg-starter", method: "wechat" } });
  const id = String(o.json.orderId);
  const rs = await Promise.all(Array.from({ length: N }, () => api("POST", `/api/billing/orders/${id}`, { cookie: u.cookie })));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(rs.filter((r) => r.json.added === 1000).length, 1);
  assert.equal((await userRow(u.id))!.credits, 1000);
});
