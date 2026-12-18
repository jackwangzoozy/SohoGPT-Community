import { asSystem, authed, schema } from "@/lib/tenancy";
import { and, eq } from "drizzle-orm";
import { addCredits } from "@/lib/billing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 充值码兑换：输入一次性码 → 加积分 */
export const POST = authed(async ({ uid, req }) => {
  const body = (await req.json().catch(() => null)) as { code?: string } | null;
  const code = (body?.code || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{8,32}$/.test(code)) return Response.json({ error: "充值码格式不正确" }, { status: 400 });

  // 系统级：兑换码是全局表。认领（used_by='' → 当前用户）与加积分在同一事务，并发兑换只有一次成功
  return asSystem(async (tx) => {
    const [claimed] = await tx
      .update(schema.redeemCodes)
      .set({ usedBy: uid, usedAt: new Date() })
      .where(and(eq(schema.redeemCodes.code, code), eq(schema.redeemCodes.usedBy, "")))
      .returning({ credits: schema.redeemCodes.credits });
    if (!claimed) {
      const [exists] = await tx
        .select({ id: schema.redeemCodes.id })
        .from(schema.redeemCodes)
        .where(eq(schema.redeemCodes.code, code))
        .limit(1);
      return exists
        ? Response.json({ error: "该充值码已被使用" }, { status: 409 })
        : Response.json({ error: "充值码不存在" }, { status: 404 });
    }
    const result = await addCredits(tx, uid, claimed.credits, "redeem", `兑换充值码 ${code}：${claimed.credits} 积分`);
    return Response.json({ ok: true, added: result.added, balance: result.balance });
  });
});
