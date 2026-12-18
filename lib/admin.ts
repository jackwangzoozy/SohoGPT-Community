/**
 * 管理员：ADMIN_EMAILS（逗号分隔）里的账号可以进管理后台。
 * 管理接口全部走 asSystem 跨租户读写，所以入口只认登录态 + 邮箱白名单，不认任何请求头或参数。
 */
import { eq } from "drizzle-orm";
import { asSystem, schema } from "@/lib/tenancy";

export function adminEmails() {
  return (process.env.ADMIN_EMAILS || "")
    .split(/[,，\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminEmail(email: string | null | undefined) {
  const e = (email || "").trim().toLowerCase();
  return Boolean(e) && adminEmails().includes(e);
}

export async function isAdminUser(userId: string) {
  const [u] = await asSystem((tx) => tx.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId)).limit(1));
  return isAdminEmail(u?.email);
}

/** 管理接口第一行调用：未登录由 authed() 返回 401，非管理员这里抛 403。 */
export async function requireAdmin(userId: string) {
  if (!(await isAdminUser(userId))) throw Object.assign(new Error("无管理员权限"), { status: 403 });
}
