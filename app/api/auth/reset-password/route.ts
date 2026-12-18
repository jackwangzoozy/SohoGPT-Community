import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { hashPassword } from "@/lib/auth";
import { asSystem, open, schema } from "@/lib/tenancy";
import { consumeCode, normalizeEmail } from "@/lib/verify-code";

export const runtime = "nodejs";

const Body = z.object({
  email: z.string().email("请输入有效的邮箱地址"),
  code: z.string().trim(),
  password: z.string().min(6, "新密码至少 6 位"),
});

/** 忘记密码：邮箱验证码 + 新密码。成功后让用户重新登录。 */
export const POST = open(async ({ req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const email = normalizeEmail(parsed.data.email);
  await consumeCode(email, parsed.data.code, "reset");
  const passwordHash = await hashPassword(parsed.data.password);
  const rows = await asSystem((tx) => tx.update(schema.users).set({ passwordHash }).where(eq(schema.users.email, email)).returning({ id: schema.users.id }));
  if (!rows.length) return NextResponse.json({ error: "验证码已过期，请重新获取" }, { status: 400 });
  return NextResponse.json({ ok: true });
});
