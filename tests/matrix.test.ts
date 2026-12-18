import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setupDb, teardownDb, createUser } from "./helpers";
import { tenant } from "@/lib/tenancy";
import { claimCustomer, decideClaim, recordTouch, rulesOf } from "@/lib/brand-claim";
import { mailboxUnhealthy, pickSlot, poolIds } from "@/lib/autopilot/mailbox-pool";

before(setupDb);
after(teardownDb);

const DAY = 24 * 60 * 60 * 1000;
const view = (extra: Partial<Parameters<typeof decideClaim>[0]> = {}) => ({
  ownerCompanyId: "",
  ownedAt: null as Date | null,
  touchedBy: "[]",
  replyIntent: "",
  stage: "新线索",
  ...extra,
});

test("归属规则：无主可拿；冷却期内别的品牌不能接；过了冷却期可以接力", () => {
  const rules = rulesOf({ maxBrandsPerCustomer: 2, brandCooldownDays: 30, lockOnReply: true });
  const now = new Date("2026-11-01T00:00:00Z");
  assert.deepEqual(decideClaim(view(), "A", rules, now), { ok: true, relay: false });
  const ownedByA = view({ ownerCompanyId: "A", ownedAt: new Date(now.getTime() - 10 * DAY) });
  assert.deepEqual(decideClaim(ownedByA, "A", rules, now), { ok: true, relay: false });
  const cool = decideClaim(ownedByA, "B", rules, now);
  assert.equal(cool.ok, false);
  assert.match(cool.ok ? "" : cool.reason, /还剩 20 天/);
  const old = view({ ownerCompanyId: "A", ownedAt: new Date(now.getTime() - 31 * DAY) });
  assert.deepEqual(decideClaim(old, "B", rules, now), { ok: true, relay: true });
});

test("归属规则：回复后锁定、品牌数到上限、客户已结束", () => {
  const rules = rulesOf({ maxBrandsPerCustomer: 2, brandCooldownDays: 0, lockOnReply: true });
  const replied = view({ ownerCompanyId: "A", replyIntent: "询价" });
  assert.equal(decideClaim(replied, "B", rules).ok, false);
  assert.equal(decideClaim(view({ ownerCompanyId: "A", replyIntent: "自动回复" }), "B", rules).ok, true);
  assert.equal(decideClaim(replied, "B", { ...rules, lockOnReply: false }).ok, true);
  const two = view({
    ownerCompanyId: "B",
    touchedBy: JSON.stringify([{ companyId: "A", at: "2026-01-01T00:00:00Z" }, { companyId: "B", at: "2026-02-01T00:00:00Z" }]),
  });
  const third = decideClaim(two, "C", rules);
  assert.equal(third.ok, false);
  assert.match(third.ok ? "" : third.reason, /达到上限 2/);
  assert.equal(decideClaim(two, "A", rules).ok, true, "接触过的品牌可以再接回来");
  assert.equal(decideClaim(view({ ownerCompanyId: "A", stage: "失败" }), "A", rules).ok, false);
  const ten = rulesOf({ maxBrandsPerCustomer: 10, brandCooldownDays: 0, lockOnReply: false });
  assert.equal(decideClaim(two, "C", ten).ok, true, "上限由用户设置");
});

test("加锁落库：两个品牌同时抢，只有一个拿到；发出后记接触", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const id = crypto.randomUUID();
  await t.customers.insert({ id, companyName: "Rolaco", website: "https://client087.test", email: "sales@client087.test", stage: "新线索", updatedAt: new Date() } as never);
  const [a, b] = await Promise.all([claimCustomer(t, id, "brandA"), claimCustomer(t, id, "brandB")]);
  assert.equal([a.ok, b.ok].filter(Boolean).length, 1);
  const owner = (await t.customers.get(id))!.ownerCompanyId;
  assert.ok(owner === "brandA" || owner === "brandB");
  await recordTouch(t, id, owner);
  const row = (await t.customers.get(id))!;
  assert.equal(JSON.parse(row.touchedBy).length, 1);
});

test("邮箱池：挑已用最少且没满的；全满返回 null；没配池子退回单邮箱", () => {
  assert.deepEqual(poolIds({ smtpIds: '["a","b","a"]', smtpId: "x" }), ["a", "b"]);
  assert.deepEqual(poolIds({ smtpIds: "[]", smtpId: "x" }), ["x"]);
  const pick = pickSlot([
    { id: "a", email: "a@xdemo.test", used: 30, cap: 30 },
    { id: "b", email: "b@xdemo.test", used: 12, cap: 30 },
    { id: "c", email: "c@xdemo.test", used: 5, cap: 30 },
  ]);
  assert.equal(pick?.id, "c");
  assert.equal(pickSlot([{ id: "a", email: "a@xdemo.test", used: 30, cap: 30 }]), null);
});

test("邮箱健康线：退信率或单日退信过多就停用", () => {
  assert.equal(mailboxUnhealthy({ sentWeek: 10, bouncedWeek: 2, bouncedDay: 2 }), "", "量太小不判");
  assert.match(mailboxUnhealthy({ sentWeek: 40, bouncedWeek: 3, bouncedDay: 1 }), /退信率 8%/);
  assert.match(mailboxUnhealthy({ sentWeek: 5, bouncedWeek: 5, bouncedDay: 5 }), /24 小时内退信 5 封/);
});
