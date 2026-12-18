/** 任务 10：统计接口（只读、按用户隔离、按天切分） */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";
import { api, newUser } from "./api";
import { tenant } from "../lib/tenancy";
import { dayKeys } from "../lib/stats";
import type { TestUser } from "./helpers";

before(setupDb);
after(teardownDb);

const DAY = 86400_000;

async function seed(u: TestUser, scale = 1) {
  const t = tenant(u.id);
  const stages = { 新线索: 5, 已联系: 3, 跟进中: 2, 报价中: 1, 成交: 1, 失败: 2 };
  for (const [stage, n] of Object.entries(stages)) {
    for (let i = 0; i < n * scale; i++) {
      await t.customers.insert({ id: crypto.randomUUID(), companyName: `${stage}-${i}`, stage, source: i === 0 ? "run-abc" : "manual", updatedAt: new Date() });
    }
  }
  const mail = (status: string, at: Date, extra: Record<string, unknown> = {}) =>
    t.emails.insert({
      id: crypto.randomUUID(),
      to: `x${Math.random()}@boxdemo.test`,
      status,
      // 收信没有 sendingAt，统计用 createdAt。上海时区刚过零点时，减一小时会落到昨天。
      createdAt: status === "received" ? at : new Date(at.getTime() - 3600_000),
      sendingAt: status === "sent" ? at : null,
      ...extra,
    });
  const now = new Date();
  await mail("sent", now);
  await mail("sent", now);
  await mail("sent", new Date(now.getTime() - DAY));
  await mail("received", now);
  await mail("draft", now); // 草稿不计入发信
  await mail("sent", new Date(now.getTime() - 40 * DAY)); // 超出 30 天
  await mail("sent", now, { to: "dead@boxdemo.test", error: "退信：550 5.1.1" });
  await t.suppressed.insert({ id: crypto.randomUUID(), email: "dead@boxdemo.test", createdAt: now });
  const tx = (delta: number, at: Date, kind = "spend") =>
    t.transactions.insert({ id: crypto.randomUUID(), kind, delta, balanceAfter: 0, createdAt: at });
  await tx(-3, now);
  await tx(-2, now);
  await tx(-7, new Date(now.getTime() - DAY));
  await tx(100, now, "recharge");
}

test("漏斗 / 按天发信 / 按天积分 / 采集线索 / 退信与抑制", async () => {
  const u = await newUser();
  const other = await newUser();
  await seed(u);
  await seed(other, 2); // 别人的数据不应计入

  const r = await api("GET", "/api/stats?days=30", { cookie: u.cookie });
  assert.equal(r.status, 200);
  const s = r.json as {
    funnel: { stage: string; count: number }[];
    totals: Record<string, number>;
    sendsByDay: { day: string; sent: number; received: number }[];
    creditsByDay: { day: string; spent: number; added: number }[];
  };
  assert.deepEqual(s.funnel.map((f) => f.count), [5, 3, 2, 1, 1, 2]);
  assert.equal(s.totals.customers, 14);
  assert.equal(s.totals.collectedLeads, 6, "每个阶段 1 条来自采集");
  assert.equal(s.totals.sent, 4, "30 天内 sent 共 4 封（草稿、40 天前的不算）");
  assert.equal(s.totals.creditsSpent, 12);
  assert.equal(s.totals.suppressed, 1);
  assert.equal(s.totals.bounced, 1);

  const keys = dayKeys(30);
  assert.equal(s.sendsByDay.length, keys.length);
  const today = s.sendsByDay.at(-1)!;
  const yesterday = s.sendsByDay.at(-2)!;
  assert.equal(today.day, keys.at(-1));
  assert.equal(today.sent, 3);
  assert.equal(today.received, 1);
  assert.equal(yesterday.sent, 1);
  const ct = s.creditsByDay.at(-1)!;
  assert.equal(ct.spent, 5);
  assert.equal(ct.added, 100);
  assert.equal(s.creditsByDay.at(-2)!.spent, 7);
});

test("days 参数夹在 7–90；未登录 401；新用户全为 0", async () => {
  const u = await newUser();
  const r = await api("GET", "/api/stats?days=1000", { cookie: u.cookie });
  assert.equal((r.json.range as { days: number }).days, 90);
  assert.equal((r.json.sendsByDay as unknown[]).length >= 90, true);
  assert.equal((await api("GET", "/api/stats?days=1", { cookie: u.cookie })).json.range && ((await api("GET", "/api/stats?days=1", { cookie: u.cookie })).json.range as { days: number }).days, 7);
  assert.equal((r.json.totals as { customers: number }).customers, 0);
  assert.equal((await api("GET", "/api/stats")).status, 401);
});
