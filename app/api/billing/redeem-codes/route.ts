import { timingSafeEqual } from "node:crypto";
import { asSystem, authed, schema } from "@/lib/tenancy";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 生成充值码（仅持有 REDEEM_ADMIN_KEY 的运营者可用）。
 * 生成后把码给用户，用户在「个人中心 → 兑换充值码」输入即到账。
 */
const Body = z.object({ credits: z.number().int().min(1).max(100000), count: z.number().int().min(1).max(50).default(1) });

function sameKey(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const POST = authed(async ({ req }) => {
  const adminKey = process.env.REDEEM_ADMIN_KEY;
  if (!adminKey) return Response.json({ error: "未配置 REDEEM_ADMIN_KEY，无法生成充值码" }, { status: 503 });
  if (!sameKey(req.headers.get("x-admin-key") ?? "", adminKey)) {
    return Response.json({ error: "无权限生成充值码" }, { status: 403 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });

  const codes: string[] = [];
  for (let i = 0; i < parsed.data.count; i++) {
    // 原实现 6 字节只生成 6 位码，而兑换接口要求 8–32 位，生成的码无法兑换；改为 12 位
    const code = Array.from(crypto.getRandomValues(new Uint8Array(12)))
      .map((b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32])
      .join("");
    codes.push(code);
  }
  // 系统级：兑换码是全局表
  await asSystem((tx) =>
    tx.insert(schema.redeemCodes).values(
      codes.map((code) => ({ id: crypto.randomUUID(), code, credits: parsed.data.credits, createdAt: new Date() })),
    ),
  );

  return Response.json({ ok: true, codes, credits: parsed.data.credits });
});
