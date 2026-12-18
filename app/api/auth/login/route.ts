import { NextResponse } from "next/server";
import { verifyPassword, createSession } from "@/lib/auth";
import { asSystem, open, schema } from "@/lib/tenancy";
import { eq } from "drizzle-orm";
import { z } from "zod";

export const runtime = "nodejs";

const Body = z.object({
  email: z.string().email("请输入有效的邮箱地址"),
  password: z.string().min(1, "请输入密码"),
});

export const POST = open(async ({ req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  }
  const email = parsed.data.email.trim().toLowerCase();
  // 系统级：登录前还不知道 userId，只能按邮箱查（只取校验所需的两列）
  const [user] = await asSystem((tx) =>
    tx
      .select({ id: schema.users.id, passwordHash: schema.users.passwordHash })
      .from(schema.users)
      .where(eq(schema.users.email, email))
      .limit(1),
  );
  // 统一报错，避免邮箱枚举
  if (!user || !(await verifyPassword(parsed.data.password, user.passwordHash))) {
    return NextResponse.json({ error: "邮箱或密码错误" }, { status: 401 });
  }
  await createSession(user.id);
  return NextResponse.json({ ok: true });
});
