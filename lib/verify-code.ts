import { sessionKey } from "./session-key";
import { sendGuard } from "./mail-mode";
/**
 * 注册邮箱验证码。
 * - 6 位数字，10 分钟有效，只存哈希；同一邮箱 60 秒内只能发一次、一天最多 10 次；同一 IP 一小时最多 20 次。
 * - 一个验证码最多试 5 次，错满作废。
 * - 系统发信邮箱用 SYSTEM_SMTP_*（建议 163：smtp.163.com / 465 / 账号 / 授权码）。
 * - 是否强制验证：REGISTER_VERIFY=email 开、=off 关；不设时生产环境（NODE_ENV=production）默认开。
 */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { asSystem, schema } from "@/lib/tenancy";

const TTL_MS = 10 * 60 * 1000;
const COOLDOWN_MS = 60 * 1000;
const MAX_PER_EMAIL_DAY = 10;
const MAX_PER_IP_HOUR = 20;
const MAX_ATTEMPTS = 5;

export function registerVerifyRequired() {
  const v = (process.env.REGISTER_VERIFY || "").trim().toLowerCase();
  if (v === "off" || v === "0" || v === "false") return false;
  if (v === "email" || v === "on" || v === "1") return true;
  return process.env.NODE_ENV === "production";
}

export function systemMailConfigured() {
  return Boolean(process.env.SYSTEM_SMTP_HOST && process.env.SYSTEM_SMTP_USER && process.env.SYSTEM_SMTP_PASS);
}

function hashCode(email: string, code: string) {
  if (!sessionKey()) fail("会话密钥未配置", 503);
  return createHash("sha256").update(`${email}:${code}:${process.env.SESSION_SECRET}`).digest("hex");
}

export function normalizeEmail(email: string) {
  return (email || "").trim().toLowerCase();
}

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

/** 测试可替换发信函数。 */
let sender: (to: string, code: string, purpose?: CodePurpose) => Promise<void> = sendWithSystemSmtp;
export function setCodeSenderForTest(fn: ((to: string, code: string, purpose?: CodePurpose) => Promise<void>) | null) {
  sender = fn ?? sendWithSystemSmtp;
}

async function sendWithSystemSmtp(to: string, code: string, purpose: CodePurpose = "register") {
  if (sendGuard().mode !== "live" || !systemMailConfigured()) {
    fail("系统验证码发信未启用，请联系管理员", 503);
  }
  const port = Number(process.env.SYSTEM_SMTP_PORT) || 465;
  const { default: nodemailer } = await import("nodemailer");
  const transport = nodemailer.createTransport({
    host: process.env.SYSTEM_SMTP_HOST,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user: process.env.SYSTEM_SMTP_USER!, pass: process.env.SYSTEM_SMTP_PASS! },
    connectionTimeout: 15000,
    socketTimeout: 30000,
  });
  const from = process.env.SYSTEM_SMTP_FROM || process.env.SYSTEM_SMTP_USER!;
  await transport.sendMail({
    from,
    to,
    subject: purpose === "reset" ? `SohoGPT2.0 重置密码验证码：${code}` : `SohoGPT2.0 注册验证码：${code}`,
    text: `你的${purpose === "reset" ? "重置密码" : "注册"}验证码是 ${code}，10 分钟内有效。\n\n如果不是你本人操作，请忽略这封邮件。`,
  });
  transport.close();
}

export type CodePurpose = "register" | "reset";

export async function issueCode(rawEmail: string, ip: string, purpose: CodePurpose = "register") {
  const email = normalizeEmail(rawEmail);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("请输入有效的邮箱地址");
  const now = Date.now();
  const recent = await asSystem((tx) =>
    tx.select().from(schema.emailCodes).where(and(eq(schema.emailCodes.email, email), gte(schema.emailCodes.createdAt, new Date(now - 24 * 3600 * 1000)))).orderBy(desc(schema.emailCodes.createdAt)),
  );
  const last = recent[0];
  if (last && now - last.createdAt.getTime() < COOLDOWN_MS) {
    const wait = Math.ceil((COOLDOWN_MS - (now - last.createdAt.getTime())) / 1000);
    fail(`发送太频繁，请 ${wait} 秒后再试`, 429);
  }
  if (recent.length >= MAX_PER_EMAIL_DAY) fail("这个邮箱今天获取验证码次数太多，请明天再试", 429);
  if (ip) {
    const [row] = await asSystem((tx) =>
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.emailCodes)
        .where(and(eq(schema.emailCodes.ip, ip), gte(schema.emailCodes.createdAt, new Date(now - 3600 * 1000)))),
    );
    if ((row?.n ?? 0) >= MAX_PER_IP_HOUR) fail("请求太频繁，请稍后再试", 429);
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await sender(email, code, purpose);
  await asSystem((tx) =>
    tx.insert(schema.emailCodes).values({
      id: crypto.randomUUID(),
      email,
      purpose,
      codeHash: hashCode(email, code),
      ip: ip.slice(0, 64),
      attempts: 0,
      expiresAt: new Date(now + TTL_MS),
      createdAt: new Date(now),
    }),
  );
  return { ok: true as const, cooldownSec: COOLDOWN_MS / 1000 };
}

/** 校验并作废验证码。错误时抛 400。 */
export async function consumeCode(rawEmail: string, rawCode: string, purpose: CodePurpose = "register") {
  const email = normalizeEmail(rawEmail);
  const code = (rawCode || "").trim();
  if (!/^\d{6}$/.test(code)) fail("请输入 6 位验证码");
  const [row] = await asSystem((tx) =>
    tx.select().from(schema.emailCodes).where(and(eq(schema.emailCodes.email, email), eq(schema.emailCodes.purpose, purpose))).orderBy(desc(schema.emailCodes.createdAt)).limit(1),
  );
  if (!row || row.expiresAt.getTime() < Date.now()) fail("验证码已过期，请重新获取");
  if (row.attempts >= MAX_ATTEMPTS) fail("验证码错误次数太多，请重新获取");
  const a = Buffer.from(row.codeHash);
  const b = Buffer.from(hashCode(email, code));
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    await asSystem((tx) => tx.update(schema.emailCodes).set({ attempts: sql`${schema.emailCodes.attempts} + 1` }).where(eq(schema.emailCodes.id, row.id)));
    fail("验证码不正确");
  }
  await asSystem((tx) => tx.delete(schema.emailCodes).where(and(eq(schema.emailCodes.email, email), eq(schema.emailCodes.purpose, purpose))));
}
