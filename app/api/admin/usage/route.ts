import { requireAdmin } from "@/lib/admin";
import { authed } from "@/lib/tenancy";
import { loadUsageReport } from "@/lib/usage-report";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 管理后台「用量与状态」：GET /api/admin/usage?days=7|30 */
export const GET = authed(async ({ uid, req }) => {
  await requireAdmin(uid);
  const raw = Number(new URL(req.url).searchParams.get("days") || 7);
  const days = Number.isFinite(raw) ? Math.min(90, Math.max(1, Math.round(raw))) : 7;
  return Response.json(await loadUsageReport(days));
});
