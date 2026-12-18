/**
 * task3 维护脚本永久回归（真实 PG，双库）。
 * 覆盖：分类保护、锁排他、停机探针、事务内复检回滚、备份严格校验、逐字段恢复对账、凭据不外泄。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test as runTest } from "node:test";
import postgres from "postgres";
import { execFileSync } from "node:child_process";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { POST as createCustomer } from "../app/api/customers/route";
import { POST as mailRoute } from "../app/api/emails/route";
import { assessCustomer } from "../lib/customer-assessment";

import { tenant } from "../lib/tenancy";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import {
  acquireLock, addresses, applyCohort, backupDigest, classify, classifyWith, dryRun, exportBackup, manifestDigest,
  proveRestore, reconcile, restoreBackup, sha256, verifyBackup, type CohortManifest,
} from "../scripts/canton-cohort-maintenance";

const MARK = "广交会宠物用品客户（5,034条）";
let dir = "";
let targetUrl = "";
let autoDb = "";
let autoSrc = "";
let autoTgt = "";

const hasTestPg = !!(process.env.TEST_DATABASE_URL || process.env.TEST_PG_ADMIN_URL);
const test = hasTestPg ? runTest : runTest.skip;
before(async () => {
  if (!hasTestPg) return;
  if (!process.env.TEST_DATABASE_URL) {
    const adminUrl = new URL(process.env.TEST_PG_ADMIN_URL || "");
    if (adminUrl.hostname !== "127.0.0.1" || adminUrl.port !== "55648") throw new Error("Use the isolated test database");
    autoSrc = "douhe_test_src_" + crypto.randomBytes(10).toString("hex");
    const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    try { await admin.unsafe('create database "' + autoSrc + '"'); } finally { await admin.end(); }
    adminUrl.pathname = "/" + autoSrc;
    process.env.TEST_DATABASE_URL = adminUrl.toString();
    process.env.DATABASE_URL = adminUrl.toString();
  }
  await setupDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "canton-"));
  targetUrl = "";
  if (!targetUrl) {
    const base = new URL(process.env.TEST_DATABASE_URL!);
    const admin = postgres(`${base.protocol}//${base.username}:${base.password}@${base.hostname}:${base.port}/postgres`, { max: 1, onnotice: () => {} });
    autoDb = `douhe_test_auto_${Date.now()}`;
    await admin.unsafe(`create database "${autoDb}"`);
    await admin.end({ timeout: 5 });
    targetUrl = `${base.protocol}//${base.username}:${base.password}@${base.hostname}:${base.port}/${autoDb}`;
  }
  const client = postgres(targetUrl, { max: 1, onnotice: () => {} });
  await migrate(drizzle(client), { migrationsFolder: "drizzle" });
  await client.end({ timeout: 5 });
});
after(async () => {
  if (!hasTestPg) return;
  try {
    await teardownDb();
  } finally {
    // 只清本次自动创建的 douhe_test_* 库；其它临时库一律不碰
    const names = [autoDb, autoSrc, autoTgt].filter((n) => /^douhe_test_[a-z0-9_]+$/.test(n));
    if (names.length) {
      const base = new URL(process.env.TEST_DATABASE_URL!);
      const admin = postgres(`${base.protocol}//${base.username}:${base.password}@${base.hostname}:${base.port}/postgres`, { max: 1, onnotice: () => {} });
      for (const name of names) await admin.unsafe(`drop database if exists "${name}" with (force)`);
      await admin.end({ timeout: 5 });
    }
  }
});

async function fixture() {
  const u = await createUser();
  const t = tenant(u.id);
  const companyId = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  await t.companies.insert({ id: companyId, name: "DEMOFEED", product: "slow feeder bowls", advantage: "", description: "", website: "", signature: "", createdAt: new Date() } as never);
  await t.companies.insert({ id: otherId, name: "Other", product: "x", advantage: "", description: "", website: "", signature: "", createdAt: new Date() } as never);
  let seq = 0;
  const mk = async (name: string, row = 2305) => {
    seq += 1;
    const r = await call(createCustomer, "POST", "/api/customers", { cookie: u.cookie, body: {
      action: "create", companyName: name, email: `buyer${seq}@client060.test`, altEmails: JSON.stringify([`alt${seq}@client060.test`]),
      country: "US", notes: `导入来源：${MARK}.xlsx / 宠物用品客户，第 ${row} 行。`, companyId,
    } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const id = String((r.json.customer as { id: string }).id);
    await t.customers.update(id, { source: "import" });
    return id;
  };
  const target = await mk("Target Co");
  const keptStage = await mk("Kept Stage");
  await t.customers.update(keptStage, { stage: "合格" });
  const keptRow = await mk("Kept Row", 9999);
  const keptReply = await mk("Kept Reply");
  await t.customers.update(keptReply, { replyIntent: "interested" });
  const keptOwner = await mk("Kept Owner");
  await t.customers.update(keptOwner, { ownerCompanyId: otherId });
  const assessed = await mk("Assessed Co");
  const saved = await assessCustomer(u.id, assessed, { companyId, product: "slow feeder bowls", buyerTypes: ["retail"], threshold: 0, source: "manual" });
  assert.ok(saved, "评估业务函数应能保存一行");
  const shared = await mk("Shared Brand");
  await t.customerCompanyLinks.insert({ id: crypto.randomUUID(), userId: u.id, customerId: shared, companyId: otherId } as never);
  const mailed = await mk("Mailed Co");
  const composed = await call(mailRoute, "POST", "/api/emails", { cookie: u.cookie, body: { action: "compose", to: `buyer${seq}@client060.test`, subject: "hi", subjects: ["hi", "hello", "note"], text: "Hello there." } });
  assert.equal(composed.status, 200, JSON.stringify(composed.json));
  const jobbed = await mk("Job Co");
  await t.campaignJobs.insert({ id: crypto.randomUUID(), userId: u.id, campaignId: "", customerId: jobbed, status: "need_contact", score: 0, qualified: false, emailId: "", error: "", createdAt: new Date(), updatedAt: new Date() } as never);
  const manifest: CohortManifest = { userId: u.id, companyId, batchMarker: MARK, targets: [target, keptStage, keptRow, keptReply, keptOwner, assessed, shared, mailed, jobbed].map((id) => ({ id, sourceRowNo: "2305" })) };
  manifest.manifestSha256 = manifestDigest(manifest);
  return { u, t, companyId, otherId, target, keptStage, keptRow, keptReply, keptOwner, assessed, shared, mailed, jobbed, manifest };
}

const hashOf = async (userId: string) => {
  const t = tenant(userId);
  const [c, e, s, r, a, l, j, b] = await Promise.all([t.customers.list({}), t.customerEvents.list({}), t.leadSources.list({}), t.leadResearches.list({}), t.leadAssessments.list({}), t.customerCompanyLinks.list({}), t.campaignJobs.list({}), t.batchMemberships.list({})]);
  return sha256(JSON.stringify({ c, e, s, r, a, l, j, b }));
};

const backupOnly = async (f: Awaited<ReturnType<typeof fixture>>, name: string) => {
  const d = path.join(dir, name);
  await exportBackup(f.u.id, [f.target], d);
  return d;
};

test("地址解析：Name <addr> 与 JSON altEmails 都认，display name 空格不切坏", () => {
  assert.deepEqual(addresses("Display Name <A@boxdemo.test>"), ["a@boxdemo.test"]);
  assert.deepEqual(addresses('["x@y.com","z@w.com"]'), ["x@y.com", "z@w.com"]);
  assert.deepEqual(addresses("John Smith <j@xdemo.test>; k@y.com"), ["j@xdemo.test", "k@y.com"]);
});

test("分类：阶段/原行/回复/归属/历史评估/共享brand/任务/邮件全部保留，只删目标", async () => {
  const f = await fixture();
  const v = await classify(f.u.id, f.manifest);
  assert.deepEqual(v.deletable.map((x) => x.id), [f.target]);
  const why = new Map(v.keep.map((k) => [k.id, k.reasons.join("；")]));
  assert.match(why.get(f.keptStage)!, /阶段/);
  assert.match(why.get(f.keptRow)!, /原行/);
  assert.match(why.get(f.keptReply)!, /已回复/);
  assert.match(why.get(f.keptOwner)!, /已归属/);

  assert.match(why.get(f.shared)!, /多个品牌/);
  assert.match(why.get(f.assessed)!, /历史评估/);
  assert.match(why.get(f.mailed)!, /邮件关系/);
  assert.match(why.get(f.jobbed)!, /任务/);
});

test("纯分类：历史评估表/无品牌/owner 都能拦住（不依赖 DB fixture）", async () => {
  const base = { id: "c1", userId: "u1", companyName: "X", email: "a@boxdemo.test", altEmails: "", stage: "新线索", source: "import", notes: `导入来源：${MARK} 第 2305 行`, sourceUrl: "", ownerCompanyId: "", assessmentId: "", replyIntent: "" };
  const repos = (over: Record<string, unknown>) => ({
    customers: { list: async () => [base] }, customerCompanyLinks: { list: async () => [{ customerId: "c1", companyId: "co1" }] },
    emails: { list: async () => [] }, campaignJobs: { list: async () => [] }, batchMemberships: { list: async () => [] },
    leadAssessments: { list: async () => [] }, ...over,
  }) as never;
  const m = { userId: "u1", companyId: "co1", batchMarker: MARK, targets: [{ id: "c1", sourceRowNo: "2305" }] };
  assert.equal((await classifyWith(repos({}), m as never)).deletable.length, 1);
  const assessed = await classifyWith(repos({ leadAssessments: { list: async () => [{ customerId: "c1" }] } }), m as never);
  assert.match(assessed.keep[0]!.reasons.join("；"), /历史评估/);
  const noBrand = await classifyWith(repos({ customerCompanyLinks: { list: async () => [] } }), m as never);
  assert.match(noBrand.keep[0]!.reasons.join("；"), /没有品牌关联/);
  // 邮件按 altEmails + 展示名解析也能命中
  const mailed = await classifyWith(repos({ emails: { list: async () => [{ id: "m1", to: "Buyer Name <a@boxdemo.test>", from: "x@y.com" }] } }), m as never);
  assert.match(mailed.keep[0]!.reasons.join("；"), /邮件关系/);
});

test("manifest 指纹绑定 sourceRowNo：改原行即失效", async () => {
  const f = await fixture();
  const changed = { ...f.manifest, targets: f.manifest.targets.map((t) => (t.id === f.target ? { ...t, sourceRowNo: "9998" } : t)) };
  assert.notEqual(manifestDigest(changed), f.manifest.manifestSha256);
});

test("双库恢复：源库零写入、幂等、篡改字段中止", async () => {
  const f = await fixture();
  const d = await backupOnly(f, "b1");
  const before = await hashOf(f.u.id);
  await restoreBackup(d, targetUrl, f.u.id, [f.target], f.companyId);
  await restoreBackup(d, targetUrl, f.u.id, [f.target], f.companyId);
  assert.equal(await hashOf(f.u.id), before);
  const tgt = postgres(targetUrl, { max: 1, onnotice: () => {} });
  await tgt`update customers set company_name = 'Tampered' where id = ${f.target}`;
  await assert.rejects(() => restoreBackup(d, targetUrl, f.u.id, [f.target], f.companyId), /恢复冲突/);
  await tgt.end({ timeout: 5 });
});

test("备份校验：空 customers 但同步 hash 也拒", async () => {
  const f = await fixture();
  const d = await backupOnly(f, "b2");
  fs.writeFileSync(path.join(d, "customers.json"), "[]");
  const m = JSON.parse(fs.readFileSync(path.join(d, "backup-manifest.json"), "utf8"));
  m.hashes.customers = { rows: 0, sha256: sha256("[]") };
  fs.writeFileSync(path.join(d, "backup-manifest.json"), JSON.stringify(m));
  assert.throws(() => verifyBackup(d, { userId: f.u.id, ids: [f.target], companyId: f.companyId }), /实际 ID 集/);
});

test("锁：wx 排他；过期证明/端口仍在监听拒绝", async () => {
  const f = await fixture();
  const d = await backupOnly(f, "b3");
  const lockPath = path.join(dir, "lk");
  const first = acquireLock(lockPath, { manifestSha256: f.manifest.manifestSha256!, owner: "a", instanceId: "prod", ttlMs: 60_000 });
  assert.throws(() => acquireLock(lockPath, { manifestSha256: f.manifest.manifestSha256!, owner: "b", instanceId: "prod" }), /EEXIST/);
  first.release();

  const stopped = path.join(dir, "st");
  const proof = path.join(dir, "pf");
  fs.writeFileSync(stopped, JSON.stringify({ checkedAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
  fs.writeFileSync(proof, JSON.stringify({ restoreVerified: true, target: targetUrl, manifestSha256: f.manifest.manifestSha256, backupSha256: backupDigest(verifyBackup(d, { userId: f.u.id, ids: [f.target], companyId: f.companyId })) }));
  const guards = { lockPath, owner: "a", instanceId: "prod", stoppedProof: stopped, restoreProof: proof, backupDir: d };
  await assert.rejects(() => applyCohort(f.u.id, f.manifest, guards, { probe: { portListening: async () => false, processRunning: async () => false } }), /过期/);
  fs.writeFileSync(stopped, JSON.stringify({ checkedAt: new Date().toISOString() }));
  await assert.rejects(() => applyCohort(f.u.id, f.manifest, guards, { probe: { portListening: async () => true, processRunning: async () => false } }), /监听/);
});

test("apply：初检后注入新任务 → 事务内复检整批回滚；正常时只删目标", async () => {
  const f = await fixture();
  const one = { ...f.manifest, targets: [{ id: f.target, sourceRowNo: "2305" }] };
  one.manifestSha256 = manifestDigest(one);
  const d = path.join(dir, "b4");
  await exportBackup(f.u.id, [f.target], d);
  const proof = await proveRestore(d, targetUrl, f.u.id, one.manifestSha256!, [f.target], f.companyId);
  const stopped = path.join(dir, "st4");
  const proofFile = path.join(dir, "pf4");
  fs.writeFileSync(stopped, JSON.stringify({ checkedAt: new Date().toISOString() }));
  fs.writeFileSync(proofFile, JSON.stringify({ ...proof, manifestSha256: one.manifestSha256 }));
  const guards = { lockPath: path.join(dir, "lk4"), owner: "a", instanceId: "prod", stoppedProof: stopped, restoreProof: proofFile, backupDir: d };
  const probe = { portListening: async () => false, processRunning: async () => false };

  await assert.rejects(() => applyCohort(f.u.id, one, guards, {
    probe,
    afterClassify: async () => {
      await f.t.campaignJobs.insert({ id: crypto.randomUUID(), userId: f.u.id, campaignId: "", customerId: f.target, status: "need_contact", score: 0, qualified: false, emailId: "", error: "", createdAt: new Date(), updatedAt: new Date() } as never);
    },
  }), /整批回滚/);
  assert.ok(await f.t.customers.get(f.target), "回滚后目标必须还在");

  for (const j of await f.t.campaignJobs.list({})) if (j.customerId === f.target) await f.t.campaignJobs.remove(j.id);
  const r = await applyCohort(f.u.id, one, guards, { probe });
  assert.equal(r.deleted, 1);
  assert.equal(await f.t.customers.get(f.target), undefined);
  assert.ok(await f.t.customers.get(f.keptStage));
});

test("proveRestore：逐字段对账；篡改非主键字段失败；证明不含凭据", async () => {
  const f = await fixture();
  const d = await backupOnly(f, "b5");
  const proof = await proveRestore(d, targetUrl, f.u.id, f.manifest.manifestSha256!, [f.target], f.companyId);
  assert.equal(proof.target.includes("@"), false, "证明里不能带账号");
  assert.equal(proof.target.startsWith("postgres://127.0.0.1:55648/"), true);
  const tgt = postgres(targetUrl, { max: 1, onnotice: () => {} });
  await tgt`update customers set notes = ${"changed"} where id = ${f.target}`;
  await assert.rejects(() => reconcile(d, targetUrl), /字段不一致/);
  await tgt.end({ timeout: 5 });
});

test("dry-run 回滚且源库 hash 不变", async () => {
  const f = await fixture();
  const before = await hashOf(f.u.id);
  const r = await dryRun(f.u.id, f.manifest);
  assert.equal(r.unchanged, true);
  assert.equal(await hashOf(f.u.id), before);
});

test("校验：重复 ID / 非十进制原行 / 未来停机时间 / 非法 TTL 全部拒绝", async () => {
  const dup = { userId: "u", companyId: "c", batchMarker: "m", targets: [{ id: "a", sourceRowNo: "1" }, { id: "a", sourceRowNo: "2" }] };
  assert.throws(() => manifestDigest(dup as never), /重复 ID/);
  const badRow = { userId: "u", companyId: "c", batchMarker: "m", targets: [{ id: "a", sourceRowNo: "1);--" }] };
  assert.throws(() => manifestDigest(badRow as never), /sourceRowNo 非法/);
  const f = await fixture();
  const d = await backupOnly(f, "b6");
  const proof = JSON.stringify({ restoreVerified: true, target: targetUrl, manifestSha256: f.manifest.manifestSha256, backupSha256: backupDigest(verifyBackup(d, { userId: f.u.id, ids: [f.target], companyId: f.companyId })) });
  const pf = path.join(dir, "pf6"); fs.writeFileSync(pf, proof);
  const st = path.join(dir, "st6");
  const one = { ...f.manifest, targets: [{ id: f.target, sourceRowNo: "2305" }] }; one.manifestSha256 = manifestDigest(one);
  fs.writeFileSync(pf, JSON.stringify({ ...JSON.parse(proof), manifestSha256: one.manifestSha256 }));
  const probe = { portListening: async () => false, processRunning: async () => false };
  fs.writeFileSync(st, JSON.stringify({ checkedAt: "not-a-date" }));
  await assert.rejects(() => applyCohort(f.u.id, one, { lockPath: path.join(dir, "l6"), owner: "a", instanceId: "p", stoppedProof: st, restoreProof: pf, backupDir: d }, { probe }), /无法解析/);
  fs.writeFileSync(st, JSON.stringify({ checkedAt: new Date(Date.now() + 10 * 60_000).toISOString() }));
  await assert.rejects(() => applyCohort(f.u.id, one, { lockPath: path.join(dir, "l6"), owner: "a", instanceId: "p", stoppedProof: st, restoreProof: pf, backupDir: d }, { probe }), /未来/);
  fs.writeFileSync(st, JSON.stringify({ checkedAt: new Date().toISOString() }));
  await assert.rejects(() => applyCohort(f.u.id, one, { lockPath: path.join(dir, "l6"), owner: "a", instanceId: "p", stoppedProof: st, restoreProof: pf, backupDir: d, ttlMs: 0 }, { probe }), /TTL/);
});

test("并发两个 apply：只有一个成功，另一个被锁拒绝；目标只删一次", async () => {
  const f = await fixture();
  const one = { ...f.manifest, targets: [{ id: f.target, sourceRowNo: "2305" }] }; one.manifestSha256 = manifestDigest(one);
  const d = path.join(dir, "b7");
  await exportBackup(f.u.id, [f.target], d);
  const proof = await proveRestore(d, targetUrl, f.u.id, one.manifestSha256!, [f.target], f.companyId);
  const st = path.join(dir, "st7"); const pf = path.join(dir, "pf7");
  fs.writeFileSync(st, JSON.stringify({ checkedAt: new Date().toISOString() }));
  fs.writeFileSync(pf, JSON.stringify({ ...proof, manifestSha256: one.manifestSha256 }));
  const probe = { portListening: async () => false, processRunning: async () => false };
  const mkGuards = () => ({ lockPath: path.join(dir, "lk7"), owner: "a", instanceId: "p", stoppedProof: st, restoreProof: pf, backupDir: d });
  const [r1, r2] = await Promise.allSettled([applyCohort(f.u.id, one, mkGuards(), { probe }), applyCohort(f.u.id, one, mkGuards(), { probe })]);
  const ok = [r1, r2].filter((x) => x.status === "fulfilled");
  assert.equal(ok.length, 1, JSON.stringify([r1, r2]));
  assert.equal(await f.t.customers.get(f.target), undefined);
});

test("按文档顺序（preview/export/dry-run/prove-restore/apply）可连续执行且默认只读", async () => {
  const f = await fixture();
  const one = { ...f.manifest, targets: [{ id: f.target, sourceRowNo: "2305" }] }; one.manifestSha256 = manifestDigest(one);
  const before = await hashOf(f.u.id);
  const v = await classify(f.u.id, one);
  const d = path.join(dir, "b8");
  await exportBackup(f.u.id, v.deletable.map((x) => x.id), d);
  assert.equal(await hashOf(f.u.id), before, "preview/export 必须只读");
  const dry = await dryRun(f.u.id, one);
  assert.equal(dry.unchanged, true);
  const proof = await proveRestore(d, targetUrl, f.u.id, one.manifestSha256!, [f.target], f.companyId);
  const st = path.join(dir, "st8"); const pf = path.join(dir, "pf8");
  fs.writeFileSync(st, JSON.stringify({ checkedAt: new Date().toISOString() }));
  fs.writeFileSync(pf, JSON.stringify({ ...proof, manifestSha256: one.manifestSha256 }));
  const r = await applyCohort(f.u.id, one, { lockPath: path.join(dir, "lk8"), owner: "a", instanceId: "p", stoppedProof: st, restoreProof: pf, backupDir: d }, { probe: { portListening: async () => false, processRunning: async () => false } });
  assert.equal(r.deleted, 1);
});
