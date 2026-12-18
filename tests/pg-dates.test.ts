/**
 * 真实 Postgres 回归：裸 SQL 里的时间参数、每日配额的日界线、“仍然发送”的完整成功路径。
 * PGlite 下也能跑；用 TEST_DATABASE_URL 指向一次性 Postgres 库时（npm run test:pg）验证 postgres-js 的参数编码。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { call, createUser, schema, setupDb, teardownDb } from "./helpers";
import { db } from "../lib/db";
import { tenant } from "../lib/tenancy";
import { sendGuard, sendEmailNow, sentAtBetween, sentAtFrom, smtpDelivery } from "../lib/mail";
import { mailboxUsedToday } from "../lib/send-gate";
import { startOfZonedDay } from "../lib/autopilot/send-time";
import { POST } from "../app/api/emails/route";

before(setupDb);
after(teardownDb);

async function box(userId: string, dailyLimit = 50) {
  const id = crypto.randomUUID();
  await tenant(userId).smtpAccounts.insert({ id, name: "", email: "sales@wei.test", host: "127.0.0.1", port: 465, user: "sales@wei.test", secretEnv: "UNSET_SMTP_SECRET", companyIds: "[]", dailyLimit });
  return id;
}

test("裸 SQL 直接带 Date 参数也能执行（驱动层兜底）", async () => {
  const r = await db.execute(sql`select ${new Date("2026-10-20T00:00:00Z")}::timestamptz as t`);
  const rows = ((r as unknown as { rows?: unknown[] }).rows ?? (r as unknown as unknown[])) as { t: unknown }[];
  assert.equal(new Date(String(rows[0]!.t instanceof Date ? (rows[0]!.t as Date).toISOString() : rows[0]!.t)).toISOString(), "2026-10-20T00:00:00.000Z");
});

test("每日计数按上海零点切天：23:59 算前一天，00:00 算当天", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const smtpId = await box(u.id);
  const now = new Date("2026-10-20T04:00:00Z"); // 上海 12:00
  const dayStart = startOfZonedDay(now, "Asia/Shanghai"); // 上海 10-20 00:00 = 10-19T16:00Z
  assert.equal(dayStart.toISOString(), "2026-10-19T16:00:00.000Z");
  const mk = (to: string, at: string, status: string) =>
    t.emails.insert({ id: crypto.randomUUID(), smtpId, to, subject: "s", text: "t", status, createdAt: new Date(at), sendingAt: new Date(at) });
  await mk("a@x.test", "2026-10-19T15:59:59Z", "sent"); // 上海前一天 23:59:59
  await mk("b@x.test", "2026-10-19T16:00:00Z", "sent"); // 上海当天 00:00
  await mk("c@x.test", "2026-10-20T03:00:00Z", "sent");
  const today = await t.emails.count(and(eq(schema.emails.smtpId, smtpId), sentAtFrom(dayStart))!);
  assert.equal(today, 2);
  const yesterday = await t.emails.count(and(eq(schema.emails.smtpId, smtpId), sentAtBetween(new Date(dayStart.getTime() - 86400_000), dayStart))!);
  assert.equal(yesterday, 1);
  const used = await mailboxUsedToday(u.id, smtpId, now, "Asia/Shanghai");
  assert.equal(used, 2);
});

test("低分草稿“仍然发送”：通过质量确认、配额查询，真正发出并记为 sent", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const smtpId = await box(u.id, 5);
  const saved = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "compose", to: "buyer@hotel.test", subject: "hi", text: "Hello, we sell everything.", smtpId } });
  const id = String(saved.json.id);
  const ask = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "send", id, confirm: true } });
  assert.equal(ask.status, 422);
  assert.equal(ask.json.needsConfirm, true);
  const original = smtpDelivery.open;
  let sentTo = "";
  smtpDelivery.open = async () => ({
    async sendMail(m: { to: string }) {
      sentTo = m.to;
      return { accepted: [m.to], messageId: "mid-ok" };
    },
    close() {},
  }) as never;
  try {
    const ok = await call(POST, "POST", "/api/emails", { cookie: u.cookie, body: { action: "send", id, confirm: true, overrideQuality: true } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
  } finally {
    smtpDelivery.open = original;
  }
  const guard = sendGuard();
  assert.equal(sentTo, guard.mode === "redirect" ? guard.to : "buyer@hotel.test");
  assert.equal((await t.emails.get(id))?.to, "buyer@hotel.test");
  assert.equal((await t.emails.get(id))?.status, "sent");
});

test("配额满了：返回简明提示，不暴露 SQL", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const smtpId = await box(u.id, 1);
  await t.emails.insert({ id: crypto.randomUUID(), smtpId, to: "x@y.test", subject: "s", text: "t", status: "sent", createdAt: new Date(), sendingAt: new Date() });
  const id = crypto.randomUUID();
  await t.emails.insert({ id, smtpId, to: "z@y.test", subject: "s", text: "t", status: "queued", createdAt: new Date() });
  await assert.rejects(() => sendEmailNow(u.id, id), (e: Error & { status?: number }) => e.status === 429 && !/select|from|where/i.test(e.message));
});
