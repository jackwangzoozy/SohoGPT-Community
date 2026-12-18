import { and, eq, desc } from "drizzle-orm";
import { authed, schema } from "@/lib/tenancy";
import { buildTimeline, deleteCustomer, findDuplicates, decorateForBoard } from "@/lib/customers";
import { sourcesFor } from "@/lib/actors/views";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 客户详情 + 聚合时间线（往来邮件 / 阶段变更 / 托管动作 / 采集证据）+ 疑似重复客户 */
export const GET = authed<{ id: string }>(async ({ t, uid, params, req }) => {
  const c = await t.customers.get(params.id);
  if (!c) return Response.json({ error: "客户不存在" }, { status: 404 });
  const companyId = new URL(req.url).searchParams.get("companyId") || "";
  if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "品牌不存在" }, { status: 404 });
  const visible = companyId ? (await decorateForBoard(uid, [c], companyId))[0]! : c;
  const [timeline, duplicates, sources] = await Promise.all([buildTimeline(uid, c), findDuplicates(uid, c), sourcesFor(uid, c.id)]);
  return Response.json({
    customer: { ...visible, altEmails: JSON.parse(c.altEmails) as unknown, altWebsites: JSON.parse(c.altWebsites) as unknown, tags: JSON.parse(c.tags) as unknown },
    assessments: (await t.leadAssessments.list({ where: and(eq(schema.leadAssessments.customerId, c.id), companyId ? eq(schema.leadAssessments.companyId, companyId) : undefined), orderBy: desc(schema.leadAssessments.createdAt), limit: 20 })).map(a => ({
      id: a.id, companyId: a.companyId, campaignId: a.campaignId, product: a.product, buyerTypes: a.buyerTypes,
      threshold: a.threshold, score: a.score, qualified: a.qualified, reason: a.reason, manual: a.manual,
      source: a.source, ruleVersion: a.ruleVersion, evidenceVersion: a.evidenceVersion, createdAt: a.createdAt,
    })),
    sources,
    timeline,
    duplicates: duplicates.map((d) => ({
      id: d.customer.id,
      companyName: d.customer.companyName,
      email: d.customer.email,
      website: d.customer.website,
      stage: d.customer.stage,
      reasons: d.reasons,
    })),
  });
});

export const DELETE = authed<{ id: string }>(async ({ uid, params }) => {
  if (!(await deleteCustomer(uid, params.id))) return Response.json({ error: "客户不存在" }, { status: 404 });
  return Response.json({ ok: true });
});
