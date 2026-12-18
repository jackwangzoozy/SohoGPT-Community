/**
 * V2.0.2 / V2.0.4｜账户、凭据、额度账本、告警、成本归因的回归测试。
 *
 * 守的是 PRD 里最容易「看起来做了、其实没生效」的几条：
 *   1. 密钥只加密保存，响应里只出现末四位；
 *   2. 同一把 Key 不能作为第二个独立账户重复添加（否则额度会被算重）；
 *   3. Exa / Tavily 没有免费验证接口 → 账户是「待验证」，但**必须真的参与调度**，
 *      否则「后台加 Key 立即生效」在线上是假的；
 *   4. 预算检查是原子的：并发预留不能一起穿透上限；
 *   5. 告警去重、级别只升不降；
 *   6. 获客成本分母为 0 时是「暂无有效数据」，不是 0 / ∞ / NaN。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";

process.env.SESSION_SECRET ||= "test-secret-test-secret-test-secret-123456";

before(async () => {
  await setupDb();
});
after(async () => {
  await teardownDb();
});

/* ───────────────── 1. 凭据：加密、脱敏、指纹 ───────────────── */

test("密钥加密保存：解密回来是原文，但列表里只给末四位提示", async () => {
  const { sealApiKey, openApiKey, keyFingerprint } = await import("../lib/api-center/vault");
  const raw = "exa-live-abcdefghijklmnop-9876";
  const sealed = sealApiKey(raw);
  assert.notEqual(sealed.cipher, raw, "密文不能等于原文");
  assert.ok(!sealed.cipher.includes(raw), "密文里不能含原文片段");
  assert.equal(openApiKey(sealed.cipher), raw);
  assert.ok(sealed.hint.endsWith("9876"), `提示应是末四位：${sealed.hint}`);
  assert.ok(sealed.hint.length <= 12, "提示不能长到能猜出密钥");
  // 指纹稳定、且不同的 Key 不会撞
  assert.equal(keyFingerprint(raw), keyFingerprint(raw));
  assert.notEqual(keyFingerprint(raw), keyFingerprint(raw + "x"));
});

/* ───────────────── 2. 账户：查重与调度参与 ───────────────── */

test("同一把 Key 不能重复添加成两个独立账户（额度会算重）", async () => {
  const { createAccount, listAccounts } = await import("../lib/api-center/accounts");
  const key = "exa-dup-key-0001";
  await createAccount({ providerId: "exa", name: "Exa-A", apiKey: key, verifyNow: false });
  await assert.rejects(
    () => createAccount({ providerId: "exa", name: "Exa-B", apiKey: key, verifyNow: false }),
    /同一个 Exa 账户/,
  );
  const list = await listAccounts("exa");
  assert.equal(list.filter((a) => a.name.startsWith("Exa-")).length, 1, "重复的那次不该留下记录");

  // 不同 Key 可以并存：一个 Key = 一个独立账户
  await createAccount({ providerId: "exa", name: "Exa-C", apiKey: "exa-other-key-0002", verifyNow: false });
  const after2 = await listAccounts("exa");
  assert.equal(after2.filter((a) => a.name.startsWith("Exa-")).length, 2);
});

test("列表接口不返回明文或密文，只有 hasKey 与末四位", async () => {
  const { listAccounts } = await import("../lib/api-center/accounts");
  const list = await listAccounts("exa");
  const json = JSON.stringify(list);
  assert.equal(json.includes("exa-dup-key-0001"), false, "明文密钥泄露到列表里了");
  assert.equal(/"cipher"/.test(json), false, "密文也不该出现在列表里");
  const mine = list.find((a) => a.name === "Exa-A")!;
  assert.equal(mine.hasKey, true);
  assert.ok(mine.keyHint.length > 0);
});

test("没有免费验证接口的供应商：账户是「待验证」，但真的要参与调度", async () => {
  const { accountCandidates } = await import("../lib/api-center/scheduler");
  const { refreshAvailability, providerReadySync } = await import("../lib/api-center/runtime");
  const before = await accountCandidates("exa");
  assert.ok(before.length >= 2, `待验证的 Exa 账户必须能被调度取到，实际 ${before.length}`);
  // 已确认可用的排在前面；这里两个都是待验证，所以只要求都能取到、且不是空
  assert.ok(before.every((c) => c.key.length > 0), "返回的候选必须带密钥");

  const avail = await refreshAvailability();
  assert.equal(avail.exa, true, "有待验证账户时，可用性快照必须认为这家可用");
  assert.equal(providerReadySync("exa"), true);
});

/* ───────────────── 3. 账本：预算是原子的 ───────────────── */

test("并发预留不会一起穿透日上限（账本 + 行锁）", async () => {
  const { reserveSpend, ledgerSpend, todayStart } = await import("../lib/api-center/quota");
  const { ensureProviders } = await import("../lib/api-center/providers");
  await ensureProviders();
  const CAP = 3;
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) =>
      reserveSpend({ providerId: "tavily", amount: 1, unit: "credit", dailyCap: CAP, note: `并发 ${i}` }),
    ),
  );
  const ok = results.filter((r) => r.status === "fulfilled").length;
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(ok, CAP, `上限 ${CAP}，实际只应有 ${CAP} 次预留成功，实际 ${ok}`);
  assert.equal(rejected.length, 8 - CAP);
  assert.ok(rejected.every((r) => /额度/.test(String((r as PromiseRejectedResult).reason?.message ?? ""))));
  const spent = await ledgerSpend({ providerId: "tavily", since: todayStart() });
  assert.equal(spent.units, CAP);
});

test("冲正会把占用的额度还回来（失败请求不该算花费）", async () => {
  const { reserveSpend, refundReservation, ledgerSpend, todayStart } = await import("../lib/api-center/quota");
  const before = (await ledgerSpend({ providerId: "exa", since: todayStart() })).usd;
  const r = await reserveSpend({ providerId: "exa", amount: 1, unit: "request", usd: 0.5 });
  assert.equal((await ledgerSpend({ providerId: "exa", since: todayStart() })).usd, before + 0.5);
  await refundReservation(r.id, "401 鉴权失败，供应商不计费");
  assert.equal((await ledgerSpend({ providerId: "exa", since: todayStart() })).usd, before, "冲正后净花费应回到原值");
});

/* ───────────────── 4. 告警：去重、级别只升不降 ───────────────── */

test("同一问题反复出现只累加次数，不刷屏；级别只升不降", async () => {
  const { raiseAlert, listAlerts, resolveAlert } = await import("../lib/api-center/alerts");
  const first = await raiseAlert({ code: "account_exhausted", level: 2, providerId: "hunter", accountId: "acc-1", title: "额度偏低" });
  assert.equal(first.isNew, true);
  const second = await raiseAlert({ code: "account_exhausted", level: 4, providerId: "hunter", accountId: "acc-1", title: "额度耗尽" });
  assert.equal(second.isNew, false, "同一个账户同一个原因不该产生第二条告警");
  const third = await raiseAlert({ code: "account_exhausted", level: 1, providerId: "hunter", accountId: "acc-1", title: "又低了" });
  assert.equal(third.isNew, false);

  const open = await listAlerts({ status: "open", limit: 200 });
  const mine = open.filter((a) => a.dedupeKey === first.dedupeKey);
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.occurrences, 3);
  assert.equal(mine[0]!.level, 4, "级别只能升不能降（降级会让人误以为问题变轻）");

  assert.equal(await resolveAlert(first.dedupeKey), true);
  assert.equal(await resolveAlert(first.dedupeKey), false, "已处理的再点一次不该报错也不该重复处理");
  const stillOpen = (await listAlerts({ status: "open", limit: 200 })).filter((a) => a.dedupeKey === first.dedupeKey);
  assert.equal(stillOpen.length, 0);
});

/* ───────────────── 5. 获客成本：口径与除零 ───────────────── */

test("获客成本：没有花费时给「暂无有效数据」，不给 0 或无穷大", async () => {
  const { costView } = await import("../lib/api-center/console");
  const data = await costView({ days: 30 });
  assert.equal(data.metrics.cpqc.costPer, null);
  assert.equal(data.metrics.cpce.costPer, null);
  assert.equal(data.metrics.cpdm.costPer, null);
  assert.ok(data.note.includes("花费") || data.note.includes("暂无有效数据"), `要给出中文原因，实际：${data.note}`);
});

test("获客成本：有花费且合格客户去重后，CPQC 按域名算而不是按记录条数", async () => {
  const { costView } = await import("../lib/api-center/console");
  const { recordUsage } = await import("../lib/api-center/quota");
  const { createUser, schema } = await import("./helpers");
  const { asSystem } = await import("../lib/tenancy");

  const user = await createUser();
  const now = new Date();
  // 同一家公司的两条记录（不同 id，同域名）→ 去重后只算 1 个客户
  await asSystem((tx) =>
    tx.insert(schema.customers).values([
      { id: crypto.randomUUID(), userId: user.id, companyName: "Acme Ltd", website: "https://acme.com", email: "a@acme.com", qualified: true, emailConfidence: "verified", contactName: "Ann", lastSeenAt: now, updatedAt: now },
      { id: crypto.randomUUID(), userId: user.id, companyName: "Acme (dup)", website: "www.acme.com", email: "b@acme.com", qualified: true, emailConfidence: "verified", contactName: "Bob", lastSeenAt: now, updatedAt: now },
      { id: crypto.randomUUID(), userId: user.id, companyName: "Globex", website: "https://client034.test", email: "c@client034.test", qualified: true, emailConfidence: "public_found", contactName: "", lastSeenAt: now, updatedAt: now },
    ]),
  );
  await recordUsage({ providerId: "exa", units: 3, usd: 3, unit: "request", note: "测试花费" });

  const data = await costView({ days: 1 });
  assert.ok(data.spendUsd >= 3);
  assert.equal(data.metrics.cpqc.count, 2, "acme.com 去重后只剩 1 家，加 globex 共 2 家");
  assert.equal(data.metrics.cpce.count, 3);
  assert.equal(data.metrics.cpdm.count, 2, "只有两个客户有姓名 + 邮箱");
  assert.ok(data.metrics.cpqc.costPer != null && data.metrics.cpqc.costPer > 0);
  // 成本 = 花费 / 去重数
  assert.equal(data.metrics.cpqc.costPer, Math.round((data.spendUsd / 2) * 10000) / 10000);
});
