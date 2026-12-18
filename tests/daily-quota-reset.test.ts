/**
 * 「每日额度」到底怎么算 —— 把这件事钉成测试，省得以后再来一轮口头争论。
 *
 * 结论：额度是**按用户时区自然日**分桶的，桶与桶之间不通。
 * 周六发满、周日发满，都不会从周一的名额里扣东西；周一 00:00 一过，`used` 直接回到 0。
 * 已发按 `sendingAt`（没有就 `createdAt`）落桶，排队按 `scheduledAt` 落桶 ——
 * 所以「今天把信排到周一」占的是周一的桶，不是今天的桶。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createTestBrand, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { mailboxUsedToday } from "../lib/send-gate";
import { pickSlot, poolSlots } from "../lib/autopilot/mailbox-pool";

before(setupDb);
after(teardownDb);

const ZONE = "Asia/Shanghai";
/** 周六 10:00（上海）= 2026-11-21T02:00Z */
const SATURDAY = new Date("2026-11-21T02:00:00.000Z");
/** 周一 10:00（上海）= 2026-11-23T02:00Z */
const MONDAY = new Date("2026-11-23T02:00:00.000Z");

test("周六发满的信只占周六的名额，周一从 0 开始", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  const smtpId = await createTestMailbox(user, companyId);
  // 这台邮箱必须早就过了预热期：createTestMailbox 用的是「当前时间」绑定，
  // 而下面用的是写死的过去日期（11-21 周六 / 11-23 周一）。绑定时晚于那个日期时，
  // 预热阶梯会把它按第 1 天算成 7 封，这条用例就会随「今天是哪天」时红时绿。
  await t.smtpAccounts.update(smtpId, { boundAt: new Date(SATURDAY.getTime() - 60 * 24 * 3600_000) });

  // 周六上午发出的 3 封
  for (let i = 0; i < 3; i++) {
    await t.emails.insert({
      id: crypto.randomUUID(),
      smtpId,
      to: `sat${i}@buyer.test`,
      subject: "hello",
      text: "body",
      status: "sent",
      sendingAt: new Date(SATURDAY.getTime() + i * 60_000),
      createdAt: new Date(SATURDAY.getTime() + i * 60_000),
    });
  }

  assert.equal(await mailboxUsedToday(user.id, smtpId, SATURDAY, ZONE), 3, "周六当天算 3 封");
  assert.equal(await mailboxUsedToday(user.id, smtpId, new Date("2026-11-22T04:00:00.000Z"), ZONE), 0, "周日从 0 开始");
  assert.equal(await mailboxUsedToday(user.id, smtpId, MONDAY, ZONE), 0, "周一不承接周六的用量");

  // 周一的邮箱池里，这个邮箱余量是满的，可以直接被挑中
  const slots = await poolSlots(user.id, { smtpId, dailyCap: 10 }, MONDAY, ZONE);
  assert.equal(slots[0]!.used, 0);
  assert.equal(slots[0]!.cap, 10);
  assert.ok(pickSlot(slots), "周一仍有名额可用");
});

test("今天把信排到周一，占的是周一的桶，不影响今天", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  const smtpId = await createTestMailbox(user, companyId);

  await t.emails.insert({
    id: crypto.randomUUID(),
    smtpId,
    to: "monday@buyer.test",
    subject: "hello",
    text: "body",
    status: "queued",
    scheduledAt: MONDAY,
    createdAt: new Date("2026-11-20T02:00:00.000Z"),
  });

  const friday = new Date("2026-11-20T04:00:00.000Z");
  assert.equal(await mailboxUsedToday(user.id, smtpId, friday, ZONE), 0, "周五不因为排了周一的信而少名额");
  assert.equal(await mailboxUsedToday(user.id, smtpId, MONDAY, ZONE), 1, "周一才计这封");
});

test("连续三天各发满，每天的上限互不相干", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  const smtpId = await createTestMailbox(user, companyId);

  // 周六、周日、周一各 2 封
  const days = [SATURDAY, new Date("2026-11-22T02:00:00.000Z"), MONDAY];
  let n = 0;
  for (const day of days) {
    for (let i = 0; i < 2; i++) {
      await t.emails.insert({
        id: crypto.randomUUID(),
        smtpId,
        to: `d${n}@buyer.test`,
        subject: "hello",
        text: "body",
        status: "sent",
        sendingAt: new Date(day.getTime() + i * 60_000),
        createdAt: new Date(day.getTime() + i * 60_000),
      });
      n++;
    }
  }
  for (const day of days) {
    assert.equal(await mailboxUsedToday(user.id, smtpId, new Date(day.getTime() + 3600_000), ZONE), 2, `每天各自计 2 封：${day.toISOString()}`);
  }
});
