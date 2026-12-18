import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffMs, looksLikeQuota, parseRetryAfter, retryThrottled, throttlePolicy } from "../lib/throttle";

const POLICY = { maxAttempts: 3, baseMs: 100, capMs: 400, maxWaitMs: 1_000 };

test("额度不足与限流必须分开认（认错了会让人白等或白充值）", () => {
  // 额度用完了：这些文案必须判成 quota
  for (const s of [
    "you have used up your daily free allocation of 10,000 neurons",
    "You have reached your usage limit.",
    "monthly-usage-limit exceeded",
    "not-enough-usage",
    "Insufficient credits",
    "out of credits",
    "额度不足",
  ]) {
    assert.equal(looksLikeQuota(s), true, s);
  }
  // 限流：这些不能判成 quota
  for (const s of ["rate limit exceeded", "too many requests", "429", "concurrent runs limit", "请求过于频繁"]) {
    assert.equal(looksLikeQuota(s), false, s);
  }
});

test("Retry-After 两种写法都认，认不出不瞎猜", () => {
  const h = (v: string) => new Headers({ "retry-after": v });
  assert.equal(parseRetryAfter(h("120")), 120_000);
  assert.equal(parseRetryAfter(h("0")), 0);
  // HTTP 日期
  const now = Date.parse("2026-11-15T00:00:00Z");
  assert.equal(parseRetryAfter(h("Sun, 15 Nov 2026 00:00:30 GMT"), now), 30_000);
  // 认不出：既不是秒数也不是日期 → 不猜，返回 0（走普通退避）
  assert.equal(parseRetryAfter(h("soon")), 0);
  assert.equal(parseRetryAfter(null), 0);
  assert.equal(parseRetryAfter(new Headers()), 0);
  // 过去的日期不能算成负数等待
  assert.equal(parseRetryAfter(h("Sun, 15 Nov 2020 00:00:30 GMT"), now), 0);
  // 离谱的值要封顶，别把一次调用挂十分钟
  assert.equal(parseRetryAfter(h("99999")), 10 * 60_000);
});

test("退避：优先听 Retry-After，否则指数增长 + 抖动，且不超上限", () => {
  // 对方说了 5 秒就等 5 秒，不能被我们自己的 capMs 砍成一小段（那等于白烧一次重试）
  assert.equal(backoffMs(1, POLICY, 5_000), 5_000);
  // 没有 Retry-After：第 2 次是 base*2=200，抖动 ±20%
  for (let i = 0; i < 20; i++) {
    const d = backoffMs(2, POLICY);
    assert.ok(d >= 160 && d <= 240, String(d));
  }
  // 抖动后也不能突破 capMs
  for (let i = 0; i < 20; i++) {
    const d = backoffMs(9, POLICY);
    assert.ok(d <= POLICY.capMs, String(d));
  }
  // 第一次取 baseMs 附近
  const first = backoffMs(1, POLICY);
  assert.ok(first >= 80 && first <= 120, String(first));
});

test("限流会自动重试到成功；额度不足一次都不重试", async () => {
  const waits: number[] = [];
  const wait = async (ms: number) => void waits.push(ms);

  // 前两次限流，第三次成功
  let n = 0;
  const ok = await retryThrottled(
    async () => {
      n++;
      if (n < 3) throw new Error("429");
      return "done";
    },
    { policy: POLICY, classify: () => ({ throttled: true, quota: false }), wait },
  );
  assert.equal(ok, "done");
  assert.equal(n, 3);
  assert.equal(waits.length, 2);

  // 额度不足：立刻抛，不等待
  let m = 0;
  await assert.rejects(
    retryThrottled(
      async () => {
        m++;
        throw new Error("quota");
      },
      { policy: POLICY, classify: () => ({ throttled: false, quota: true }), wait },
    ),
    /quota/,
  );
  assert.equal(m, 1);

  // 业务错误（既不是限流也不是额度）也不能重试
  let k = 0;
  await assert.rejects(
    retryThrottled(
      async () => {
        k++;
        throw new Error("invalid input");
      },
      { policy: POLICY, classify: () => ({ throttled: false, quota: false }), wait },
    ),
    /invalid input/,
  );
  assert.equal(k, 1);
});

test("重试次数用完就抛，不会无限转", async () => {
  let n = 0;
  await assert.rejects(
    retryThrottled(
      async () => {
        n++;
        throw new Error("429");
      },
      { policy: { ...POLICY, maxAttempts: 3, maxWaitMs: 60_000 }, classify: () => ({ throttled: true, quota: false }), wait: async () => {} },
    ),
    /429/,
  );
  assert.equal(n, 3, "maxAttempts=3 就是最多打 3 次");
});

test("排队有预算：等太久就放弃，不能把请求挂死", async () => {
  let n = 0;
  const started = Date.now();
  await assert.rejects(
    retryThrottled(
      async () => {
        n++;
        throw new Error("429");
      },
      // 每次退避 80~120ms（抖动），预算 150ms → 第一次必成功等到、第二次必超预算
      { policy: { maxAttempts: 10, baseMs: 100, capMs: 100, maxWaitMs: 150 }, classify: () => ({ throttled: true, quota: false }), wait: async () => {} },
    ),
    /429/,
  );
  assert.equal(n, 2);
  assert.ok(Date.now() - started < 1_000);
});

test("错误可以自己收紧重试次数（5xx 这类「对方坏了」不该一直试）", async () => {
  let n = 0;
  await assert.rejects(
    retryThrottled(
      async () => {
        n++;
        throw new Error("boom");
      },
      // 策略允许 5 次，错误自己说最多 2 次
      { policy: { maxAttempts: 5, baseMs: 10, capMs: 10, maxWaitMs: 60_000 }, classify: () => ({ throttled: true, quota: false, maxAttempts: 2 }), wait: async () => {} },
    ),
    /boom/,
  );
  assert.equal(n, 2);

  // 收紧只能往下：错误说 99 次也不能突破策略
  let m = 0;
  await assert.rejects(
    retryThrottled(
      async () => {
        m++;
        throw new Error("boom");
      },
      { policy: { maxAttempts: 3, baseMs: 10, capMs: 10, maxWaitMs: 60_000 }, classify: () => ({ throttled: true, quota: false, maxAttempts: 99 }), wait: async () => {} },
    ),
    /boom/,
  );
  assert.equal(m, 3);
});

test("Retry-After 要求的等待超过预算：不硬等，直接失败", async () => {
  let n = 0;
  const waits: number[] = [];
  await assert.rejects(
    retryThrottled(
      async () => {
        n++;
        throw new Error("429");
      },
      {
        policy: { maxAttempts: 5, baseMs: 100, capMs: 200, maxWaitMs: 1_000 },
        classify: () => ({ throttled: true, quota: false, retryAfterMs: 120_000 }),
        wait: async (ms) => void waits.push(ms),
      },
    ),
    /429/,
  );
  assert.equal(n, 1, "等不起就别打第二次");
  assert.deepEqual(waits, [], "一次都不该等");
});

test("策略可被环境变量覆盖，脏值不生效", () => {
  const before = throttlePolicy("search");
  assert.equal(before.maxAttempts, 4, "默认值来自 THROTTLE.search");

  process.env.THROTTLE_SEARCH_MAX_WAIT_MS = "3000";
  process.env.THROTTLE_SEARCH_MAX_ATTEMPTS = "2";
  process.env.THROTTLE_SEARCH_BASE_MS = "abc"; // 脏值 → 保持默认
  process.env.THROTTLE_SEARCH_CAP_MS = "-5"; // 负数 → 保持默认
  try {
    const p = throttlePolicy("search");
    assert.equal(p.maxWaitMs, 3_000);
    assert.equal(p.maxAttempts, 2);
    assert.equal(p.baseMs, before.baseMs);
    assert.equal(p.capMs, before.capMs);
  } finally {
    delete process.env.THROTTLE_SEARCH_MAX_WAIT_MS;
    delete process.env.THROTTLE_SEARCH_MAX_ATTEMPTS;
    delete process.env.THROTTLE_SEARCH_BASE_MS;
    delete process.env.THROTTLE_SEARCH_CAP_MS;
  }

  // 每个调用点各自独立，不会串味
  assert.equal(throttlePolicy("crawl").maxWaitMs, 15_000);
  assert.equal(throttlePolicy("image").maxAttempts, 3);
  assert.equal(throttlePolicy("actors").maxWaitMs, 40_000);
});
