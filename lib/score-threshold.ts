/** 合格线：默认值和取值规则只在这里定义一次。不依赖数据库和其他模块，前后端都能用。 */
export const DEFAULT_SCORE_THRESHOLD = 70;

/** 把任意输入变成 0–100 的整数合格线；不合法时用 fallback（默认 70 = A+B 档）。 */
export function clampThreshold(value: unknown, fallback = DEFAULT_SCORE_THRESHOLD) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}
