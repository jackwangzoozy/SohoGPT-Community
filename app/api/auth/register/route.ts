import { NextResponse } from "next/server";
import { hashPassword, createSession } from "@/lib/auth";
import { asSystem, open, schema } from "@/lib/tenancy";
import { signupCredits } from "@/lib/billing";
import { consumeCode, registerVerifyRequired } from "@/lib/verify-code";
import { z } from "zod";
import { eq } from "drizzle-orm";

export const runtime = "nodejs";

const Body = z.object({
  email: z.string().email("请输入有效的邮箱地址"),
  password: z.string().min(6, "密码至少 6 位"),
  name: z.string().trim().default(""),
  company: z.string().trim().default(""),
  position: z.string().trim().default(""),
  code: z.string().trim().default(""),
});

export const POST = open(async ({ req }) => {
  // zod 默认丢弃未声明字段：请求体里塞 credits / id 不会生效
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  }
  const { email, password, name, company, position, code } = parsed.data;
  const normalized = email.trim().toLowerCase();
  // 先查重再核验证码，避免已注册的邮箱白白消耗验证码
  const [taken] = await asSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, normalized)).limit(1));
  if (taken) return NextResponse.json({ error: "该邮箱已注册" }, { status: 409 });
  if (registerVerifyRequired()) await consumeCode(normalized, code, "register");

  const user = {
    id: crypto.randomUUID(),
    email: normalized,
    passwordHash: await hashPassword(password),
    name,
    company,
    position,
    credits: signupCredits(),
    tokensUsed: 0,
    createdAt: new Date(),
  };
  // 系统级：新用户还没有租户身份；email 唯一约束保证并发注册不会重复
  const inserted = await asSystem(async (tx) => {
    const rows = await tx.insert(schema.users).values(user).onConflictDoNothing({ target: schema.users.email }).returning({ id: schema.users.id });
    // 赠送积分记一条流水，用户在积分明细里能看到来源
    if (rows.length && user.credits > 0) {
      await tx.insert(schema.transactions).values({
        id: crypto.randomUUID(),
        userId: user.id,
        kind: "gift",
        delta: user.credits,
        balanceAfter: user.credits,
        note: "新用户注册赠送",
        createdAt: new Date(),
      });
    }
    return rows;
  });
  if (!inserted.length) return NextResponse.json({ error: "该邮箱已注册" }, { status: 409 });
  await createSession(user.id);
  return NextResponse.json({ ok: true, credits: user.credits });
});
