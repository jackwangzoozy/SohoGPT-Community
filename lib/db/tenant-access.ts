/**
 * 租户表的访问权限自检与补齐。
 *
 * ## 要解决的问题
 *
 * 每张租户表都必须在迁移里写两件事：`GRANT ... TO sohobot_app`（否则租户事务里 permission denied）
 * 和 `CREATE POLICY`（否则 RLS 默认拒绝，查询静默返回 0 行）。漏写哪一种，本地都很难发现：
 * 开发机上跑通是因为连接账号权限高，只有走到 `SET LOCAL ROLE sohobot_app` 的那条路径才炸，
 * 而调用点往往 `catch` 成「缓存读不出来」这类业务失败 —— 功能静默失效，翻半天代码也看不出来。
 *
 * ## 三层防线
 *
 * 1. **写**：新增租户表按 `docs/TENANCY.md` 的三件套写迁移（人）。
 * 2. **查**：`tests/rls-coverage.test.ts` 断言每张含 `user_id` 的表都有 RLS 策略**和**表权限，漏写 CI 直接红。
 * 3. **补**：`reconcileTenantAccess()` 在每次迁移之后按 `pg_catalog` 的实况补齐缺的授权/策略，
 *    并 warn 出补了哪张表 —— 已经上线且漏授权的环境能自愈，同时留下可追的日志。
 *
 * 第 3 层只是兜底，不是替代第 1 层：它只补「标准策略」（`user_id = app.user_id`），
 * 特殊策略（如 `users` 表的 `id = app.user_id`、只授 SELECT 的表）仍需手写。
 * 所以 `reconcile` 刻意**只处理**「有 user_id 列、且完全没有任何策略」的表，不碰已配置过的表。
 */
import { sql } from "drizzle-orm";
import { log } from "@/lib/logger";
import { TENANT_ROLE } from "./roles";

/** 只需要 execute，db 和事务都满足 */
type Exec = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> };

export type TenantAccessRow = {
  table: string;
  /** sohobot_app 是否同时有 SELECT/INSERT/UPDATE/DELETE */
  granted: boolean;
  /** 是否开启行级安全 */
  rls: boolean;
  /** 现存策略条数（不限角色） */
  policies: number;
};

export type TenantAccessFix = {
  table: string;
  /** 本次是否补了 GRANT */
  granted: boolean;
  /** 本次是否补了策略（含顺带开启 RLS） */
  policy: boolean;
};

/**
 * 上一次 reconcile 补了哪些表。
 * 迁移里写全了就该是空数组；不空说明「现在能跑」是靠兜底兜住的，迁移本身要补。
 * 测试拿它当断言（tests/rls-coverage.test.ts），否则自动补齐会把漏写这件事盖住。
 */
let lastFixes: TenantAccessFix[] = [];
export const lastReconcileFixes = () => lastFixes;

/** drizzle 的 execute 在 postgres-js 下直接返回数组，在 PGlite 下返回 { rows }。两种都认。 */
function rowsOf<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[];
  const rows = (res as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * 审计：列出所有「像租户表」的表（public schema 下、有 user_id 列）以及它们的授权/策略状态。
 * 不修改任何东西，可以直接拿去做健康检查（`npm run db:check`）。
 */
export async function auditTenantAccess(exec: Exec): Promise<TenantAccessRow[]> {
  const res = await exec.execute(sql.raw(`
    select c.relname as "table",
           has_table_privilege('${TENANT_ROLE}', c.oid, 'SELECT,INSERT,UPDATE,DELETE') as granted,
           c.relrowsecurity as rls,
           (select count(*)::int from pg_policies p
             where p.schemaname = 'public' and p.tablename = c.relname) as policies
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid and a.attname = 'user_id' and a.attnum > 0 and not a.attisdropped
      )
    order by 1
  `));
  return rowsOf<{ table: string; granted: boolean; rls: boolean; policies: number }>(res).map((r) => ({
    table: r.table,
    granted: Boolean(r.granted),
    rls: Boolean(r.rls),
    policies: Number(r.policies) || 0,
  }));
}

/**
 * 补齐缺失的授权与标准策略。幂等：已经在位的表不会被写第二遍。
 * 返回本次真正改动的表；没有改动返回空数组。
 */
export async function reconcileTenantAccess(exec: Exec): Promise<TenantAccessFix[]> {
  let rows: TenantAccessRow[];
  try {
    rows = await auditTenantAccess(exec);
  } catch (e) {
    // 角色还没建（迁移没跑完 / 手工连了个空库）时不要在这里炸掉启动流程，留日志就够
    log.warn("tenant access audit skipped", { err: String((e as Error)?.message || e).split("\n")[0]!.slice(0, 160) });
    return [];
  }
  const fixes: TenantAccessFix[] = [];
  for (const row of rows) {
    let granted = false;
    let policy = false;

    if (!row.granted) {
      await exec.execute(sql.raw(`grant select, insert, update, delete on ${ident(row.table)} to ${TENANT_ROLE}`));
      granted = true;
    }
    // 只补「完全没有策略」的表：已经有策略的表可能是特殊口径（users 的 id、只读表），不能覆盖
    if (row.policies === 0) {
      if (!row.rls) await exec.execute(sql.raw(`alter table ${ident(row.table)} enable row level security`));
      await exec.execute(
        sql.raw(
          `create policy ${ident(`${row.table}_tenant_isolation`)} on ${ident(row.table)} for all to ${TENANT_ROLE} ` +
            `using (user_id = current_setting('app.user_id', true)) ` +
            `with check (user_id = current_setting('app.user_id', true))`,
        ),
      );
      policy = true;
    }
    if (granted || policy) fixes.push({ table: row.table, granted, policy });
  }

  if (fixes.length) {
    // 这是「迁移里漏写」的信号，不是正常情况：补上是为了不让线上继续坏着，但根因还是要去迁移里补
    log.warn("tenant access reconciled：迁移里漏了 GRANT/策略，已自动补齐，请把对应语句补进 drizzle 迁移", {
      tables: fixes.map((f) => `${f.table}${f.granted ? " +GRANT" : ""}${f.policy ? " +POLICY" : ""}`),
    });
  }
  lastFixes = fixes;
  return fixes;
}
