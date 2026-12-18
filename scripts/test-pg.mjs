/**
 * 用真实 Postgres 跑测试：每个测试文件一个全新的临时库，跑完删掉，互不干扰。
 *   TEST_PG_ADMIN_URL=postgres://postgres:密码@127.0.0.1:5432/postgres npm run test:pg
 * 需要能建库的账号。只建/删名为 douhe_test_* 的库，不碰其它库；凭据只在环境变量里，不打印。
 *
 * 2026-11-29 修的三处假绿灯：
 *   1. 不再 `spawnSync("npx")`（Windows 上 ENOENT 时 status=null 会被当成成功）；
 *      改成 `process.execPath + tsx 的 CLI`，可用 TEST_PG_TSX 覆盖（测试注入用）。
 *   2. 判定统一走 `test-pg-lib.mjs` 的 judge()：r.error / r.signal / 退出码 /
 *      tests-pass-fail 汇总缺一不可，任何一项不对都算失败。
 *   3. 子进程统一 `MAIL_SEND_MODE=redirect`；临时库只清本次创建的（finally 里带 force）。
 */
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import postgres from "postgres";
import { parseSummary, judge } from "./test-pg-lib.mjs";

const require = createRequire(import.meta.url);

const admin = process.env.TEST_PG_ADMIN_URL;
if (!admin) {
  console.error("请设置 TEST_PG_ADMIN_URL（能建库的 Postgres 连接串）");
  process.exit(2);
}

/** 子进程命令：默认用当前 node + tsx 的 CLI，避免依赖 PATH 上的 npx */
function tsxCommand() {
  const override = String(process.env.TEST_PG_TSX || "").trim();
  return [process.execPath, override || require.resolve("tsx/cli")];
}

const only = process.argv.slice(2);
const files = (only.length ? only : readdirSync("tests").filter((f) => f.endsWith(".test.ts")).map((f) => `tests/${f}`)).sort();
const sqlc = postgres(admin, { max: 1, onnotice: () => {} });
const created = [];
const runId = randomBytes(10).toString("hex");
if (process.env.TEST_PG_REPORT_ID === "1") console.log("isolated-run=" + runId);
let failed = 0;
let totalTests = 0;
let totalSkipped = 0;

try {
  for (const [i, file] of files.entries()) {
    const name = `douhe_test_${runId}_${i}`;
    if (!/^douhe_test_[A-Za-z0-9_]+$/.test(name)) throw new Error(`临时库名不合法：${name}`);
    await sqlc.unsafe(`create database ${name}`);
    created.push(name);

    const url = new URL(admin);
    url.pathname = `/${name}`;
    const [exe, ...args] = tsxCommand();
    const childEnv = { ...process.env, MAIL_SECRET_KEY: randomBytes(32).toString("hex"), SESSION_SECRET: randomBytes(32).toString("hex"), TEST_DATABASE_URL: url.toString(), MAIL_SEND_MODE: "redirect", MAIL_REDIRECT_TO: "qa@example.invalid", ALLOW_LIVE_MAIL: "0", WORKER_MODE: "off" };
    // 从别的 node:test 进程里调用时，这两个变量会让子进程拒绝跑文件
    // （"node:test run() is being called recursively ... skipping running files"）
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.NODE_TEST_JSON;
    const r = spawnSync(exe, [...args, "--test", file], {
      env: childEnv,
      encoding: "utf8",
      timeout: Number(process.env.TEST_PG_TIMEOUT_MS || 15 * 60_000),
      windowsHide: true,
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const summary = parseSummary(out);
    const verdict = judge({ status: r.status, error: r.error, signal: r.signal, summary });
    const counts = summary
      ? `tests ${summary.tests} pass ${summary.pass} fail ${summary.fail} skip ${summary.skipped}${summary.cancelled ? ` cancelled ${summary.cancelled}` : ""}`
      : "无汇总";
    console.log(`${verdict.ok ? "ok  " : "FAIL"} ${file}  ${counts}${verdict.ok ? "" : `  ← ${verdict.why}`}`);
    if (summary) { totalTests += summary.tests; totalSkipped += summary.skipped; }
    if (!verdict.ok) {
      failed += 1;
      const lines = out.split("\n").filter((l) => /not ok|✖|error|expected|actual|Error:/.test(l)).slice(0, 20);
      if (lines.length) console.log(lines.join("\n"));
    }
  }
} finally {
  // 只清本次创建的库；中断/异常也要清
  for (const name of created) {
    await sqlc.unsafe(`drop database if exists ${name} with (force)`).catch(async () => {
      await sqlc.unsafe(`drop database if exists ${name}`).catch(() => null);
    });
  }
  await sqlc.end();
}

console.log(failed ? `\n${failed} 个测试文件失败` : "\n全部通过（真实 Postgres）");
if (totalSkipped) console.log(`另有 ${totalSkipped} 项跳过（共 ${totalTests} 项），跳过的项不算通过，需单列复核`);
process.exit(failed ? 1 : 0);
