/**
 * 发件邮箱「自动停用 → 自动恢复」的判据。
 *
 * 背景：2026-11-24 上线退信健康线之后，邮箱一天被停了好几次，每次都得人去设置页点恢复，
 * 队列跟着停。这里补上自动恢复，但要守住四条：
 *   ① 只碰自动停用的，手动停用不动；
 *   ② 24 小时内还在退信就不恢复；
 *   ③ 冷却期从最后一次退信算起，退得越多等得越久；
 *   ④ 7 天退信到硬上限就交人工，不反复复活。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createTestBrand, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";
import { schema } from "../lib/db";
import { eq } from "drizzle-orm";
import { tenant } from "../lib/tenancy";
import { asSystem } from "../lib/tenancy";
import { recoverAutoPausedMailboxes, recoveryVerdict, cooldownMs, AUTO_PAUSE_PREFIX } from "../lib/autopilot/mailbox-recovery";
import { mailboxStats } from "../lib/autopilot/mailbox-pool";

before(setupDb);
after(teardownDb);

const HOUR = 3_600_000;
const NOW = new Date("2026-11-25T02:00:00.000Z");
const stats = (over: Partial<{ sentWeek: number; bouncedWeek: number; bouncedDay: number; lastBounceAt: Date | null }> = {}) => ({
  sentWeek: 40,
  bouncedWeek: 3,
  bouncedDay: 0,
  lastBounceAt: new Date(NOW.getTime() - 30 * HOUR),
  ...over,
});

test("冷却期是固定 2 小时：不随退信数放大（退信多由 24h/7d 两条判据管）", () => {
  assert.equal(cooldownMs(0), 2 * HOUR);
  assert.equal(cooldownMs(1), 2 * HOUR);
  assert.equal(cooldownMs(2), 2 * HOUR);
  assert.equal(cooldownMs(5), 2 * HOUR, "曾经按退信数翻倍到 12/24 小时，导致越退越停、停满一整天");
});

test("7 天退信多但最近一天只退 1 封 → 冷却期仍按最近的量算（6 小时，不是按 7 天翻成一天）", () => {
  const v = recoveryVerdict({
    paused: true,
    pauseReason: `${AUTO_PAUSE_PREFIX}：7 天退信率 7.9%（5/63）`,
    stats: stats({ sentWeek: 63, bouncedWeek: 5, bouncedDay: 1, lastBounceAt: new Date(NOW.getTime() - 7 * HOUR) }),
    now: NOW,
  });
  assert.equal(v.resume, true, "冷却 6h 已过，最近 24h 也没有继续退信，就该恢复");
});

test("手动停用不自动恢复（用户按停就是按停）", () => {
  const v = recoveryVerdict({ paused: true, pauseReason: "手动停用", stats: stats(), now: NOW });
  assert.equal(v.resume, false);
  assert.match((v as { hold?: string }).hold ?? "", /不自动恢复/);
});

test("没停用的邮箱什么都不做", () => {
  assert.equal(recoveryVerdict({ paused: false, pauseReason: "", stats: stats(), now: NOW }).resume, false);
});

test("24 小时内还在退信 → 等，不恢复", () => {
  const v = recoveryVerdict({ paused: true, pauseReason: `${AUTO_PAUSE_PREFIX}：7 天退信率 7.9%（3/38）`, stats: stats({ bouncedDay: 3, lastBounceAt: new Date(NOW.getTime() - 2 * HOUR) }), now: NOW });
  assert.equal(v.resume, false);
  assert.match((v as { wait?: string }).wait ?? "", /24 小时内/);
});

test("冷却期没过 → 等，并说清还剩多久", () => {
  // 冷却固定 2h；最后一次退信在 1 小时前
  const v = recoveryVerdict({ paused: true, pauseReason: `${AUTO_PAUSE_PREFIX}：7 天退信率 7.9%（3/38）`, stats: stats({ lastBounceAt: new Date(NOW.getTime() - 1 * HOUR) }), now: NOW });
  assert.equal(v.resume, false);
  assert.match((v as { wait?: string }).wait ?? "", /冷却期还剩约 1 小时/);
});

test("复现 11-25 事故：退信 6 小时前、24h 内 2 封 → 必须已恢复（旧口径要等 12h）", () => {
  const v = recoveryVerdict({
    paused: true,
    pauseReason: `${AUTO_PAUSE_PREFIX}：7 天退信率 7%（4/57）`,
    stats: { sentWeek: 57, bouncedWeek: 4, bouncedDay: 2, lastBounceAt: new Date("2026-11-24T20:12:48.000Z") },
    now: new Date("2026-11-25T02:05:00.000Z"),
  });
  assert.equal(v.resume, true, "冷却 2h 早就过了，不能因为 24h 内有 2 封就干等到 12 小时");
});

test("冷却期过了且 24 小时无新退信 → 恢复，理由写清依据", () => {
  const v = recoveryVerdict({ paused: true, pauseReason: `${AUTO_PAUSE_PREFIX}：7 天退信率 7.9%（3/38）`, stats: stats(), now: NOW });
  assert.equal(v.resume, true);
  assert.match((v as { reason: string }).reason, /冷却期已过/);
});

test("7 天退信到硬上限 → 不再自动恢复，交人工换名单", () => {
  const v = recoveryVerdict({ paused: true, pauseReason: `${AUTO_PAUSE_PREFIX}：24 小时内退信 3 封`, stats: stats({ bouncedWeek: 7, bouncedDay: 0, lastBounceAt: new Date(NOW.getTime() - 72 * HOUR) }), now: NOW });
  assert.equal(v.resume, false);
  assert.match((v as { hold?: string }).hold ?? "", /自动恢复上限/);
});

test("历史遗留的自动停用（没有退信时间）直接恢复", () => {
  const v = recoveryVerdict({ paused: true, pauseReason: `${AUTO_PAUSE_PREFIX}：7 天退信率 8%（2/25）`, stats: stats({ lastBounceAt: null, bouncedWeek: 2 }), now: NOW });
  assert.equal(v.resume, true);
  assert.match((v as { reason: string }).reason, /历史遗留/);
});

/* ---------------- 落库行为 ---------------- */

async function pausedBox(reason: string, bounces: { at: Date }[]) {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  const smtpId = await createTestMailbox(user, companyId);
  for (const [i, b] of bounces.entries()) {
    await t.emails.insert({
      id: crypto.randomUUID(),
      smtpId,
      to: `gone${i}@buyer.test`,
      subject: "bounce",
      text: "",
      status: "received",
      from: "mailer-daemon@buyer.test",
      bouncedAt: b.at,
      createdAt: b.at,
    });
  }
  await t.smtpAccounts.update(smtpId, { paused: true, pauseReason: reason });
  return { user, smtpId };
}

test("落库：够条件就把 paused 清掉，并清空停用原因", async () => {
  const { user, smtpId } = await pausedBox(`${AUTO_PAUSE_PREFIX}：7 天退信率 10%（2/20）`, [{ at: new Date(NOW.getTime() - 30 * HOUR) }]);
  const recovered = await recoverAutoPausedMailboxes(NOW);
  assert.ok(recovered.includes("team@brand.test"), "这一批里应该包含被恢复的邮箱");
  const row = await tenant(user.id).smtpAccounts.get(smtpId);
  assert.ok(row, "邮箱还在");
  assert.equal(row?.paused, false);
  assert.equal(row?.pauseReason, "");
  // 恢复后统计口径不变：退信仍留在窗口里，下次真出事照样能停
  const after = await mailboxStats(tenant(user.id), smtpId, NOW);
  assert.equal(after.bouncedWeek, 1);
});

test("落库：手动停用的邮箱不会被这轮扫描动到", async () => {
  const { user, smtpId } = await pausedBox("手动停用", [{ at: new Date(NOW.getTime() - 30 * HOUR) }]);
  await recoverAutoPausedMailboxes(NOW);
  const row = await tenant(user.id).smtpAccounts.get(smtpId);
  assert.equal(row?.paused, true);
  assert.equal(row?.pauseReason, "手动停用");
});
