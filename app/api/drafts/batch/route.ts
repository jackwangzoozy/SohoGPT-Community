import { authed } from "@/lib/tenancy";
import { z } from "zod";
import {
  createBatchDraftJob, batchDraftJobView, stopBatchDraftJob, latestOpenBatchDraftJob,
} from "@/lib/batch-draft-queue";
import { isCustomerResearchMode, type CustomerResearchMode } from "@/lib/customer-research-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  action: z.enum(["create", "stop"]),
  companyId: z.string().optional(),
  jobId: z.string().optional(),
  customerIds: z.array(z.string()).max(5000).optional(),
  researchMode: z.custom<CustomerResearchMode>((v) => isCustomerResearchMode(v)).optional(),
  /** 本批次允许花在平台补查上的美元上限；0 = 不限 */
  budgetCapUsd: z.number().min(0).max(500).optional(),
});

/**
 * 批量起草队列（0119）。
 *
 * 以前是浏览器逐家调 `/api/drafts`，前端只等 16 秒就放弃，于是任务停在「处理中」，
 * 必须人工反复点。现在浏览器只建任务，推进交给后台 worker（lib/engine.ts 的 tick）。
 */
export const POST = authed(async ({ uid, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const b = parsed.data;

  if (b.action === "stop") {
    if (!b.jobId) return Response.json({ error: "缺少任务编号" }, { status: 400 });
    const ok = await stopBatchDraftJob(uid, b.jobId);
    if (!ok) return Response.json({ error: "任务不存在" }, { status: 404 });
    return Response.json({ ok: true, job: await batchDraftJobView(uid, b.jobId) });
  }

  if (!b.companyId) return Response.json({ error: "请先选择发信品牌" }, { status: 400 });
  if (!b.customerIds?.length) return Response.json({ error: "没有选择客户" }, { status: 400 });

  try {
    const created = await createBatchDraftJob(uid, b.companyId, b.customerIds, b.researchMode, b.budgetCapUsd ?? 0);
    if (!created.jobId) {
      return Response.json({
        ok: true, jobId: "", total: 0, rejected: created.rejected,
        message: `选中的 ${created.rejected} 位客户都不需要起草：缺邮箱、已联系过、在禁止联系名单里，或你已标记为不是目标客户。`,
      });
    }
    return Response.json({
      ok: true, jobId: created.jobId, total: created.total, rejected: created.rejected,
      job: await batchDraftJobView(uid, created.jobId),
    });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : "任务创建失败" }, { status: 400 });
  }
});

/** 查进度：带 jobId 查指定任务；只带 companyId 时找回最近一个还没跑完的任务。 */
export const GET = authed(async ({ uid, req }) => {
  const url = new URL(req.url);
  const jobId = url.searchParams.get("jobId") || "";
  const companyId = url.searchParams.get("companyId") || "";
  if (jobId) {
    const job = await batchDraftJobView(uid, jobId);
    if (!job) return Response.json({ error: "任务不存在" }, { status: 404 });
    return Response.json({ ok: true, job });
  }
  if (!companyId) return Response.json({ error: "缺少 companyId 或 jobId" }, { status: 400 });
  const open = await latestOpenBatchDraftJob(uid, companyId);
  return Response.json({ ok: true, job: open });
});
