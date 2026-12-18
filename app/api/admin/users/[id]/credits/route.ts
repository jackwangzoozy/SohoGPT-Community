import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { requireAdmin } from "@/lib/admin";
import { adminAdjustCredits } from "@/lib/billing";
import { asSystem, authed, schema } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 这个用户最近 100 条积分流水。 */
export const GET = authed<{ id: string }>(async ({ params, uid }) => {
  await requireAdmin(uid);
  const rows = await asSystem((tx) =>
    tx.select().from(schema.transactions).where(eq(schema.transactions.userId, params.id)).orderBy(desc(schema.transactions.createdAt)).limit(100),
  );
  return Response.json({ transactions: rows });
});

const Body = z.object({ delta: z.number().int(), note: z.string().max(200).default("") });

/** 加（正数）或扣（负数）积分，记 admin 流水。 */
export const POST = authed<{ id: string }>(async ({ req, params, uid }) => {
  await requireAdmin(uid);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success || parsed.data.delta === 0) return Response.json({ error: "请输入非 0 的整数" }, { status: 400 });
  const r = await adminAdjustCredits(params.id, parsed.data.delta, parsed.data.note || `管理员${parsed.data.delta > 0 ? "赠送" : "扣减"}（${uid.slice(0, 8)}）`);
  return Response.json({ ok: true, ...r });
});
