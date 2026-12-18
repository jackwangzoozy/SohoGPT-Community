/**
 * 内存滑动窗口限流（单实例）。
 * 多实例/分布式部署时需替换为 Redis 等共享存储（见下方 TODO）。
 */

type Window = { start: number; count: number };

const g = globalThis as unknown as { __sohobotRl?: Map<string, Window> };

function store(): Map<string, Window> {
  if (!g.__sohobotRl) g.__sohobotRl = new Map();
  return g.__sohobotRl;
}

function enabled(): boolean {
  return process.env.RATE_LIMIT_ENABLED !== "off";
}

const num = (v: string | undefined, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

/** 各限流项（可通过环境变量覆盖阈值）。窗口固定 60s。 */
export const LIMITS = {
  // /api/auth/* 按 IP：防刷验证码/撞库
  auth: { limit: () => num(process.env.RATE_LIMIT_AUTH_PER_MIN, 30), key: "auth" },
  // /api/chat 按用户：防模型成本被刷爆（阈值高于并发测试的 20，留足余量）
  chat: { limit: () => num(process.env.RATE_LIMIT_CHAT_PER_MIN, 60), key: "chat" },
  // /api/customers 按用户：防批量拉取
  customers: { limit: () => num(process.env.RATE_LIMIT_CUSTOMERS_PER_MIN, 120), key: "customers" },
} as const;

export type RateLimitKey = keyof typeof LIMITS;

export interface RateResult {
  ok: boolean;
  remaining: number;
  retryAfter: number; // 秒
}

/**
 * 对某个限流项检查一次请求。
 * key 形如 `${LIMITS[x].key}:${主体}`，例如 `auth:1.2.3.4`、`chat:user_123`。
 */
export function rateLimit(kind: RateLimitKey, subject: string): RateResult {
  if (!enabled()) return { ok: true, remaining: Number.POSITIVE_INFINITY, retryAfter: 0 };

  const limit = LIMITS[kind].limit();
  const key = `${LIMITS[kind].key}:${subject}`;
  const now = Date.now();
  const m = store();
  const w = m.get(key);

  if (!w || now - w.start >= 60_000) {
    m.set(key, { start: now, count: 1 });
    return { ok: true, remaining: limit - 1, retryAfter: 0 };
  }

  if (w.count >= limit) {
    const retryAfter = Math.max(1, Math.ceil((w.start + 60_000 - now) / 1000));
    return { ok: false, remaining: 0, retryAfter };
  }

  w.count += 1;
  return { ok: true, remaining: limit - w.count, retryAfter: 0 };
}

/** 测试与手动重置用 */
export function resetRateLimits() {
  store().clear();
}
