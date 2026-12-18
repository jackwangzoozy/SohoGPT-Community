/**
 * 真实 Postgres 测试跑批的「判定逻辑」——单独一个文件，方便被测试导入。
 *
 * 为什么拆出来：旧脚本把判定和跑批写在一起，只能靠「看输出像不像成功」，
 * 结果 Windows 上 `spawnSync("npx")` ENOENT 时 `status === null` 被当成成功，
 * 汇总打印 `pass ?`，一次没跑也能绿（2026-11-29 查实）。
 * 现在判定只有这一处，且必须给出 tests/pass/fail 三行才算数。
 */

/**
 * 解析 node:test 的两种汇总：
 *   - spec 报告（tsx / Node 20+ 默认）：`ℹ tests 3` / `ℹ pass 3` / `ℹ fail 0`
 *   - TAP：`# tests 3` / `# pass 3` / `# fail 0`
 *
 * **tests / pass / fail 任意缺一行就返回 null**：截断的日志（比如只打到一半、或子进程中途被杀）
 * 不能靠「缺的就当 0」补出来 —— 那正是上一版 `pass ?` 假绿灯的同族问题。
 * skipped / cancelled 没有独立行时按 0 处理（老版本 node 不打印），但判定时会和 tests 对账。
 */
export function parseSummary(output) {
  const text = String(output ?? "");
  const pick = (label) => {
    const re = new RegExp(`^(?:#|ℹ)\\s*${label}\\s+(\\d+)\\s*$`, "m");
    const m = re.exec(text);
    return m ? Number(m[1]) : null;
  };
  const tests = pick("tests");
  const pass = pick("pass");
  const fail = pick("fail");
  if (tests === null || pass === null || fail === null) return null;
  return { tests, pass, fail, skipped: pick("skipped") ?? 0, cancelled: pick("cancelled") ?? 0 };
}

/**
 * 一次子进程结果 → 通过 / 不通过（不通过必须让整个跑批非零退出）。
 * 启动失败（r.error）、被信号杀掉、退出码非 0、没有汇总、有失败、被取消、测试数为 0、
 * tests 与 pass+fail+skipped+cancelled 对不上 —— 全部算失败。
 * skip 允许存在（例如 PG-only 用例在 PGlite 下跳过），但必须单列出来，不能算进 pass。
 */
export function judge({ status, error, signal, summary }) {
  const skipped = summary?.skipped ?? 0;
  if (error) return { ok: false, why: `无法启动测试进程：${error.message}`, skipped };
  if (signal) return { ok: false, why: `测试进程被信号 ${signal} 终止`, skipped };
  if (status !== 0) return { ok: false, why: `测试进程退出码 ${status}`, skipped };
  if (!summary) return { ok: false, why: "没有解析到完整的 tests/pass/fail 汇总，无法确认结果", skipped };
  const accounted = summary.pass + summary.fail + skipped + summary.cancelled;
  if (accounted !== summary.tests) {
    return { ok: false, why: `汇总对不上：tests=${summary.tests} pass=${summary.pass} fail=${summary.fail} skipped=${skipped} cancelled=${summary.cancelled}`, skipped };
  }
  if (summary.fail > 0) return { ok: false, why: `有 ${summary.fail} 个测试失败`, skipped };
  if (summary.cancelled > 0) return { ok: false, why: `有 ${summary.cancelled} 个测试被取消`, skipped };
  if (summary.tests === 0) return { ok: false, why: "一个测试都没跑（tests=0）", skipped };
  return { ok: true, why: "", skipped };
}
