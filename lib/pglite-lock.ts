/**
 * 嵌入式 PGlite 不支持多个进程打开同一个数据目录。
 * 这里用锁文件挡住第二个进程；持有者崩溃后（pid 已不存在）允许接管。
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export function isPidAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type PgliteLock = { path: string; release: () => void };

export function acquirePgliteLock(
  dir: string,
  opts: { pid?: number; isAlive?: (pid: number) => boolean } = {},
): PgliteLock {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, ".sohobot-pglite.lock");
  const pid = opts.pid ?? process.pid;
  const alive = opts.isAlive ?? isPidAlive;
  const payload = JSON.stringify({ pid, at: new Date().toISOString() });

  const create = () => {
    const fd = openSync(path, "wx");
    try {
      writeSync(fd, payload);
    } finally {
      closeSync(fd);
    }
  };

  try {
    create();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    let holder = 0;
    try {
      holder = Number(JSON.parse(readFileSync(path, "utf8")).pid);
    } catch {
      holder = 0;
    }
    if (holder && holder !== pid && alive(holder)) {
      throw new Error(
        `PGlite 数据目录正被进程 ${holder} 占用（${dir}）。嵌入式数据库不支持多个进程同时打开同一目录，继续写入可能损坏数据。请先停掉另一个服务、worker 或脚本，或设置 DATABASE_URL 改用 Postgres。`,
      );
    }
    try {
      unlinkSync(path);
    } catch {
      /* 另一进程刚释放 */
    }
    try {
      create();
    } catch (e2) {
      if ((e2 as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`PGlite 数据目录锁竞争失败（${dir}）。请确认没有第二个进程正在使用该目录。`);
      }
      throw e2;
    }
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      const cur = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
      if (cur.pid === pid) unlinkSync(path);
    } catch {
      /* 锁文件已经不在 */
    }
  };
  return { path, release };
}
