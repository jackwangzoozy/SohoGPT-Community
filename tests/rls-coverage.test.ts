/**
 * 兜底：任何带 user_id 列的表都必须 ①开启 RLS 并有 sohobot_app 策略 ②给 sohobot_app 授增删改查权限。
 *
 * 为什么两条都要查：少策略 → RLS 默认拒绝，查询静默返回 0 行；少 GRANT → 租户事务里 permission denied，
 * 而调用点常把它 catch 成「读不出来」这类业务结论。两种都是「不报错的坏掉」，只有断言能拦住。
 * （这组用例最初只查了策略，所以 0029 建 crawl_cache 时漏 GRANT 一路绿过去了。）
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql } from "drizzle-orm";
import { setupDb, teardownDb } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { db } from "../lib/db";
import { lastReconcileFixes, reconcileTenantAccess } from "../lib/db/tenant-access";

before(setupDb);
after(teardownDb);

type Row = { table_name: string; rls: boolean; policies: number; granted: boolean };

async function tenantTables(): Promise<Row[]> {
  const rows = await asSystem((tx) =>
    tx.execute<Row>(sql`
      select c.relname as table_name,
             c.relrowsecurity as rls,
             (select count(*)::int from pg_policies p where p.tablename = c.relname and 'sohobot_app' = any(p.roles)) as policies,
             has_table_privilege('sohobot_app', c.oid, 'SELECT,INSERT,UPDATE,DELETE') as granted
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
      where c.relkind = 'r'
        and exists (select 1 from information_schema.columns col
                    where col.table_schema = 'public' and col.table_name = c.relname and col.column_name = 'user_id')`),
  );
  return (rows as unknown as { rows?: Row[] }).rows ?? (rows as unknown as Row[]);
}

test("所有含 user_id 的表都开启了 RLS 且有 sohobot_app 策略", async () => {
  const list = await tenantTables();
  assert.ok(list.length >= 17, `只找到 ${list.length} 张租户表`);
  const bad = list.filter((r) => !r.rls || r.policies < 1).map((r) => r.table_name);
  assert.deepEqual(bad, [], `这些表缺 RLS：${bad.join(", ")}`);
});

test("所有含 user_id 的表都给 sohobot_app 授了增删改查权限", async () => {
  const list = await tenantTables();
  const bad = list.filter((r) => !r.granted).map((r) => r.table_name);
  assert.deepEqual(
    bad,
    [],
    `这些表漏了 GRANT（租户事务里会 permission denied，且常被 catch 成业务失败）：\n` +
      bad.map((t) => `  GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO sohobot_app;`).join("\n"),
  );
});

test("迁移本身把权限和策略写全了（不是靠运行时兜底补的）", () => {
  // setupDb 里跑过 migrateDb → reconcileTenantAccess。它补过的表会被记下来。
  // 这项红了说明迁移漏写、只是被自动补齐兜住了 —— 把 GRANT / CREATE POLICY 补进迁移。
  const fixed = lastReconcileFixes();
  assert.deepEqual(
    fixed.map((f) => `${f.table}${f.granted ? "（已补 GRANT）" : ""}${f.policy ? "（已补策略）" : ""}`),
    [],
    "迁移里漏了授权或策略，靠运行时兜底补齐了；请补进 drizzle 迁移",
  );
});

/* ---------------- 兜底机制本身要能验证 ---------------- */

function rowsOf<T>(res: unknown): T[] {
  const rows = (res as { rows?: T[] })?.rows ?? (res as T[]);
  return Array.isArray(rows) ? rows : [];
}

test("兜底真的有效：故意漏授权的表，reconcile 一次就补齐且幂等", async () => {
  // 造一张「像租户表但没授权、没策略」的表，模拟迁移漏写的情形
  await asSystem((tx) =>
    tx.execute(sql.raw(`create table if not exists tmp_grant_probe (id text primary key, user_id text not null)`)),
  );
  const before = await asSystem((tx) =>
    tx.execute(sql.raw(`select has_table_privilege('sohobot_app', 'tmp_grant_probe', 'SELECT') as ok`)),
  );
  assert.equal(Boolean(rowsOf<{ ok: boolean }>(before)[0]?.ok), false, "前提：这张表一开始没有权限");

  const fixes = await reconcileTenantAccess(db);
  const fixed = fixes.find((f) => f.table === "tmp_grant_probe");
  assert.ok(fixed, "reconcile 应该认出并处理这张表");
  assert.equal(fixed.granted, true);
  assert.equal(fixed.policy, true);

  const after = await asSystem((tx) =>
    tx.execute(sql.raw(
      `select has_table_privilege('sohobot_app', 'tmp_grant_probe', 'SELECT,INSERT,UPDATE,DELETE') as ok,
              c.relrowsecurity as rls,
              (select count(*)::int from pg_policies p where p.tablename = 'tmp_grant_probe') as policies
       from pg_class c where c.relname = 'tmp_grant_probe'`,
    )),
  );
  const row = rowsOf<{ ok: boolean; rls: boolean; policies: number }>(after)[0];
  assert.equal(Boolean(row?.ok), true, "补齐后 sohobot_app 应该能读写");
  assert.equal(Boolean(row?.rls), true, "补齐时应顺带开启 RLS");
  assert.ok((row?.policies ?? 0) >= 1, "补齐时应建出策略");

  // 幂等：再跑一次不应再改动它（否则每次启动都会重复建策略、报错）
  const again = await reconcileTenantAccess(db);
  assert.equal(again.some((f) => f.table === "tmp_grant_probe"), false, "第二次不该重复改");

  await asSystem((tx) => tx.execute(sql.raw(`drop table tmp_grant_probe`)));
});
