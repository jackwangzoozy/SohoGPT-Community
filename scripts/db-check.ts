/**
 * 租户表权限自检：npm run db:check（线上怀疑「读不出数据」时先跑这个）
 *
 * 检查每张含 user_id 的表是否都对 sohobot_app 授了增删改查、是否开了 RLS、是否有策略。
 * 有问题时打印可直接执行的修复 SQL；加 --fix 则直接补齐（等价于启动时的那次自动兜底）。
 */
import { closeDb, db, dbKind } from "../lib/db";
import { auditTenantAccess, reconcileTenantAccess } from "../lib/db/tenant-access";

const GUESS = [
  "-- 手工修复（把 <table> 换成上面列出的表名）：",
  "--   GRANT SELECT, INSERT, UPDATE, DELETE ON \"<table>\" TO sohobot_app;",
  "--   ALTER TABLE \"<table>\" ENABLE ROW LEVEL SECURITY;",
  "--   CREATE POLICY \"<table>_tenant_isolation\" ON \"<table>\" FOR ALL TO sohobot_app",
  "--     USING (user_id = current_setting('app.user_id', true))",
  "--     WITH CHECK (user_id = current_setting('app.user_id', true));",
].join("\n");

async function main() {
  const fix = process.argv.includes("--fix");
  const rows = await auditTenantAccess(db);
  console.log(`[db:check] ${dbKind()} · 租户表 ${rows.length} 张`);

  const bad = rows.filter((r) => !r.granted || !r.rls || r.policies < 1);
  console.log(`[db:check] 正常 ${rows.length - bad.length} 张，有问题 ${bad.length} 张`);

  if (!bad.length) {
    console.log("[db:check] 全部通过");
    return 0;
  }

  for (const r of bad) {
    const missing = [!r.granted ? "缺 GRANT" : "", !r.rls ? "未开 RLS" : "", r.policies < 1 ? "无策略" : ""].filter(Boolean).join("、");
    console.log(`  ✗ ${r.table}：${missing}`);
  }
  console.log(GUESS);

  if (!fix) {
    console.log("[db:check] 加 --fix 可直接补齐（只补缺的，不动已有策略）");
    return 1;
  }
  const fixes = await reconcileTenantAccess(db);
  console.log(`[db:check] 已补齐 ${fixes.length} 张：${fixes.map((f) => f.table).join(", ") || "无"}`);
  return 0;
}

main()
  .then(async (code) => {
    await closeDb();
    process.exit(code);
  })
  .catch(async (e) => {
    console.error("[db:check] failed", (e as Error)?.message || e);
    await closeDb().catch(() => {});
    process.exit(1);
  });
