import { z } from "zod";
import { open } from "@/lib/tenancy";
import { eq } from "drizzle-orm";
import { asSystem, schema } from "@/lib/tenancy";
import { issueCode, normalizeEmail, registerVerifyRequired } from "@/lib/verify-code";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({ email: z.string().trim().min(3).max(200), purpose: z.enum(["register", "reset"]).default("register") });

function clientIp(req: Request) {
  const xff = req.headers.get("x-forwarded-for");
  return xff ? xff.split(",")[0]!.trim() : req.headers.get("x-real-ip") || "";
}

/** 发送注册验证码。middleware 已按 IP 对 /api/auth/* 限流，这里再按邮箱冷却和按 IP 计数。 */
export const POST = open(async ({ req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "请输入有效的邮箱地址" }, { status: 400 });
  if (parsed.data.purpose === "reset") {
    // 重置密码：只给已注册的邮箱发；无论是否注册都回同样的结果，不暴露邮箱是否存在
    const email = normalizeEmail(parsed.data.email);
    const [u] = await asSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email)).limit(1));
    if (u) await issueCode(email, clientIp(req), "reset");
    return Response.json({ ok: true, cooldownSec: 60 });
  }
  const r = await issueCode(parsed.data.email, clientIp(req), "register");
  return Response.json({ ...r, required: registerVerifyRequired() });
});

/** 注册页用来决定要不要显示验证码输入框。 */
export const GET = open(async () => Response.json({ required: registerVerifyRequired() }));
