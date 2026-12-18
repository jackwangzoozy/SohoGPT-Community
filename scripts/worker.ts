/**
 * 独立 worker 进程：docker compose 里的 worker 服务运行它（app 服务设 WORKER_MODE=off）。
 *   npx tsx scripts/worker.ts
 * 多开也安全：lib/engine.ts 的数据库租约保证同一时刻只有一个实例执行 tick。
 */
import { closeDb, dbKind, migrateDb } from "../lib/db";
import { releaseLease, startEngine } from "../lib/engine";

async function main() {
  if (dbKind() === "pglite" || process.env.DB_AUTO_MIGRATE === "1") await migrateDb();
  const stop = startEngine(Number(process.env.WORKER_INTERVAL_MS || 10_000));
  // setInterval 已 unref，这里保持进程常驻
  const keepAlive = setInterval(() => {}, 1 << 30);

  const shutdown = async (sig: string) => {
    console.log(`[worker] ${sig}, shutting down`);
    stop();
    clearInterval(keepAlive);
    await releaseLease().catch(() => {});
    await closeDb().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error("[worker] fatal", e);
  process.exit(1);
});
