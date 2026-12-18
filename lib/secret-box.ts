/**
 * 用户在页面填写的邮箱授权码：AES-256-GCM 加密后存库。
 * 密钥须单独设置且长期保管。更换后将无法解密已保存的邮箱授权码。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const PREFIX = "v1:";

function key() {
  const raw = process.env.MAIL_SECRET_KEY;
  if (!raw || raw.trim().length < 32 || raw === process.env.SESSION_SECRET) throw new Error("请设置独立的 MAIL_SECRET_KEY（至少 32 字符）");
  return createHash("sha256").update(raw).digest();
}

export function sealSecret(plain: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}

/** 解不开（密钥换了、数据损坏）时返回空串，调用方按“缺授权码”处理。 */
export function openSecret(sealed: string) {
  if (!sealed || !sealed.startsWith(PREFIX)) return "";
  try {
    const buf = Buffer.from(sealed.slice(PREFIX.length), "base64");
    const decipher = createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}
