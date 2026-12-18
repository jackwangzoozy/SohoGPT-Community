/**
 * 采集平台的错误归类 + 402 对账判定（纯函数，不联网、不碰数据库）。
 *
 * 为什么值得单独钉死：这些分支判错的后果不是「文案难看」，而是
 * 「一个 Key 完全正常的好账户被永久移出调度」——`auth_failed` 不参与调度，
 * auto-verify 又故意不重验它，只能等人手动点「验证」。
 * 2026-11-22 实际发生过：备用号因为一次跨账户 403 躺了一整天。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyPlatformError, headroomOf, judgeQuota, memoryForRun, quotaLine } from "../lib/actors/provider";

test("401 一定算鉴权失败", () => {
  const e = classifyPlatformError(401, "", "");
  assert.equal(e.code, "auth");
  assert.equal(e.httpStatus, 401);
});

test("403 且文案指向凭据才算 auth", () => {
  assert.equal(classifyPlatformError(403, "user-or-token-not-found", "Authentication required").code, "auth");
  assert.equal(classifyPlatformError(403, "invalid-token", "Invalid token").code, "auth");
  assert.equal(classifyPlatformError(403, "", "User was not found or API key is invalid").code, "auth");
});

test("403 读别人的 run / actor 不给这个账户用 → forbidden（不许当成密钥失效）", () => {
  const e = classifyPlatformError(403, "insufficient-permissions", "User is not authorized to access this resource");
  assert.equal(e.code, "forbidden");
  assert.match(e.message, /不是密钥失效/);
});

test("403 里带 actor 订阅/权限字样不误判成 auth", () => {
  assert.equal(classifyPlatformError(403, "actor-not-available", "This actor requires a paid subscription for your account").code, "forbidden");
});

test("402 与额度类 type 归 insufficient_funds，并明确「未启动、不会扣费」", () => {
  const e = classifyPlatformError(402, "not-enough-usage", "");
  assert.equal(e.code, "insufficient_funds");
  assert.match(e.message, /不会扣费/);
  // 有的账户余额问题和 402 混着来，靠 type 兜住
  assert.equal(classifyPlatformError(400, "monthly-usage-limit-exceeded", "").code, "insufficient_funds");
});

test("并发占满优先认成 rate_limited（和额度、鉴权都无关）", () => {
  assert.equal(classifyPlatformError(403, "", "Too many concurrent runs for this user").code, "rate_limited");
  assert.equal(classifyPlatformError(429, "", "", 3000).retryAfterMs, 3000);
});

/**
 * 402 不只表示「没钱」。2026-11-24 线上就吃过这个亏：账户还剩 $6.4，
 * 平台用 402 + `actor-memory-limit-exceeded` 报「内存池排不下」（免费版每账户 16GB，
 * playwright 渲染一个 run 默认要 8GB），我们却判成余额不足，于是内容抓取的浏览器兜底一整天没起来。
 */
test("402 报内存池/并发 job 排不下 → resource_limit，不许判成余额不足", () => {
  const e = classifyPlatformError(
    402,
    "actor-memory-limit-exceeded",
    "By launching this job you will exceed the memory limit of 16384MB for all your Actor runs and builds (currently used: 16384MB, requested: 8192MB).",
  );
  assert.equal(e.code, "resource_limit");
  assert.match(e.message, /不是余额问题/);
  assert.equal(classifyPlatformError(402, "actor-jobs-limit", "max actor jobs reached").code, "resource_limit");
  assert.equal(e.retryable, true, "资源排不下值得换账户/稍后再试");
});

test("浏览器渲染的 run 压到 4GB，静态引擎不指定内存", () => {
  assert.equal(memoryForRun({ crawlerType: "playwright:adaptive" }), 4096);
  assert.equal(memoryForRun({ crawlerType: "cheerio" }), null);
  assert.equal(memoryForRun({ startUrls: [] }), null);
  assert.equal(memoryForRun(null), null);
});

test("404 / 400 输入错 / 其它 5xx 各归各类", () => {
  assert.equal(classifyPlatformError(404, "", "").code, "not_found");
  assert.equal(classifyPlatformError(400, "invalid-input", "Field crawlerType is not allowed").code, "invalid_input");
  assert.equal(classifyPlatformError(500, "", "boom").code, "upstream");
});

test("judgeQuota：有剩余 / 真耗尽 / 读不到三态分开", () => {
  assert.equal(judgeQuota({ used: 2.9, limit: 10 }), "headroom");
  assert.equal(judgeQuota({ used: 10, limit: 10 }), "exhausted");
  assert.equal(judgeQuota({ used: 9.995, limit: 10 }), "exhausted");
  // 免费计划没有硬上限（$10 只是自动充值阈值）
  assert.equal(judgeQuota({ used: 8, limit: null }), "headroom");
  // 探测失败 ≠ 额度耗尽
  assert.equal(judgeQuota({ used: null, limit: 10 }), "unknown");
  assert.equal(judgeQuota({ used: null, limit: null }), "unknown");
});

test("0106 余量与对账文案：免费计划真实额度（2026-11-25 实测 $4.31 / $10）", () => {
  assert.equal(headroomOf({ used: 4.3097, limit: 10 }), 5.6903);
  assert.equal(headroomOf({ used: 12, limit: 10 }), 0, "超了就是 0，不能是负数");
  assert.equal(headroomOf({ used: null, limit: 10 }), null, "读不到余量就返回 null，别当成没钱");
  assert.match(quotaLine({ used: 4.3097, limit: 10 }), /已用 \$4\.31 \/ \$10\.00，还剩 \$5\.69/);
  assert.match(quotaLine({ used: null, limit: 10 }), /读不到/);
});
