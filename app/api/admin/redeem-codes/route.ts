import { desc } from "drizzle-orm";
import { z } from "zod";
import { requireAdmin } from "@/lib/admin";
import { asSystem, authed, schema } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ uid }) => {
  await requireAdmin(uid);
  const codes = await asSystem((tx) => tx.select().from(schema.redeemCodes).orderBy(desc(schema.redeemCodes.createdAt)).limit(200));
  return Response.json({ codes });
});

const Body = z.object({ credits: z.number().int().min(1).max(100000), count: z.number().int().min(1).max(50).default(1) });

/** 生成充值码（和 /api/billing/redeem-codes 同一套码，这里按登录的管理员授权，不用密钥头）。 */
export const POST = authed(async ({ req, uid }) => {
  await requireAdmin(uid);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "积分 1–100000，数量 1–50" }, { status: 400 });
  const codes = Array.from({ length: parsed.data.count }, () =>
    Array.from(crypto.getRandomValues(new Uint8Array(12)))
      .map((b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32])
      .join(""),
  );
  await asSystem((tx) =>
    tx.insert(schema.redeemCodes).values(codes.map((code) => ({ id: crypto.randomUUID(), code, credits: parsed.data.credits, createdAt: new Date() }))),
  );
  return Response.json({ ok: true, codes, credits: parsed.data.credits });
});
