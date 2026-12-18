import { authed } from "@/lib/tenancy";
import { getStats } from "@/lib/stats";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 只读统计：GET /api/stats?days=30（7–90） */
export const GET = authed(async ({ uid, req }) => {
  const d = Number(new URL(req.url).searchParams.get("days") || 30);
  const days = Number.isFinite(d) ? Math.min(90, Math.max(7, Math.round(d))) : 30;
  return Response.json(await getStats(uid, days));
});
