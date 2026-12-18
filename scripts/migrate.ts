/** 执行 drizzle/ 下的迁移：npm run db:migrate（读 DATABASE_URL；未设置则迁移本地 PGlite） */
import { closeDb, dbKind, migrateDb } from "../lib/db";

migrateDb()
  .then(async () => {
    console.log(`[migrate] ok (${dbKind()})`);
    await closeDb();
  })
  .catch(async (e) => {
    console.error("[migrate] failed", e);
    await closeDb().catch(() => {});
    process.exit(1);
  });
