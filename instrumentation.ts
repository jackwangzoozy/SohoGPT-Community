export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { dbKind, migrateDb } = await import("./lib/db");
    // 本地 PGlite 自动建表；生产 Postgres 默认由独立的 migrate 任务执行（DB_AUTO_MIGRATE=1 可改为启动时执行）
    if (dbKind() === "pglite" || process.env.DB_AUTO_MIGRATE === "1") await migrateDb();

    const { inlineWorkerEnabled, startEngine } = await import("./lib/engine");
    if (inlineWorkerEnabled()) startEngine();
  }
}
