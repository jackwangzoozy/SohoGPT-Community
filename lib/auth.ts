import { sessionKey } from "./session-key";
import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import { cookies } from "next/headers";

const COOKIE = "sohobot_session";
/** Sessions always require an explicitly provisioned key. */
export const sessionSecretRequired = () => true;

function sessionSecret() {
  const v = sessionKey();
  if (!v) throw new Error("请设置 SESSION_SECRET（至少 32 个字符）");
  return v;
}

export async function hashPassword(pw: string) {
  return bcrypt.hash(pw, 10);
}
export async function verifyPassword(pw: string, hash: string) {
  return bcrypt.compare(pw, hash);
}

export async function createSession(userId: string) {
  const token = await signSession(userId);
  const jar = await cookies();
  jar.set(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
}

export async function destroySession() {
  const jar = await cookies();
  jar.delete(COOKIE);
}

/** 签发会话 JWT（createSession 与测试共用） */
export async function signSession(userId: string) {
  return new SignJWT({ sub: userId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("30d")
    .sign(sessionSecret());
}

export async function userIdFromToken(token: string | undefined | null): Promise<string | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionSecret(), { algorithms: ["HS256"] });
    return typeof payload.sub === "string" && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

function cookieFromHeader(header: string | null, name: string) {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/**
 * 从请求解出 userId。传入 Request 时直接读 Cookie 头（可在 Next 请求上下文之外调用，测试用）；
 * 不传时读 next/headers 的 cookies()。
 */
export async function userIdFromRequest(req?: Request): Promise<string | null> {
  if (req) return userIdFromToken(cookieFromHeader(req.headers.get("cookie"), COOKIE));
  const jar = await cookies();
  return userIdFromToken(jar.get(COOKIE)?.value);
}

export async function readSessionUserId(): Promise<string | null> {
  return userIdFromRequest();
}

export const SESSION_COOKIE = COOKIE;
