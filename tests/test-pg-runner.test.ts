/**
 * 0121 · 真实 Postgres 跑批脚本的「永久红绿灯」测试。
 *
 * 背景（Codex 2026-11-29）：`scripts/test-pg.mjs` 在 Windows 上 `spawnSync("npx")` 可能 ENOENT，
 * 此时 `r.status === null` 被判成 0，汇总打印 `pass ?` —— 一次没跑也能绿。
 *
 * 这里先把判定钉死：启动失败 / 没有汇总 / 测试数为 0 / 有失败 / 汇总不一致，
 * 任何一种都必须让跑批非零退出；再用三个替身文件端到端验证退出码。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { parseSummary, judge } from "../scripts/test-pg-lib.mjs";

const root = path.resolve(import.meta.dirname, "..");

test("0121 跑批汇总：TAP 与 spec 两种格式都要认，乱码要返回 null", () => {
  assert.deepEqual(parseSummary("# tests 3\n# pass 2\n# fail 1\n"), { tests: 3, pass: 2, fail: 1, skipped: 0, cancelled: 0 });
  assert.deepEqual(parseSummary("ℹ tests 15\nℹ pass 15\nℹ fail 0\n"), { tests: 15, pass: 15, fail: 0, skipped: 0, cancelled: 0 });
  assert.equal(parseSummary("ok tests look fine to me"), null, "没有汇总必须返回 null，不能猜成功");
  assert.equal(parseSummary(""), null);
});

test("0121 跑批汇总：tests/pass/fail 任意缺一行都必须拒绝（截断输出不能补 0）", () => {
  // 旧实现只在三行全缺时返回 null，缺 fail 会补成 0 —— 半截日志被当成通过
  assert.equal(parseSummary("ℹ tests 3\nℹ pass 3\n"), null, "缺 fail 行");
  assert.equal(parseSummary("ℹ tests 3\nℹ fail 0\n"), null, "缺 pass 行");
  assert.equal(parseSummary("ℹ pass 3\nℹ fail 0\n"), null, "缺 tests 行");
  assert.equal(parseSummary("# tests 3\n# pass 3\n"), null, "TAP 缺 fail 行");
});

test("0121 跑批判定：pass/fail/skip/cancelled 必须与 tests 对得上，skip 不算通过", () => {
  const ok = { status: 0, error: null, signal: null, summary: { tests: 5, pass: 5, fail: 0, skipped: 0, cancelled: 0 } };
  assert.equal(judge(ok).ok, true);

  assert.equal(judge({ ...ok, error: new Error("spawn npx ENOENT") }).ok, false, "启动失败不能算通过");
  assert.equal(judge({ ...ok, status: null }).ok, false, "status=null（旧脚本的 ENOENT 形态）不能算通过");
  assert.equal(judge({ ...ok, signal: "SIGTERM" }).ok, false, "被信号杀掉不能算通过");
  assert.equal(judge({ ...ok, status: 1 }).ok, false, "退出码非 0 不能算通过");
  assert.equal(judge({ ...ok, summary: null }).ok, false, "没有汇总不能算通过");
  assert.equal(judge({ ...ok, summary: { tests: 5, pass: 3, fail: 2, skipped: 0, cancelled: 0 } }).ok, false, "有失败不能算通过");
  assert.equal(judge({ ...ok, summary: { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0 } }).ok, false, "一个测试都没跑不能算通过");
  assert.equal(judge({ ...ok, summary: { tests: 5, pass: 4, fail: 0, skipped: 0, cancelled: 0 } }).ok, false, "tests 与 pass+fail 对不上");
  assert.equal(judge({ ...ok, summary: { tests: 5, pass: 3, fail: 0, skipped: 2, cancelled: 0 } }).ok, true, "skip 允许，但要单列");
  assert.equal(judge({ ...ok, summary: { tests: 5, pass: 3, fail: 0, skipped: 2, cancelled: 0 } }).skipped, 2, "skip 数必须原样带出来");
  assert.equal(judge({ ...ok, summary: { tests: 5, pass: 4, fail: 0, skipped: 0, cancelled: 1 } }).ok, false, "被取消不能算通过");
});

const admin = process.env.TEST_PG_ADMIN_URL;
const run = (fixture: string, extraEnv: Record<string, string> = {}) =>
  spawnSync(process.execPath, [path.join(root, "scripts/test-pg.mjs"), path.join("tests/fixtures", fixture)], {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    timeout: 180_000,
    windowsHide: true,
  });

test("0121 真实跑批端到端：启动失败必须非零退出", { skip: admin ? false : "需要 TEST_PG_ADMIN_URL" }, () => {
  const r = run("runner-pass.fixture.mjs", { TEST_PG_TSX: path.join(root, "tests/fixtures/does-not-exist.mjs") });
  assert.notEqual(r.status, 0, `启动失败却退出 0：${r.stdout}${r.stderr}`);
  assert.match(`${r.stdout}`, /FAIL/, "启动失败必须打印 FAIL");
});

test("0121 真实跑批端到端：没有 tests/pass/fail 汇总必须非零退出", { skip: admin ? false : "需要 TEST_PG_ADMIN_URL" }, () => {
  const r = run("runner-pass.fixture.mjs", { TEST_PG_TSX: path.join(root, "tests/fixtures/runner-silent.mjs") });
  assert.notEqual(r.status, 0, `没有汇总却退出 0：${r.stdout}${r.stderr}`);
  assert.match(`${r.stdout}`, /没有解析到/, "必须说明「没有汇总」");
});

test("0121 真实跑批端到端：有测试失败必须非零退出，全通过才 0", { skip: admin ? false : "需要 TEST_PG_ADMIN_URL" }, () => {
  const bad = run("runner-fail.fixture.mjs");
  assert.notEqual(bad.status, 0, `有失败却退出 0：${bad.stdout}${bad.stderr}`);
  assert.match(`${bad.stdout}`, /fail 1/, "汇总必须如实写 fail 1");

  const good = run("runner-pass.fixture.mjs");
  assert.equal(good.status, 0, `全通过却非零退出：${good.stdout}${good.stderr}`);
  assert.match(`${good.stdout}`, /tests 1 pass 1 fail 0/);
});

test("0121 真实跑批不会留下本次临时库", { skip: admin ? false : "需要 TEST_PG_ADMIN_URL" }, async () => {
  const result = run("runner-pass.fixture.mjs", {TEST_PG_REPORT_ID:"1"});
  assert.equal(result.status,0);
  const runId = /isolated-run=([a-f0-9]{20})/.exec(String(result.stdout))?.[1];
  assert.ok(runId);
  const postgres = (await import("postgres")).default;
  const sql = postgres(admin!, { max: 1, onnotice: () => {} });
  try {
    const prefix = "douhe_test_" + runId + "_";
    const rows = await sql.unsafe("select datname from pg_database where starts_with(datname, $1)",[prefix]);
    assert.equal(rows.length,0,"只检查该子进程分配的临时库");
  } finally {
    await sql.end();
  }
});
