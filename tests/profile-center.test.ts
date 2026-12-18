import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { eq } from "drizzle-orm";
import { creditAction, profileMetrics, sidebarMoreLabel } from "../lib/profile-center";
import { asSystem, tenant } from "../lib/tenancy";
import { call, createUser, schema, setupDb, teardownDb, userRow, type TestUser } from "./helpers";

let user: TestUser;
before(async () => {
  await setupDb();
  user = await createUser(880);
});
after(teardownDb);

test("侧栏展开后，末尾入口从“更多”变成“收起”", () => {
  assert.deepEqual(sidebarMoreLabel(false), { label: "更多", expanded: false });
  assert.deepEqual(sidebarMoreLabel(true), { label: "收起", expanded: true });
});

test("个人中心四项数字共用同一套汇总口径", () => {
  assert.deepEqual(
    profileMetrics({ credits: 880, tokensUsed: 24_975 }, [{ delta: -20 }, { delta: 10 }, { delta: -5 }], 33),
    { remainingCredits: 880, consumedCredits: 25, tokenTotal: 24_975, conversationCount: 33 },
  );
});

test("积分明细使用 SohoGPT 的动作名称，原始备注只作说明", () => {
  assert.deepEqual(creditAction({ kind: "spend", note: "对话消耗 12345 tokens（已预扣 1）", delta: -1 }), {
    label: "AI 对话",
    detail: "对话消耗 12345 tokens（已预扣 1）",
  });
  assert.equal(creditAction({ kind: "spend", note: "托管写信", delta: -10 }).label, "托管获客");
  assert.equal(creditAction({ kind: "spend", note: "对话联网找公司：Acme", delta: -2 }).label, "客户搜索");
  assert.equal(creditAction({ kind: "redeem", note: "兑换充值码 ABC", delta: 100 }).label, "充值码兑换");
  assert.equal(creditAction({ kind: "refund", note: "采集结算退回", delta: 5 }).label, "积分退回");
});

test("个人中心接口统一返回资料、四项汇总和动作名称，并只允许修改本人资料", async () => {
  await asSystem((tx) => tx.update(schema.users).set({ tokensUsed: 24_975 }).where(eq(schema.users.id, user.id)));
  const t = tenant(user.id);
  await t.conversations.insert({ id: "profile-conversation", companyId: "", skill: "", title: "测试对话", createdAt: new Date() });
  await t.transactions.insert({ id: "profile-tx", kind: "spend", delta: -20, balanceAfter: 880, note: "托管写信", createdAt: new Date() });

  const route = await import("../app/api/profile/route");
  const read = await call(route.GET, "GET", "/api/profile", { cookie: user.cookie });
  assert.equal(read.status, 200);
  assert.deepEqual(read.json.metrics, {
    remainingCredits: 880,
    consumedCredits: 20,
    tokenTotal: 24_975,
    conversationCount: 1,
  });
  assert.equal((read.json.transactions as Array<{ label: string }>)[0]?.label, "托管获客");

  const saved = await call(route.PUT, "PUT", "/api/profile", {
    cookie: user.cookie,
    body: { name: " Jordan Chen ", company: " DEMOFEED ", position: " 外贸经理 " },
  });
  assert.equal(saved.status, 200);
  const row = await userRow(user.id);
  assert.deepEqual({ name: row?.name, company: row?.company, position: row?.position }, {
    name: "Jordan Chen",
    company: "DEMOFEED",
    position: "外贸经理",
  });
});
