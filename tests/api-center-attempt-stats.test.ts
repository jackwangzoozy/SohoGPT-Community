/**
 * 外部调用统计口径（专项核验 2026-11-30，第 2 条）
 *
 * 生产上出现过一次「成功率被算成 42.1%」的误计：`api_request_attempts.status` 运行时写的是
 * `success`（见 `lib/api-center/attempts.ts` 的 `statusForKind`），而 `console.ts` 只把 `ok`
 * 当成功 —— 于是 172 次成功全被算进 failed，`ok` 永远是 0。
 *
 * 这里钉住三件事，任何一处再漂移都会红：
 *   1. `ok` / `success` / `empty` 都算「请求通了」，只有其余状态算失败；
 *   2. 汇总（attemptStats）、小时趋势（timeline[].failed）、最近失败（recentFailures）、
 *      每分钟调用（perMinute）、日志筛选（logsView status=failed）必须同一口径；
 *   3. 三者加总必须等于 total（页面按 `成功 X · 无结果 Y · 失败 Z` 直接展示，加不上就是骗人）。
 *
 * 注意：库里写不进 `ok` —— 表上有 CHECK 约束 `api_attempt_status`
 * （`drizzle/0051_api_center.sql:135`，只允许 pending/running/success/empty/retry_wait/
 * quota_exhausted/auth_failed/invalid_input/terminal_error/unknown）。所以「历史 ok」
 * 只能在谓词层验证（见最后两条用例），不能靠插数据造出来。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { schema, setupDb, teardownDb } from "./helpers";
import { asSystem } from "../lib/tenancy";
import { attemptStats, logsView, monitorView } from "../lib/api-center/console";
import {
  OK_ATTEMPT_STATUSES,
  SUCCESS_ATTEMPT_STATUSES,
  isEmptyAttempt,
  isFailedAttempt,
  isOkAttempt,
  isSuccessfulAttempt,
} from "../lib/api-center/attempts";

before(setupDb);
after(teardownDb);

type Seed = { status: string; n: number; providerId?: string; ageMs?: number };

/** 直接落库：这里要测的是「读出来的口径」，不该经由写入侧的逻辑 */
async function seed(rows: Seed[]) {
  const values = rows.flatMap((r) =>
    Array.from({ length: r.n }, () => {
      const at = new Date(Date.now() - (r.ageMs ?? 30_000));
      return {
        id: crypto.randomUUID(),
        providerId: r.providerId ?? "tavily",
        status: r.status,
        createdAt: at,
        updatedAt: at,
      };
    }),
  );
  await asSystem((tx) => tx.insert(schema.apiRequestAttempts).values(values));
}

async function reset() {
  await asSystem((tx) => tx.delete(schema.apiRequestAttempts));
}

/**
 * 混合样本（状态全部取自 CHECK 允许的集合）：成功 3 + 无结果 2 + 失败 3 = 8。
 */
const MIXED: Seed[] = [
  { status: "success", n: 3 },
  { status: "empty", n: 2 },
  { status: "quota_exhausted", n: 1 },
  { status: "terminal_error", n: 1 },
  { status: "auth_failed", n: 1 },
];

test("attemptStats：success 计入成功，失败只取其余状态", async () => {
  await reset();
  await seed(MIXED);
  const s = await attemptStats(new Date(Date.now() - 30 * 60_000));

  assert.equal(s.total, 8, "总数应当是全部行");
  assert.equal(s.ok, 3, "运行期真实写的 success 必须算成功");
  assert.equal(s.empty, 2, "empty 单列，不并进成功也不并进失败");
  assert.equal(s.failed, 3, "只剩 quota_exhausted / terminal_error / auth_failed 算失败");
  assert.equal(s.ok + s.empty + s.failed, s.total, "成功+无结果+失败必须等于总数，否则页面三个数加不上");
  assert.equal(s.successRate, 62.5, "成功率 = (3 + 2) / 8");

  const p = s.byProvider.find((x) => x.providerId === "tavily");
  assert.ok(p, "按供应商分组里应当有 tavily");
  assert.equal(p.failed, 3, "按供应商的失败数与总失败数同口径");
  assert.equal(p.successRate, 62.5, "按供应商的成功率同口径");
});

test("attemptStats：全是 success 时不能算成失败", async () => {
  await reset();
  await seed([{ status: "success", n: 6 }]);
  const s = await attemptStats(new Date(Date.now() - 30 * 60_000));
  assert.equal(s.ok, 6, "运行期真实写的就是 success，必须计成功");
  assert.equal(s.failed, 0, "这正是当初把 172 次成功算成失败的同一个反例");
  assert.equal(s.successRate, 100);
});

test("attemptStats：全是 empty 时成功率 100%、失败 0", async () => {
  await reset();
  await seed([{ status: "empty", n: 4 }]);
  const s = await attemptStats(new Date(Date.now() - 30 * 60_000));
  assert.equal(s.empty, 4);
  assert.equal(s.ok, 0);
  assert.equal(s.failed, 0, "「没查到」是通了，不是故障");
  assert.equal(s.successRate, 100);
});

test("attemptStats：多供应商各自按同一口径分账", async () => {
  await reset();
  await seed([
    { status: "success", n: 2, providerId: "tavily" },
    { status: "quota_exhausted", n: 2, providerId: "tavily" },
    { status: "success", n: 1, providerId: "apify" },
    { status: "terminal_error", n: 1, providerId: "apify" },
  ]);
  const s = await attemptStats(new Date(Date.now() - 30 * 60_000));
  const tavily = s.byProvider.find((x) => x.providerId === "tavily");
  const apify = s.byProvider.find((x) => x.providerId === "apify");
  assert.equal(tavily?.failed, 2);
  assert.equal(tavily?.successRate, 50);
  assert.equal(apify?.failed, 1);
  assert.equal(apify?.successRate, 50);
  assert.equal(s.failed, 3, "各供应商失败之和必须等于总失败数");
});

test("monitorView：小时失败数、最近失败、每分钟调用与汇总同口径", async () => {
  await reset();
  await seed(MIXED);
  const v = await monitorView(1);

  assert.equal(v.success.ok, 3, "汇总与 attemptStats 一致");
  assert.equal(v.success.empty, 2);
  assert.equal(v.success.failed, 3);
  assert.equal(v.success.ok + v.success.empty + v.success.failed, v.success.total);

  const hourFailed = v.timeline.reduce((a, b) => a + b.failed, 0);
  assert.equal(hourFailed, 3, "小时趋势里的失败总数必须等于汇总失败数");
  const hourCalls = v.timeline.reduce((a, b) => a + b.calls, 0);
  assert.equal(hourCalls, 8, "小时趋势里的调用总数必须等于汇总总数（成功不能被漏掉）");

  assert.equal(v.recentFailures.length, 3, "最近失败列表只列真失败");
  for (const f of v.recentFailures) {
    assert.ok(!isSuccessfulAttempt(f.status), `最近失败列表里不该出现成功状态：${f.status}`);
  }

  const perMinute = v.perMinute.reduce((a, b) => a + b.calls, 0);
  assert.equal(perMinute, 8, "「最近一分钟请求」要数全部请求（成功与失败），只数一种状态会让 QPS 失真");
});

test("logsView：status=failed 的筛选与汇总口径一致", async () => {
  await reset();
  await seed(MIXED);
  const failed = await logsView({ status: "failed", limit: 200 });
  assert.equal(failed.logs.length, 3, "失败筛选只返回真失败，且条数与汇总失败数相同");
  for (const l of failed.logs) {
    assert.ok(!isSuccessfulAttempt(l.status), `失败筛选里不该出现成功状态：${l.status}`);
  }

  const all = await logsView({ limit: 200 });
  assert.equal(all.logs.length, 8, "不筛选时全部返回");
});

test("logsView：按具体状态筛选时仍可分别查 success 与 empty", async () => {
  await reset();
  await seed(MIXED);
  const current = await logsView({ status: "success", limit: 200 });
  assert.equal(current.logs.length, 3, "success 可按原状态查到");
  const empty = await logsView({ status: "empty", limit: 200 });
  assert.equal(empty.logs.length, 2, "empty 可按原状态查到");
});

/* ---------------- 口径本身（唯一来源） ---------------- */

test("口径清单：success/ok/empty 都算成功，其余算失败", () => {
  assert.deepEqual([...SUCCESS_ATTEMPT_STATUSES].sort(), ["empty", "ok", "success"]);
  assert.deepEqual([...OK_ATTEMPT_STATUSES].sort(), ["ok", "success"]);

  for (const s of ["success", "ok", "empty"]) {
    assert.equal(isSuccessfulAttempt(s), true, `${s} 应当算成功`);
    assert.equal(isFailedAttempt(s), false, `${s} 不应当算失败`);
  }
  assert.equal(isOkAttempt("success"), true, "页面上的「成功」格子要含 success");
  assert.equal(isOkAttempt("ok"), true, "历史 ok 也要算进「成功」格子");
  assert.equal(isOkAttempt("empty"), false, "empty 在页面上单列，不算进「成功」");
  assert.equal(isEmptyAttempt("empty"), true);

  for (const s of ["quota_exhausted", "auth_failed", "invalid_input", "terminal_error", "unknown", "retry_wait", "pending", "running"]) {
    assert.equal(isSuccessfulAttempt(s), false, `${s} 不该算成功`);
    assert.equal(isFailedAttempt(s), true, `${s} 应当算失败`);
  }
});

/**
 * 这条不是「测数据库」，而是把审计结论钉成可复核的证据：
 * `ok` 写不进 `api_request_attempts`，所以生产库里不可能存在历史 ok 行，
 * 「成功率 42.1%」是纯粹的读侧口径错误（不是数据问题）。
 * 哪天有人放开 CHECK，这条会红，提醒同步更新上面两条兼容用例的注释。
 */
test("数据库约束：api_request_attempts 不接受 ok 状态", async () => {
  await reset();
  const at = new Date();
  await assert.rejects(
    () =>
      asSystem((tx) =>
        tx.insert(schema.apiRequestAttempts).values({
          id: crypto.randomUUID(),
          providerId: "tavily",
          status: "ok",
          createdAt: at,
          updatedAt: at,
        }),
      ),
    // drizzle 把 PG 的原始错误放在 cause 里，外层 message 只有 "Failed query: insert ..."
    (err: any) => {
      const text = `${err?.message ?? ""} ${err?.cause?.message ?? ""} ${err?.cause?.constraint ?? ""}`;
      return /api_attempt_status|check constraint/i.test(text);
    },
    "表上有 CHECK 约束 api_attempt_status，ok 应当写不进去",
  );
});
