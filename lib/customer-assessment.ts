import { createHash } from "node:crypto";
import { tenant, httpError, type TenantRepos } from "./tenancy";
import { loadResearchSources, researchIdentityKey, type ResearchScope } from "./research";
import { assessLead } from "./lead-assessment";
import { clampThreshold } from "./score-threshold";
import { eq } from "drizzle-orm";
import { schema } from "./db";

export const ASSESSMENT_VERSION = "company-fit-v1";
export type AssessmentContext = {
  companyId: string; product: string; buyerTypes: string[]; threshold: number;
  campaignId?: string; source: string; duplicate?: boolean; doNotContact?: boolean;
};

/** 缺上下文就待评估，不调用正式评分；所有正式入口调用同一份 assessLead，权重不变。 */
export async function assessCustomer(userId: string, customerId: string, context: AssessmentContext, scope?: ResearchScope) {
  const t = tenant(userId);
  if (!context.companyId || !context.product.trim() || !context.buyerTypes.some(s => s.trim())) return null;
  if (!(await t.companies.get(context.companyId))) throw httpError(404, "评估所属品牌不存在");
  const loaded = await loadResearchSources(userId, customerId, scope);
  if (!loaded) return null;
  const options = { ...context, threshold: clampThreshold(context.threshold) };
  const result = await assessLead(loaded, options);
  const evidence = JSON.stringify({ sources: loaded.sources, company: loaded.customer.companyName, country: loaded.customer.country, notes: loaded.customer.notes });
  const evidenceVersion = createHash("sha256").update(evidence).digest("hex");
  const manual = ["user", "user_reject"].includes(loaded.customer.qualifiedBy);
  const reason = !result.screened.qualified && result.screened.reasons.length ? result.screened.reasons.join("、") : result.screened.scored.reason;
  const assessment = {
    id: crypto.randomUUID(), customerId, companyId: context.companyId, campaignId: context.campaignId || "",
    product: context.product, buyerTypes: JSON.stringify(context.buyerTypes), threshold: options.threshold,
    score: result.screened.scored.score, qualified: manual ? loaded.customer.qualifiedBy === "user" : result.screened.qualified,
    reason: loaded.customer.qualifiedBy === "user_reject" ? "你标记为不是目标客户" : manual ? `你改判合格（系统原判：${reason}）` : reason, manual, source: context.source,
    ruleVersion: ASSESSMENT_VERSION, evidenceVersion, evidence, researchSnapshot: JSON.stringify(result.research), createdAt: new Date(),
  };
  await t.atomic(async (s, tx) => {
    await tx.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.id, customerId)).for("update");
    const current = await s.customers.get(customerId);
    if (!current) throw httpError(409, "客户资料已变化，请刷新后重试");
    if (scope?.customerKey && (researchIdentityKey(current) !== scope.customerKey || current.website !== scope.website && current.website !== scope.inputWebsite)) throw httpError(409, "客户身份或官网已变化，本次未保存过期评估");
    if (["user", "user_reject"].includes(current.qualifiedBy)) {
      assessment.manual = true;
      assessment.qualified = current.qualifiedBy === "user";
      assessment.reason = current.qualifiedBy === "user" ? `你改判合格（系统原判：${reason}）` : "你标记为不是目标客户";
    }
    await s.leadAssessments.insert(assessment);
    // 人工改判始终保留。系统新分数进入历史，不偷偷改掉人工判断的理由。
    if (current?.qualifiedBy === "user") {
      if (current.qualified !== true) await s.customers.update(customerId, { qualified: true, fitReason: assessment.reason, updatedAt: new Date() });
    } else if (current?.qualifiedBy !== "user_reject") {
      await s.customers.update(customerId, { fitScore: assessment.score, qualified: assessment.qualified, fitReason: assessment.reason, updatedAt: new Date() });
    }
  });
  return { ...result, assessment };
}

/** 看板只展示明确品牌下的评估。旧任务分数可读，但明确标成旧快照，不冒充新评估。 */
export async function boardAssessments(t: TenantRepos, companyId: string) {
  const history = await t.leadAssessments.list();
  const campaigns = new Map((await t.campaigns.list()).map(c => [c.id, c]));
  const jobs = await t.campaignJobs.list();
  const result = new Map<string, { score: number; qualified: boolean; reason: string; label: string; product: string; threshold: number; assessmentId: string | null; at: Date }>();
  for (const a of history.filter(a => !companyId || a.companyId === companyId).sort((a,b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    result.set(a.customerId, { ...a, label: `${a.manual ? "人工改判" : "客户匹配"} · ${a.product} · 合格线 ${a.threshold}`, assessmentId: a.id, at: a.createdAt });
  }
  // 没有品牌筛选时不能拿不同品牌的分数混成一个全局分。
  if (!companyId) return new Map();
  for (const j of jobs.sort((a,b) => b.createdAt.getTime() - a.createdAt.getTime())) {
    const c = campaigns.get(j.campaignId);
    if (result.has(j.customerId) || c?.companyId !== companyId || j.score == null || j.qualified == null) continue;
    result.set(j.customerId, { score: j.score, qualified: j.qualified, reason: j.reason,
      label: `历史任务快照 · ${c.product || c.productSummary || "原任务品类"} · 合格线 ${c.scoreThreshold}（证据版本未留存）`,
      product: c.product, threshold: c.scoreThreshold, assessmentId: null, at: j.createdAt });
  }
  return result;
}
