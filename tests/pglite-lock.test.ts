import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquirePgliteLock } from "../lib/pglite-lock";

test("锁文件挡住另一个存活进程，放行已退出的进程", () => {
  const dir = mkdtempSync(join(tmpdir(), "pglite-lock-"));
  try {
    const first = acquirePgliteLock(dir, { pid: 111, isAlive: () => true });
    assert.match(first.path, /\.sohobot-pglite\.lock$/);
    assert.throws(() => acquirePgliteLock(dir, { pid: 222, isAlive: (pid) => pid === 111 }), /进程 111/);
    first.release();
    const second = acquirePgliteLock(dir, { pid: 222, isAlive: () => false });
    second.release();
    const third = acquirePgliteLock(dir, { pid: 333, isAlive: () => false });
    third.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
