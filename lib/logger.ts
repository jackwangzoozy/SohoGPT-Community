/** 结构化日志 + 字段脱敏。所有敏感字段在写日志前打码，避免 token/密码/授权码入日志。 */

const SENSITIVE = /authorization|cookie|code|password|passwd|token|api[_-]?key|apikey|secret|auth|set-cookie|signature/i;
const MASK = "***";

function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return MASK;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE.test(k) ? MASK : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

function serialize(parts: unknown[]): string {
  try {
    return parts
      .map((p) => (typeof p === "string" ? p : JSON.stringify(redact(p))))
      .join(" ");
  } catch {
    return parts.map((p) => (typeof p === "string" ? p : "[unserializable]")).join(" ");
  }
}

export const log = {
  info: (...args: unknown[]) => console.log(`[info] ${new Date().toISOString()}`, serialize(args)),
  warn: (...args: unknown[]) => console.warn(`[warn] ${new Date().toISOString()}`, serialize(args)),
  error: (...args: unknown[]) => console.error(`[error] ${new Date().toISOString()}`, serialize(args)),
};
