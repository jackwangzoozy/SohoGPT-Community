/**
 * /api/customers/research-batch（0059）
 *
 * POST { action:'preview'|'create'|'stop', companyId, customerIds?, jobId? }
 * GET  ?companyId=&jobId=（两者都必须给）
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { eq, inArray } from "drizzle-orm";
import { authed, schema } from "@/lib/tenancy";
import { createResearchJob, evaluateSelection, loadResearchJob } from "@/lib/customer-batch-research";
import { kickBatchResearchWorkers, stopResearchJob } from "@/lib/batch-research-queue";
import { summarizeResearchItems } from "@/lib/customer-batch-research-types";

const MAX_SELECTED = 50;
const Body = z.object({
  action: z.enum(["preview", "create", "stop"]),
  companyId: z.string().min(1),
  customerIds: z.array(z.string().min(1)).max(MAX_SELECTED).optional(),
  jobId: z.string().min(1).optional(),
  draftOptIn: z.boolean().optional(),
});
const safeError = (msg: string, code = 400) => NextResponse.json({ error: msg }, { status: code });

/** 从成员 evidence 取可读来源/摘要/切入点；不暴露 attempt 生命周期 */
/** 诊断码 → 人读中文；内部 JSON 仍留在 member/attempt 里做审计 */
const REASON_TEXT: Record<string, string> = {
  draft_null: "生成未通过质检，已记录",
  quality_blocked: "生成内容未通过质量检查",
  insufficient: "公开证据不足，暂未生成",
  cooling: "刚处理过，请稍后再试",
  held: "研究次数已用尽",
  upstream_error: "外部服务异常，可稍后重试",
};
function readReason(raw: string) {
  const text = String(raw ?? "");
  if (!/^[\{\[]/.test(text.trim())) return text;
  try {
    const j = JSON.parse(text) as { code?: string; detail?: string };
    const base = REASON_TEXT[String(j.code ?? "")] ?? "处理未完成";
    return j.detail ? `${base}（${String(j.detail).slice(0, 40)}）` : base;
  } catch { return "处理未完成"; }
}
/** 只展示公开可核查的来源：去掉 userinfo / 敏感 query / fragment */
function safeUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.username = ""; u.password = "";
    const drop = ["token", "key", "api_key", "access_token", "signature", "sig", "auth", "password", "session"];
    for (const k of [...u.searchParams.keys()]) if (drop.includes(k.toLowerCase())) u.searchParams.delete(k);
    u.hash = "";
    return u.toString();
  } catch { return null; }
}

function factsOf(member?: { evidence?: string | null; cutpoint?: string | null }) {
  if (!member) return {};
  let summary = "";
  let sources: string[] = [];
  try {
    const ev = JSON.parse(String(member.evidence ?? "{}")) as { summary?: string; sources?: string[] };
    summary = typeof ev.summary === "string" ? ev.summary.slice(0, 400) : "";
    const raw = Array.isArray(ev.sources) ? ev.sources.map((x) => typeof x === "string" ? x : String((x as { sourceUrl?: string })?.sourceUrl ?? "")) : [];
    sources = raw.map(safeUrl).filter((x): x is string => Boolean(x)).slice(0, 3);
  } catch { /* 旧数据非 JSON：不给来源，不猜 */ }
  return {
    ...(summary ? { summary } : {}),
    ...(sources.length ? { evidenceSources: sources } : {}),
    ...(member.cutpoint ? { cutpoint: String(member.cutpoint) } : {}),
  };
}

export const POST = authed(async ({ t, uid, req }) => {
  let raw: unknown;
  try { raw = await req.json(); } catch { return safeError("请求格式不对"); }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return safeError("参数不合法：companyId 必填，customerIds 为字符串数组且不超过 50 家");
  const { action, companyId } = parsed.data;
  if (!(await t.companies.get(companyId))) return safeError("品牌不存在", 404);

  const ids = [...new Set(parsed.data.customerIds ?? [])];

  if (action === "preview") {
    const verdicts = await evaluateSelection(t, companyId, ids, { draftOptIn: parsed.data.draftOptIn === true });
    return NextResponse.json({
      job: null,
      preview: {
        selected: ids.length,
        eligible: verdicts.filter((v) => v.status === "pending").length,
        reusable: verdicts.filter((v) => v.status === "reused" || v.status === "researched").length,
        insufficient: verdicts.filter((v) => v.status === "insufficient").length,
        skipped: verdicts.filter((v) => v.status === "skipped").length,
        items: verdicts.map((v) => ({ customerId: v.customerId, companyName: v.companyName, status: v.status, reason: v.reason })),
      },
    });
  }

  if (action === "create") {
    if (!ids.length) return safeError("没有选择客户");
    try {
      const { jobId, reused } = await createResearchJob(t, { userId: uid, companyId, customerIds: ids, draftOptIn: parsed.data.draftOptIn === true });
      if (!reused) kickBatchResearchWorkers().catch(() => {});
      return NextResponse.json({ job: await jobDto(t, companyId, jobId), reused });
    } catch (e) {
      const msg = String((e as Error)?.message ?? "");
      return safeError(/最多 50/.test(msg) ? "一次最多 50 家" : "创建任务失败，请稍后重试", 409);
    }
  }

  if (!parsed.data.jobId) return safeError("缺少 jobId");
  const ok = await stopResearchJob(t, companyId, parsed.data.jobId);
  if (!ok) return safeError("任务不存在或不属于该品牌", 404);
  return NextResponse.json({ job: await jobDto(t, companyId, parsed.data.jobId) });
});

export const GET = authed(async ({ t, req }) => {
  const url = new URL(req.url);
  const companyId = url.searchParams.get("companyId") ?? "";
  const jobId = url.searchParams.get("jobId") ?? "";
  if (!companyId) return safeError("缺少 companyId");
  if (!(await t.companies.get(companyId))) return safeError("品牌不存在", 404);

  // 指定 jobId：两者都必须给，且必须属于该品牌
  if (jobId) {
    const job = await jobDto(t, companyId, jobId);
    return job ? NextResponse.json({ job }) : safeError("任务不存在或不属于该品牌", 404);
  }
  // 只给 companyId（页面初次恢复）：先找活跃，再退回最近一条，空则 null
  const jobs = await t.batchResearchJobs.list({ where: eq(schema.batchResearchJobs.companyId, companyId) });
  const active = jobs.filter((j) => j.status === "running" || j.status === "stopping");
  const pick = active.sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))[0]
    ?? jobs.sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))[0];
  return NextResponse.json({ job: pick ? await jobDto(t, companyId, pick.id) : null });
});

async function jobDto(t: Parameters<typeof evaluateSelection>[0], companyId: string, jobId: string) {
  const found = await loadResearchJob(t, companyId, jobId);
  if (!found) return null;
  const ids = found.items.map((i) => i.customerId);
  const customers = ids.length ? await t.customers.list({ where: inArray(schema.customers.id, ids) }) : [];
  const memberIds = found.items.map((i) => i.membershipId).filter((id): id is string => typeof id === "string" && id.length > 0);
  const members = memberIds.length ? await t.batchMemberships.list({ where: inArray(schema.batchMemberships.id, memberIds) }) : [];
  const nameOf = new Map(customers.map((c) => [c.id, c.companyName]));
  const memberOf = new Map(members.filter((m) => m.companyId === companyId).map((m) => [m.id, m]));
  return {
    id: found.job.id, companyId: found.job.companyId, status: found.job.status,
    total: found.items.length,
    summary: summarizeResearchItems(found.items as never[]),
    draftOptIn: found.job.draftOptIn === true,
    items: found.items.map((i) => ({
      customerId: i.customerId, companyName: nameOf.get(i.customerId) ?? "",
      status: i.status, reason: readReason(i.reason), emailId: i.emailId ?? undefined,
      ...factsOf(memberOf.get(i.membershipId ?? "") as never),
    })),
  };
}
