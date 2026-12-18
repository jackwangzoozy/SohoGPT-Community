import { requireAdmin } from "@/lib/admin";
import { authed } from "@/lib/tenancy";
import { loadJobUsage } from "@/lib/usage-report";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 单个托管任务的消耗明细：GET /api/admin/usage/{campaignId} */
export const GET = authed<{ jobId: string }>(async ({ uid, params }) => {
  await requireAdmin(uid);
  return Response.json(await loadJobUsage(params.jobId));
});
