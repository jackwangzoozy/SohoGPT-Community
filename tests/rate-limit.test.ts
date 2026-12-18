import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { rateLimit, resetRateLimits, LIMITS } from "../lib/rate-limit";

// 限流器是进程内单例，测试间重置避免串扰
beforeEach(() => resetRateLimits());

test("未超过阈值时全部放行，remaining 递减", () => {
  const limit = LIMITS.chat.limit();
  for (let i = 0; i < limit; i++) {
    const r = rateLimit("chat", "u1");
    assert.equal(r.ok, true);
    assert.equal(r.remaining, limit - 1 - i);
  }
});

test("超过阈值后返回 429（ok=false）并给出 Retry-After", () => {
  const limit = LIMITS.chat.limit();
  for (let i = 0; i < limit; i++) rateLimit("chat", "u1");
  const r = rateLimit("chat", "u1");
  assert.equal(r.ok, false);
  assert.ok(r.retryAfter >= 1, `retryAfter=${r.retryAfter}`);
});

test("不同主体互不影响（A 打满不影响 B）", () => {
  const limit = LIMITS.auth.limit();
  for (let i = 0; i < limit; i++) rateLimit("auth", "ip-A");
  assert.equal(rateLimit("auth", "ip-A").ok, false);
  assert.equal(rateLimit("auth", "ip-B").ok, true);
});

test("不同限流项互不影响（auth 打满不影响 chat）", () => {
  const limit = LIMITS.auth.limit();
  for (let i = 0; i < limit; i++) rateLimit("auth", "ip-A");
  assert.equal(rateLimit("chat", "user-1").ok, true);
});

test("RATE_LIMIT_ENABLED=off 时一律放行", () => {
  process.env.RATE_LIMIT_ENABLED = "off";
  try {
    for (let i = 0; i < 1000; i++) rateLimit("chat", "u1");
    assert.equal(rateLimit("chat", "u1").ok, true);
  } finally {
    delete process.env.RATE_LIMIT_ENABLED;
  }
});

test("阈值可通过环境变量覆盖", () => {
  process.env.RATE_LIMIT_CHAT_PER_MIN = "3";
  try {
    rateLimit("chat", "u1");
    rateLimit("chat", "u1");
    rateLimit("chat", "u1");
    assert.equal(rateLimit("chat", "u1").ok, false);
  } finally {
    delete process.env.RATE_LIMIT_CHAT_PER_MIN;
  }
});
