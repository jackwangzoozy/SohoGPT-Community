/**
 * 广交会旧批次（task3）离线维护：preview / export / dry-run / apply / restore / prove-restore / lock / unlock。
 *
 * 安全边界：
 *  - 默认只读；apply 自己排他获取维护锁（wx），校验过期/owner/实例停机（端口+进程探针），
 *    并在一个事务里对每个目标加行锁后按**完整分类口径**复检，任一条失败整批回滚。
 *  - restore/prove-restore 只接受 postgres/postgresql + loopback + 55648 + douhe_test*，连的是该 URL 本身。
 *  - 不记录任何凭据：证明里只写去掉 userinfo 的实例标识；不打印行内容。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import postgres from "postgres";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../lib/db/schema";
import { deleteCustomerInTx } from "../lib/customers";
import { tenant } from "../lib/tenancy";
import { db } from "../lib/db";

export type CohortTarget = { id: string; sourceRowNo?: string };
export type CohortManifest = { userId: string; companyId: string; batchMarker: string; targets: CohortTarget[]; manifestSha256?: string };

export const sha256 = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");

/** 指纹绑定全部约束字段（含 sourceRowNo），只按 id 排，字段顺序固定 */
/** 清单校验：ID 不得重复；原行号只接受十进制 */
export function validateManifest(m: CohortManifest) {
  const ids = m.targets.map((t) => t.id);
  if (new Set(ids).size !== ids.length) throw new Error("manifest 有重复 ID");
  for (const t of m.targets) if (t.sourceRowNo !== undefined && !/^\d{1,7}$/.test(String(t.sourceRowNo))) throw new Error(`sourceRowNo 非法：${t.sourceRowNo}`);
  if (!m.userId || !m.companyId || !m.batchMarker) throw new Error("manifest 缺少 user/company/batchMarker");
  return m;
}

export const manifestDigest = (m: Omit<CohortManifest, "manifestSha256">) =>
  sha256(JSON.stringify({
    userId: m.userId, companyId: m.companyId, batchMarker: m.batchMarker,
    targets: validateManifest(m as CohortManifest).targets.map((t) => [t.id, t.sourceRowNo || ""]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  }));

const sortById = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
const stableJson = (rows: unknown[]) => JSON.stringify(sortById(rows as { id: string }[]));

export const REQUIRED_TABLES = ["users", "companies", "customers", "customerEvents", "leadSources", "leadResearches", "leadAssessments", "customerCompanyLinks", "campaignJobs", "batchMemberships"] as const;
export type TableName = (typeof REQUIRED_TABLES)[number];

/** 严格解析地址：支持 `Name <a@b>`、分号/逗号/JSON 数组；不按空格切显示名 */
export function addresses(v: unknown): string[] {
  const out: string[] = [];
  const scan = (s: string) => {
    const re = /<([^<>\s]+@[^<>\s]+)>|([^\s,;<>"]+@[^\s,;<>"]+)/g;
    for (const m of s.matchAll(re)) out.push((m[1] || m[2] || "").toLowerCase());
  };
  if (Array.isArray(v)) v.forEach((x) => scan(String(x)));
  else {
    const s = String(v ?? "").trim();
    if (!s) return out;
    if (s.startsWith("[")) { try { (JSON.parse(s) as string[]).forEach((x) => scan(String(x))); return out; } catch { /* 继续按文本扫 */ } }
    scan(s);
  }
  return [...new Set(out.filter((x) => x.includes("@")))];
}

type CustomerRow = {
  id: string; userId: string; companyName: string; email: string; altEmails?: string; stage: string; source: string;
  notes: string; sourceUrl: string; ownerCompanyId?: string; assessmentId?: string; replyIntent?: string;
};
type Repos = {
  customers: { list: (o?: unknown) => Promise<CustomerRow[]> };
  customerCompanyLinks: { list: (o?: unknown) => Promise<{ customerId: string; companyId: string; userId?: string }[]> };
  emails: { list: (o?: unknown) => Promise<{ id: string; to: string; from?: string }[]> };
  campaignJobs: { list: (o?: unknown) => Promise<{ customerId: string }[]> };
  leadAssessments: { list: (o?: unknown) => Promise<{ customerId: string }[]> };
  batchMemberships: { list: (o?: unknown) => Promise<{ customerId: string }[]> };
};

type Keep = { id: string; name: string; reasons: string[] };

/** 分类（事务内外共用同一份口径） */
export async function classifyWith(r: Repos, manifest: CohortManifest) {
  const [customers, links, mails, jobs, assessments, memberships] = await Promise.all([
    r.customers.list(), r.customerCompanyLinks.list(), r.emails.list(), r.campaignJobs.list(), r.leadAssessments.list(), r.batchMemberships.list(),
  ]);
  const byId = new Map(customers.map((c) => [c.id, c]));
  const linksBy = new Map<string, Set<string>>();
  for (const l of links) {
    if (!linksBy.has(l.customerId)) linksBy.set(l.customerId, new Set());
    linksBy.get(l.customerId)!.add(l.companyId);
  }
  const mailByAddr = new Map<string, number>();
  for (const m of mails) for (const a of [...addresses(m.to), ...addresses(m.from)]) mailByAddr.set(a, (mailByAddr.get(a) || 0) + 1);
  const count = new Map<string, number>();
  for (const j of jobs) count.set(j.customerId, (count.get(j.customerId) || 0) + 1);
  const assess = new Map<string, number>();
  for (const a of assessments) assess.set(a.customerId, (assess.get(a.customerId) || 0) + 1);
  const member = new Map<string, number>();
  for (const x of memberships) member.set(x.customerId, (member.get(x.customerId) || 0) + 1);

  const deletable: CohortTarget[] = [];
  const keep: Keep[] = [];
  const unknown: Keep[] = [];
  for (const target of manifest.targets) {
    const c = byId.get(target.id);
    if (!c) { unknown.push({ id: target.id, name: "", reasons: ["客户不存在"] }); continue; }
    const reasons: string[] = [];
    if (c.userId !== manifest.userId) reasons.push("不属于该用户");
    if (c.stage !== "新线索") reasons.push(`阶段=${c.stage}`);
    if (c.source !== "import") reasons.push(`来源=${c.source}`);
    const evidence = `${c.notes || ""} ${c.sourceUrl || ""}`;
    const byBatch = Boolean(manifest.batchMarker) && evidence.includes(manifest.batchMarker);
    const byRow = Boolean(target.sourceRowNo) && new RegExp(`第\\s*${target.sourceRowNo}\\s*行`).test(evidence);
    if (!byBatch || !byRow) reasons.push("来源批次/原行不能同时确证");
    const brands = [...(linksBy.get(c.id) || [])];
    if (brands.length === 0) reasons.push("没有品牌关联");
    if (brands.length > 1) reasons.push("关联多个品牌");
    if (brands.length === 1 && brands[0] !== manifest.companyId) reasons.push("属于其它品牌");
    if (c.ownerCompanyId) reasons.push("已归属其它公司");
    if (c.assessmentId) reasons.push("客户上有评分");
    if ((assess.get(c.id) || 0) > 0) reasons.push("有历史评估记录");
    if (c.replyIntent) reasons.push("已回复");
    const hits = [c.email, ...addresses(c.altEmails)].reduce((n, a) => n + (mailByAddr.get(String(a).toLowerCase()) || 0), 0);
    if (hits) reasons.push(`有邮件关系(${hits})`);
    if ((count.get(c.id) || 0) > 0) reasons.push("仍在任务中");
    if ((member.get(c.id) || 0) > 0) reasons.push("有批次成员记录");
    if (reasons.length) keep.push({ id: target.id, name: c.companyName, reasons });
    else deletable.push(target);
  }
  return { deletable, keep, unknown };
}

export const classify = (userId: string, manifest: CohortManifest) => classifyWith(tenant(userId) as unknown as Repos, manifest);

export async function exportBackup(userId: string, ids: string[], dir: string) {
  const t = tenant(userId);
  const set = new Set(ids);
  const [users, companies, customers, events, sources, researches, assessments, links, jobs, memberships, mails] = await Promise.all([
    db.select().from(schema.users).where(eq(schema.users.id, userId)),
    t.companies.list({}), t.customers.list({}), t.customerEvents.list({}), t.leadSources.list({}), t.leadResearches.list({}),
    t.leadAssessments.list({}), t.customerCompanyLinks.list({}), t.campaignJobs.list({}), t.batchMemberships.list({}), t.emails.list({}),
  ]);
  const targets = customers.filter((x) => set.has(x.id));
  const brandIds = new Set(links.filter((l) => l.customerId && set.has(l.customerId)).map((l) => l.companyId));
  const mail = mails.filter((m) => {
    const addrs = new Set([...addresses(m.to), ...addresses((m as { from?: string }).from)]);
    return targets.some((c) => [c.email, ...addresses(c.altEmails)].some((a) => addrs.has(String(a).toLowerCase())));
  });
  const data: Record<TableName | "emails", unknown[]> = {
    users,
    companies: companies.filter((c) => brandIds.has(c.id)),
    customers: targets,
    customerEvents: events.filter((x) => set.has(x.customerId)),
    leadSources: sources.filter((x) => set.has(x.customerId)),
    leadResearches: researches.filter((x) => set.has(x.customerId)),
    leadAssessments: assessments.filter((x) => set.has(x.customerId)),
    customerCompanyLinks: links.filter((x) => set.has(x.customerId)),
    campaignJobs: jobs.filter((x) => set.has(x.customerId)),
    batchMemberships: memberships.filter((x) => set.has(x.customerId)),
    emails: mail,
  };
  fs.mkdirSync(dir, { recursive: true });
  const hashes: Record<string, { rows: number; sha256: string }> = {};
  for (const [name, rows] of Object.entries(data)) {
    const text = stableJson(rows);
    fs.writeFileSync(path.join(dir, `${name}.json`), text);
    hashes[name] = { rows: rows.length, sha256: sha256(text) };
  }
  const manifest = { userId, ids: [...ids].sort(), hashes, exportedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, "backup-manifest.json"), JSON.stringify(manifest, null, 1));
  return manifest;
}

type BackupManifest = { userId: string; ids: string[]; hashes: Record<string, { rows: number; sha256: string }> };

/** 严格校验：表集/行数/哈希/重复/实际 customers ID 集/租户与品牌关系 */
export function verifyBackup(dir: string, expect: { userId: string; ids: string[]; companyId: string }) {
  const file = path.join(dir, "backup-manifest.json");
  if (!fs.existsSync(file)) throw new Error("缺少 backup-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as BackupManifest;
  const need = [...REQUIRED_TABLES, "emails"].sort();
  const got = Object.keys(manifest.hashes).sort();
  if (JSON.stringify(need) !== JSON.stringify(got)) throw new Error("备份表集不符");
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8")) as Record<string, unknown>[];
  if (expect.userId !== manifest.userId) throw new Error("备份用户与本次维护不一致");
  for (const name of need) {
    const meta = manifest.hashes[name];
    const rows = read(name);
    if (rows.length !== meta.rows) throw new Error(`备份行数不符：${name}`);
    if (new Set(rows.map((r) => String(r.id))).size !== rows.length) throw new Error(`备份重复主键：${name}`);
    if (sha256(stableJson(rows)) !== meta.sha256) throw new Error(`备份哈希不符：${name}`);
  }
  const ids = manifest.ids.map(String).sort();
  if (JSON.stringify(ids) !== JSON.stringify([...expect.ids].map(String).sort())) throw new Error("备份 ID 集与 manifest 不一致");
  const customers = read("customers");
  const actual = customers.map((c) => String(c.id)).sort();
  if (JSON.stringify(actual) !== JSON.stringify(ids)) throw new Error("customers.json 实际 ID 集与清单不一致");
  for (const c of customers) if (String(c.userId) !== expect.userId) throw new Error("客户行不属于该租户");
  const users = read("users");
  if (users.length !== 1 || String(users[0]!.id) !== expect.userId) throw new Error("users 备份必须只有目标用户");
  const companies = read("companies");
  const brandIds = new Set(companies.map((c) => String(c.id)));
  if (!brandIds.has(expect.companyId)) throw new Error("companies 备份缺目标品牌");
  for (const l of read("customerCompanyLinks")) {
    if (!ids.includes(String(l.customerId))) throw new Error("品牌关系指向备份外客户");
    if (!brandIds.has(String(l.companyId))) throw new Error("品牌关系指向备份外品牌");
  }
  for (const name of ["customerEvents", "leadSources", "leadResearches", "leadAssessments", "campaignJobs", "batchMemberships"] as const) {
    for (const row of read(name)) {
      if (!ids.includes(String(row.customerId))) throw new Error(`${name} 有孤儿行`);
      if (row.userId && String(row.userId) !== expect.userId) throw new Error(`${name} 混入其它租户`);
    }
  }
  return manifest;
}

export async function dryRun(userId: string, manifest: CohortManifest) {
  const verdict = await classify(userId, manifest);
  const before = await snapshotHash(userId);
  let deleted = 0;
  const ROLLBACK = new Error("__dry_run_rollback__");
  try {
    await tenant(userId).atomic(async (s) => {
      for (const target of verdict.deletable) if (await deleteCustomerInTx(s, target.id)) deleted += 1;
      throw ROLLBACK;
    });
  } catch (e) { if (e !== ROLLBACK) throw e; }
  const after = await snapshotHash(userId);
  return { wouldDelete: deleted, keep: verdict.keep.length, unchanged: before === after, before, after };
}

/** 维护锁：wx 排他创建；释放前校验 owner+manifest */
export function acquireLock(lockPath: string, meta: { manifestSha256: string; owner: string; instanceId: string; ttlMs?: number }) {
  const body = { ...meta, acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + (meta.ttlMs ?? 30 * 60_000)).toISOString() };
  const fd = fs.openSync(lockPath, "wx");
  fs.writeSync(fd, JSON.stringify(body, null, 1));
  fs.closeSync(fd);
  return {
    body,
    release: () => {
      try {
        const cur = JSON.parse(fs.readFileSync(lockPath, "utf8")) as typeof body;
        if (cur.owner === meta.owner && cur.manifestSha256 === meta.manifestSha256) fs.unlinkSync(lockPath);
      } catch { /* 已被释放 */ }
    },
  };
}

export type Probe = { portListening: () => Promise<boolean>; processRunning: () => Promise<boolean> };

/** 默认探针：3000 端口是否仍监听；pid 文件存在则查进程（不会主动停任何东西） */
export const defaultProbe: Probe = {
  portListening: () => new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: 3000 });
    const done = (v: boolean) => { socket.destroy(); resolve(v); };
    socket.setTimeout(800, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  }),
  processRunning: async () => {
    const dir = process.env.MAINTENANCE_PID_DIR || "";
    if (!dir) return true;
    if (!fs.existsSync(dir)) return true; // 无法证明已停止 → 按未停止处理（fail-closed）
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".pid"));
    if (!files.length) return true;
    const alive = (pid: number) => { if (!Number.isFinite(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { pid?: number; runnerPid?: number };
        if (alive(Number(raw.pid)) || alive(Number(raw.runnerPid))) return true;
      } catch { return true; } // 解析失败也不能当作已停止
    }
    return false;
  },
};

export type ApplyDeps = { probe?: Probe; afterClassify?: () => Promise<void> };

export async function applyCohort(
  userId: string,
  manifest: CohortManifest,
  guards: { lockPath: string; owner: string; instanceId: string; stoppedProof: string; restoreProof: string; backupDir: string; ttlMs?: number },
  deps: ApplyDeps = {},
) {
  if (!manifest.manifestSha256 || manifest.manifestSha256 !== manifestDigest(manifest)) throw new Error("manifest 哈希不符");
  if (guards.ttlMs !== undefined && (!Number.isFinite(guards.ttlMs) || guards.ttlMs <= 0)) throw new Error("锁 TTL 非法");
  const stopped = JSON.parse(fs.readFileSync(guards.stoppedProof, "utf8")) as { checkedAt?: string };
  const at = Date.parse(String(stopped.checkedAt || ""));
  if (!Number.isFinite(at)) throw new Error("停机证明时间无法解析");
  if (at > Date.now() + 60_000) throw new Error("停机证明时间在未来");
  if (Date.now() - at > 120_000) throw new Error("停机证明过期（>2 分钟）");
  const probe = deps.probe ?? defaultProbe;
  if (await probe.portListening()) throw new Error("实例仍在监听 3000 端口");
  if (await probe.processRunning()) throw new Error("实例进程仍在运行");

  const proof = JSON.parse(fs.readFileSync(guards.restoreProof, "utf8")) as { restoreVerified?: boolean; backupSha256?: string; target?: string; manifestSha256?: string };
  if (proof.restoreVerified !== true) throw new Error("缺少隔离恢复演练");
  if (proof.manifestSha256 !== manifest.manifestSha256) throw new Error("恢复证明不是本次 manifest");
  if (!proof.target || !isIsolated(proof.target)) throw new Error("恢复证明目标不是隔离库");
  const backup = verifyBackup(guards.backupDir, { userId, ids: manifest.targets.map((t) => t.id), companyId: manifest.companyId });
  if (!proof.backupSha256 || proof.backupSha256 !== backupDigest(backup)) throw new Error("恢复证明与本次备份不符");

  const verdict = await classify(userId, manifest);
  if (verdict.keep.length || verdict.unknown.length) throw new Error(`仍有 ${verdict.keep.length} 条需保留、${verdict.unknown.length} 条未知；拒绝批量删除`);
  await deps.afterClassify?.();

  const lock = acquireLock(guards.lockPath, { manifestSha256: manifest.manifestSha256, owner: guards.owner, instanceId: guards.instanceId, ttlMs: guards.ttlMs });
  try {
    return await tenant(userId).atomic(async (s, tx) => {
      // 先按稳定 ID 顺序锁住全部目标，再在锁内跑完整分类：避免「初检后/锁前」窗口
      for (const id of manifest.targets.map((t) => t.id).sort()) {
        await tx.execute(sql`select id from customers where id = ${id} for update`);
      }
      const inside = await classifyWith(s as unknown as Repos, manifest);
      if (inside.keep.length || inside.unknown.length) throw new Error("事务内复检发现新增关系，整批回滚");
      let deleted = 0;
      for (const target of inside.deletable) {
        if (await deleteCustomerInTx(s, target.id)) deleted += 1;
      }
      if (deleted !== inside.deletable.length) throw new Error("删除数量与复检不一致，整批回滚");
      return { deleted };
    });
  } finally {
    lock.release();
  }
}

export const backupDigest = (m: { hashes: Record<string, { rows: number; sha256: string }> }) =>
  sha256(JSON.stringify(Object.keys(m.hashes).sort().map((k) => [k, m.hashes[k].rows, m.hashes[k].sha256])));

async function snapshotHash(userId: string) {
  const t = tenant(userId);
  const [c, e, s, r, a, l, j, b] = await Promise.all([
    t.customers.list({}), t.customerEvents.list({}), t.leadSources.list({}), t.leadResearches.list({}), t.leadAssessments.list({}), t.customerCompanyLinks.list({}), t.campaignJobs.list({}), t.batchMemberships.list({}),
  ]);
  return sha256(JSON.stringify({ c, e, s, r, a, l, j, b }));
}

export function isIsolated(url: string) {
  try {
    const u = new URL(url);
    if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return false;
    const host = u.hostname;
    const dbname = decodeURIComponent(u.pathname.replace(/^\//, ""));
    return (host === "127.0.0.1" || host === "localhost") && u.port === "55648" && /^douhe_test/.test(dbname);
  } catch { return false; }
}
export function assertIsolatedTarget(url: string) {
  if (!isIsolated(url)) throw new Error("restore 只允许 postgres/postgresql + 127.0.0.1|localhost + 55648 + douhe_test*");
  return url;
}
/** 证明/日志里只保留无凭据标识 */
export const instanceLabel = (url: string) => { const u = new URL(url); return `${u.protocol}//${u.hostname}:${u.port}${u.pathname}`; };

function openTarget(url: string) {
  const client = postgres(url, { max: 2, onnotice: () => {} });
  return { db: drizzle(client, { schema }), close: () => client.end({ timeout: 5 }) };
}

const normValue = (v: unknown): unknown => {
  if (v instanceof Date) return v.toISOString();
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
  return v;
};
const rowKey = (r: Record<string, unknown>) => JSON.stringify(Object.keys(r).sort().map((k) => [k, normValue(r[k])]));

export async function restoreBackup(dir: string, targetUrl: string, userId: string, ids: string[], companyId: string) {
  assertIsolatedTarget(targetUrl);
  const manifest = verifyBackup(dir, { userId, ids, companyId });
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8")) as Record<string, unknown>[];
  const revive = (rows: Record<string, unknown>[]) => rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) out[k] = typeof v === "string" && /At$/.test(k) ? new Date(v) : v;
    return out;
  });
  const target = openTarget(targetUrl);
  try {
    await target.db.transaction(async (tx) => {
      const tables: [TableName, unknown][] = [
        ["users", schema.users], ["companies", schema.companies], ["customers", schema.customers], ["customerEvents", schema.customerEvents],
        ["leadSources", schema.leadSources], ["leadResearches", schema.leadResearches], ["leadAssessments", schema.leadAssessments],
        ["customerCompanyLinks", schema.customerCompanyLinks], ["campaignJobs", schema.campaignJobs], ["batchMemberships", schema.batchMemberships],
      ];
      for (const [name, table] of tables) {
        for (const row of revive(read(name))) {
          const existing = await (tx as never as { select: () => { from: (t: unknown) => { where: (w: unknown) => Promise<Record<string, unknown>[]> } } })
            .select().from(table).where(eq((table as { id: never }).id, row.id as never));
          if (!existing.length) {
            await (tx as never as { insert: (t: unknown) => { values: (v: unknown) => Promise<unknown> } }).insert(table).values(row);
            continue;
          }
          if (rowKey(existing[0]!) !== rowKey(row)) throw new Error(`恢复冲突：${name} 行内容不一致，已中止`);
        }
      }
    });
  } finally { await target.close(); }
  return manifest;
}

/** 目标库与备份逐行比对（非主键字段也一致，日期/键序规范化） */
export async function reconcile(dir: string, targetUrl: string) {
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8")) as Record<string, unknown>[];
  const target = openTarget(targetUrl);
  try {
    for (const name of REQUIRED_TABLES) {
      const rows = read(name);
      if (!rows.length) continue;
      const table = (schema as unknown as Record<string, { id: never }>)[name];
      const got = await (target.db as never as { select: () => { from: (t: unknown) => { where: (w: unknown) => Promise<Record<string, unknown>[]> } } })
        .select().from(table).where(inArray(table.id, rows.map((r) => String(r.id)) as never));
      const byId = new Map(got.map((r) => [String(r.id), r]));
      for (const row of rows) {
        const hit = byId.get(String(row.id));
        if (!hit) throw new Error(`对账缺行：${name}`);
        if (rowKey(hit) !== rowKey(row)) throw new Error(`对账字段不一致：${name}`);
      }
    }
  } finally { await target.close(); }
}

export async function proveRestore(dir: string, targetUrl: string, userId: string, manifestSha256: string, ids: string[], companyId: string) {
  assertIsolatedTarget(targetUrl);
  const backup = verifyBackup(dir, { userId, ids, companyId });
  await restoreBackup(dir, targetUrl, userId, ids, companyId);
  await reconcile(dir, targetUrl);
  // 证明只含无凭据的实例标识
  return { restoreVerified: true as const, target: instanceLabel(targetUrl), manifestSha256, backupSha256: backupDigest(backup), verifiedAt: new Date().toISOString() };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith("canton-cohort-maintenance.ts");
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (k: string) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : ""; };
  const load = (p: string) => JSON.parse(fs.readFileSync(p, "utf8")) as CohortManifest;
  (async () => {
    if (cmd === "preview") { const m = load(arg("--manifest")); const v = await classify(m.userId, m); console.log(JSON.stringify({ deletable: v.deletable.length, keep: v.keep.length, keepDetail: v.keep.slice(0, 50) }, null, 1)); }
    else if (cmd === "export") { const m = load(arg("--manifest")); const v = await classify(m.userId, m); console.log(JSON.stringify(await exportBackup(m.userId, v.deletable.map((x) => x.id), arg("--out")), null, 1)); }
    else if (cmd === "dry-run") { const m = load(arg("--manifest")); console.log(JSON.stringify(await dryRun(m.userId, m), null, 1)); }
    else if (cmd === "lock") {
      const m = load(arg("--manifest"));
      const l = acquireLock(arg("--lock"), { manifestSha256: m.manifestSha256 || "", owner: arg("--owner"), instanceId: arg("--instance"), ttlMs: Number(arg("--ttl-ms") || 1800_000) });
      console.log(JSON.stringify({ locked: true, expiresAt: l.body.expiresAt }, null, 1));
    }
    else if (cmd === "unlock") {
      const raw = JSON.parse(fs.readFileSync(arg("--lock"), "utf8")) as { owner?: string };
      if (raw.owner !== arg("--owner")) throw new Error("owner 不匹配，拒绝释放");
      fs.unlinkSync(arg("--lock"));
      console.log(JSON.stringify({ released: true }));
    }
    else if (cmd === "apply") {
      const m = load(arg("--manifest"));
      console.log(JSON.stringify(await applyCohort(m.userId, m, {
        lockPath: arg("--lock"), owner: arg("--owner"), instanceId: arg("--instance"),
        stoppedProof: arg("--stopped"), restoreProof: arg("--restore-proof"), backupDir: arg("--backup"),
      }), null, 1));
    }
    else if (cmd === "restore") {
      const m = load(arg("--manifest"));
      console.log(JSON.stringify(await restoreBackup(arg("--backup"), arg("--target"), m.userId, m.targets.map((t) => t.id), m.companyId), null, 1));
    }
    else if (cmd === "prove-restore") {
      const m = load(arg("--manifest"));
      console.log(JSON.stringify(await proveRestore(arg("--backup"), arg("--target"), m.userId, m.manifestSha256 || "", m.targets.map((t) => t.id), m.companyId), null, 1));
    }
    else console.log("用法：preview|export|dry-run|lock|unlock|apply|restore|prove-restore --manifest <json> ...（见 docs/canton-cohort-maintenance.md）");
  })().catch((e) => { console.error("失败：", e.message); process.exitCode = 1; });
}
