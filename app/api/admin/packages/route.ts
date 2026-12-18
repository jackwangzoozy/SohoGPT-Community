import { eq } from "drizzle-orm";
import { z } from "zod";
import { requireAdmin } from "@/lib/admin";
import { ensurePackages } from "@/lib/billing";
import { asSystem, authed, schema } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ uid }) => {
  await requireAdmin(uid);
  return Response.json({ packages: await ensurePackages() });
});

const Body = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(20),
  credits: z.number().int().min(1).max(10_000_000),
  priceCents: z.number().int().min(1).max(100_000_000),
  active: z.boolean(),
});

/** 改一个套餐（名称、积分、价格、上下架）。只改已有套餐，不新建。 */
export const PATCH = authed(async ({ req, uid }) => {
  await requireAdmin(uid);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const { id, ...patch } = parsed.data;
  const rows = await asSystem((tx) => tx.update(schema.creditPackages).set(patch).where(eq(schema.creditPackages.id, id)).returning());
  if (!rows.length) return Response.json({ error: "套餐不存在" }, { status: 404 });
  return Response.json({ ok: true, package: rows[0] });
});
