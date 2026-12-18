/**
 * 广交会导入适配器永久回归（用脱敏小 fixture，不依赖客户真实清单/绝对路径）。
 * 真实 188/210 由独立验收输入跑 preview。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, createTestBrand, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { insertCustomerEntry } from "../lib/customer-entry";
import { checkRow, importBatch, loadManifest, previewManifest } from "../scripts/canton-import-batch";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "canton-manifest.sample.json");
const BATCH = "canton-test-p1";
const OPTS = { apply: true, sourceFile: "第1批100家.xlsx", sourceSha256: "xlsx-sha", manifestSha256: "manifest-sha", sheetName: "sheet1.json" };

before(setupDb);
after(teardownDb);

test("逐行验收：低相关度/无有效邮箱/空切入点都拒绝并给原因", () => {
  const m = loadManifest(FIXTURE);
  const p = previewManifest(m);
  assert.equal(p.companies, 4);
  assert.equal(p.accepted, 2);
  assert.equal(p.rejected.length, 2);
  assert.match(p.rejected.map((r) => r.reason).join("|"), /相关度=低/);
  assert.match(p.rejected.map((r) => r.reason).join("|"), /没有语法有效邮箱/);
  assert.equal(checkRow({ relevance: "中", emails: ["a@b.test"], cutpoint: "x", platformId: "p" }).ok, true);
});

test("导入：新增计数来自逐行结果，成员带切入点/候选邮箱/来源元数据", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const m = loadManifest(FIXTURE);
  const r = await importBatch(user.id, companyId, BATCH, m.task4.batches[0]!.rows, OPTS);
  assert.equal(r.added, 2);
  assert.equal(r.invalid, 2);
  assert.equal(r.membershipsAdded, 2);

  const members = await t.batchMemberships.list();
  assert.equal(members.length, 2);
  const acme = members.find((x) => x.platformId === "P1")!;
  assert.deepEqual(JSON.parse(acme.emailCandidates), ["a@acme.test", "b@acme.test"]);
  assert.equal(acme.relevance, "中");
  assert.equal(acme.sourceFile, "第1批100家.xlsx");
  assert.ok(acme.cutpoint.includes("零售连锁"));
  const meta = JSON.parse(acme.sourceMeta) as Record<string, string>;
  assert.equal(meta.sourceXlsxSha256, "xlsx-sha");
  assert.equal(meta.manifestSha256, "manifest-sha");
  assert.equal(meta.actualWorksheetRow, "5");
  assert.equal(meta.derivedSheetFile, "sheet1.json");
});

test("重跑幂等：0 新增、0 新成员，回执逐行可对账", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = loadManifest(FIXTURE).task4.batches[0]!.rows;
  const first = await importBatch(user.id, companyId, BATCH, rows, OPTS);
  const second = await importBatch(user.id, companyId, BATCH, rows, OPTS);
  assert.equal(first.added, 2);
  assert.equal(second.added, 0);
  assert.equal(second.duplicate, 2);
  assert.equal(second.membershipsAdded, 0);
  assert.equal(second.membershipsExisting, 2);
  assert.equal((await t.batchMemberships.list()).length, 2);
  assert.equal((await t.customers.list()).length, 2);
});

test("已有客户在别的品牌：正式口径识别为 duplicate 并真正建立关联", async () => {
  const user = await createUser();
  const brandA = await createTestBrand(user);
  const brandB = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = loadManifest(FIXTURE).task4.batches[0]!.rows.slice(0, 1);
  // 先在 A 品牌建好这位客户（业务函数）
  await insertCustomerEntry(t, { companyName: "Acme Pet Supply", contactName: "Ann", email: "a@acme.test", website: "https://acme.test", phone: "", country: "United States", notes: "原有" }, "manual", brandA);
  const r = await importBatch(user.id, brandB, BATCH, rows, OPTS);
  assert.equal(r.added, 0);
  assert.equal(r.duplicate, 1);
  const links = await t.customerCompanyLinks.list({ where: eq(schema.customerCompanyLinks.companyId, brandB) });
  assert.equal(links.length, 1, "必须真的建立 B 品牌关联");
  const members = await t.batchMemberships.list();
  assert.equal(members.length, 1, "关联同一家，不重复建客户");
});

test("去重口径：同官网域名 / 同国家同名 / 候选邮箱命中都算已有", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = loadManifest(FIXTURE).task4.batches[0]!.rows;
  await importBatch(user.id, companyId, BATCH, rows, OPTS);
  // 换平台ID但同域名/同名/同邮箱，再来一次
  const again = await importBatch(user.id, companyId, "another-batch", rows, OPTS);
  assert.equal(again.added, 0);
  assert.equal((await t.customers.list()).length, 2);
});

test("dry-run 不写库", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = loadManifest(FIXTURE).task4.batches[0]!.rows;
  const r = await importBatch(user.id, companyId, BATCH, rows, { ...OPTS, apply: false });
  assert.equal(r.added, 0);
  assert.equal((await t.customers.list()).length, 0);
  assert.equal((await t.batchMemberships.list()).length, 0);
});

test("manifest 哈希绑定：不符直接拒绝", () => {
  assert.throws(() => loadManifest(FIXTURE, "deadbeef"), /哈希不符/);
});

test("并发导入两路：用户行锁下仍是一家公司一个成员", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = loadManifest(FIXTURE).task4.batches[0]!.rows;
  const [a, b] = await Promise.all([
    importBatch(user.id, companyId, BATCH, rows, OPTS),
    importBatch(user.id, companyId, BATCH, rows, OPTS),
  ]);
  assert.equal((await t.customers.list()).length, 2, "不能重复建客户");
  assert.equal((await t.batchMemberships.list()).length, 2, "一家一个成员");
  assert.equal(a.added + b.added, 2, "新增只发生在一边");
});

test("成员写失败：客户/品牌关联/成员整体回滚", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = loadManifest(FIXTURE).task4.batches[0]!.rows;
  // 空 batchId 违反 batch_memberships 的 CHECK → 成员插入失败 → 整个导入事务回滚
  await assert.rejects(() => importBatch(user.id, companyId, "", rows, { ...OPTS, apply: true }));
  assert.equal((await t.customers.list()).length, 0, "客户不能留下");
  assert.equal((await t.customerCompanyLinks.list()).length, 0, "关联不能留下");
  assert.equal((await t.batchMemberships.list()).length, 0, "成员不能留下");
});

test("r36 合并：同域名两源行归一成员，候选邮箱/来源/切入点全保留且可重跑", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = [
    { platformId: "p1", name: "Palace Hotel Supply", website: "https://client060.test", emails: ["buyer1@client060.test"], country: "US", sourceRowNo: "10", cutpoint: "切入A", relevance: "中" },
    { platformId: "p2", name: "Palace Hotel Supply", website: "https://client060.test", emails: ["buyer2@client060.test"], country: "US", sourceRowNo: "11", cutpoint: "切入B", relevance: "中" },
  ] as never[];
  const r1 = await importBatch(user.id, companyId, BATCH, rows, OPTS);
  assert.equal(r1.rows.length, 2);
  const members = await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, BATCH) });
  assert.equal(members.length, 1);
  const candidates = JSON.parse(members[0]!.emailCandidates) as string[];
  assert.deepEqual([...candidates].sort(), ["buyer1@client060.test", "buyer2@client060.test"]);
  const sources = (JSON.parse(members[0]!.sourceMeta) as { sources?: unknown[] }).sources ?? [];
  assert.equal(sources.length, 2);
  const r2 = await importBatch(user.id, companyId, BATCH, rows, OPTS);
  assert.equal(r2.added, 0);
  assert.equal((await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, BATCH) })).length, 1);
});

test("r38 幂等：同 payload 连跑 3 次，候选/来源/cutpoint 完全不变且无嵌套", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = [
    { platformId: "p1", name: "Palace Hotel Supply", website: "https://client060.test", emails: ["buyer1@client060.test"], country: "US", sourceRowNo: "10", cutpoint: "切入A", relevance: "中" },
    { platformId: "p2", name: "Palace Hotel Supply", website: "https://client060.test", emails: ["buyer2@client060.test"], country: "US", sourceRowNo: "11", cutpoint: "切入B", relevance: "中" },
  ] as never[];
  const snap = async () => {
    const list = await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, BATCH) });
    const m = list[0]!;
    const meta = JSON.parse(m.sourceMeta) as { sources?: unknown[] };
    return { emails: JSON.parse(m.emailCandidates) as string[], cutpoint: m.cutpoint, sources: (meta.sources ?? []) as Record<string, unknown>[], customers: (await t.customers.list({})).length };
  };
  await importBatch(user.id, companyId, BATCH, rows, OPTS);
  const first = await snap();
  assert.equal(first.sources.length, 2);
  assert.equal(first.emails.length, 2);
  for (let i = 0; i < 2; i++) await importBatch(user.id, companyId, BATCH, rows, OPTS);
  const again = await snap();
  assert.deepEqual(again.emails, first.emails);
  assert.deepEqual(again.sources, first.sources);
  assert.equal(again.cutpoint, first.cutpoint);
  assert.equal(again.customers, first.customers);
  for (const s of again.sources) assert.equal("sources" in s, false, "来源条目不得内嵌聚合 sources");
});

test("r38 占位符邮箱：正式 invalid 保留逐行回执（platformId/sourceRow/原因），只建 1 个客户", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const rows = [
    { platformId: "ok1", name: "Good Co", website: "https://client035.test", emails: ["buyer1@client035.test"], country: "US", sourceRowNo: "1", cutpoint: "切入G", relevance: "中" },
    { platformId: "4af84da33bd940138e4b031def581aee", name: "Placeholder Co", website: "", emails: ["yourname@palace-hotel.test"], country: "US", sourceRowNo: "279", cutpoint: "切入P", relevance: "中" },
  ] as never[];
  const r = await importBatch(user.id, companyId, BATCH, rows, OPTS);
  assert.equal(r.rows.length, 2);
  assert.equal(r.invalid, 1);
  const bad = r.rows.find((x) => x.status === "invalid")!;
  assert.equal(bad.platformId, "4af84da33bd940138e4b031def581aee");
  assert.equal(bad.sourceRow, "279");
  assert.match(String(bad.reason), /占位符|模板/);
  assert.equal((await t.customers.list({})).length, 1);
  assert.equal((await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, BATCH) })).length, 1);
});

test("NOVA LIBRE 真实形状：mail@ 通用信箱必须能导入（1 客户 + 品牌 + 成员，切入点与未验证来源保留）", async () => {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  const row = {
    platformId: "4af84da33bd940138e4b031def581aee",
    name: "NOVA LIBRE,S.A.",
    sourceRowNo: "279",
    relevance: "中",
    emails: ["mail@client055.test"],
    cutpoint: "巴拿马零售与分销渠道，适合先寄样确认包装与起订量",
    country: "Panama",
    website: "https://client055.test",
    contactName: "",
    sourceFile: "sheet1.json",
  };
  const first = await importBatch(user.id, companyId, "r43-batch", [row], OPTS);
  assert.equal(first.added, 1, "mail@ 不能再被判占位符");
  assert.equal(first.invalid, 0);

  const customers = await t.customers.list();
  assert.equal(customers.length, 1);
  assert.equal(customers[0]!.email, "mail@client055.test");
  const links = await t.customerCompanyLinks.list({ where: eq(schema.customerCompanyLinks.companyId, companyId) });
  assert.equal(links.length, 1);
  const members = await t.batchMemberships.list({ where: eq(schema.batchMemberships.batchId, "r43-batch") });
  assert.equal(members.length, 1);
  assert.equal(members[0]!.cutpoint, row.cutpoint, "切入点必须原样保留");
  assert.match(String(members[0]!.sourceMeta), /sourceXlsx/, "来源元数据必须落库");

  // 幂等
  const second = await importBatch(user.id, companyId, "r43-batch", [row], OPTS);
  assert.equal(second.added, 0);
  assert.equal((await t.customers.list()).length, 1);
});
