/**
 * API 密钥保险箱。
 *
 * 规则（PRD 第十一章）：
 * - 原文只在新增 / 更换时进入服务端一次，落库前用 AES-256-GCM 加密（复用 lib/secret-box）。
 * - 前端只拿到末四位提示；任何接口都不返回原文。
 * - 日志、错误信息、请求记录里不得出现完整密钥。
 * - 删除账户时凭据级联删除；账本与调用记录保留，但不再引用已删密钥的明文。
 */
import { createHash } from "node:crypto";
import { openSecret, sealSecret } from "@/lib/secret-box";

/** 加密后的密文 + 前端可见提示（末四位） */
export function sealApiKey(raw: string) {
  const key = String(raw || "").trim();
  if (!key) throw Object.assign(new Error("API Key 不能为空"), { status: 400 });
  return { cipher: sealSecret(key), hint: maskKey(key) };
}

/** 解出原文；解不开（密钥轮换 / 数据损坏）返回空串，调用方按「缺密钥」处理 */
export function openApiKey(cipher: string) {
  return openSecret(String(cipher || ""));
}

/** 只显示末四位。短密钥（<8 位）整体打码，避免泄漏 */
export function maskKey(raw: string) {
  const key = String(raw || "");
  if (key.length < 8) return "••••";
  return `••••${key.slice(-4)}`;
}

/**
 * 密钥指纹：同一供应商下两个 Key 指纹相同 → 同一个账户，拒绝重复添加。
 * 用它而不是「解出来比原文」，是为了不必把明文密钥读进内存做比较。
 */
export function keyFingerprint(raw: string) {
  return createHash("sha256").update(String(raw || "").trim()).digest("hex").slice(0, 16);
}

/** 日志 / 事件里用的安全描述：只留供应商与账户名，不带密钥 */
export function safeAccountLabel(input: { providerLabel: string; name: string; hint?: string }) {
  return `${input.providerLabel} · ${input.name}${input.hint ? `（${input.hint}）` : ""}`;
}
