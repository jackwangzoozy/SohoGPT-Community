import { assessCustomer } from "./customer-assessment";
import { clampThreshold } from "./score-threshold";
import { parseProfileList } from "./company-profile";
/** 把九段背调写进客户备注，并用统一分数覆盖采集时的旧匹配分。 */
import { desc, eq } from "drizzle-orm";
import { schema } from "@/lib/db";
import { tenant } from "@/lib/tenancy";
import { buildResearchReport, joinCustomerNotes, narrateReport, screenLead, splitCustomerNotes, type ReportSource } from "@/lib/research-report";
import { hostOf } from "@/lib/actors/leads";
import { isJunkPage, stripReportText } from "@/lib/lead-fit";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

function asObj(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      /* ignore */
    }
  }
  return {};
}

export async function applyLeadReport(
  userId: string,
  customerId: string,
  /** ai=false：只用规则出报告和分数，不调模型（发现阶段刚导入、还没抓官网时用，省时间）。 */
  opts: { companyId?: string; campaignId?: string; threshold?: number; product?: string; buyerType?: string; buyerTypes?: string[]; section?: string; ai?: boolean } = {},
) {
  const t = tenant(userId);
  const customer = await t.customers.get(customerId);
  if (!customer) return null;
  const stored = await t.leadSources.list({
    where: eq(schema.leadSources.customerId, customerId),
    orderBy: desc(schema.leadSources.createdAt),
    limit: 40,
  });
  const sources: ReportSource[] = stored.map((row) => ({
    channel: row.channel,
    sourceUrl: row.sourceUrl,
    evidence: asObj(row.evidence),
  }));
  const sourceText = (s: ReportSource) => {
    const text = ["markdown", "text", "description", "about", "biography", "categoryName", "tagline"]
      .map((k) => str(s.evidence[k]))
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return isJunkPage(text) ? "" : text;
  };
  const excerpts = sources.map(sourceText).filter((text) => text.length >= 40);
  const pageText = excerpts.join("\n");
  const crawlAttempted = sources.some((s) => s.channel === "content");
  const business = pageText || stripReportText(customer.notes);
  const earliest = stored.reduce((min, row) => Math.min(min, row.createdAt.getTime()), Date.now());
  const useAi = opts.ai !== false;
  const company = opts.companyId ? await t.companies.get(opts.companyId) : undefined;
  const buyerTypes = opts.buyerTypes ?? (opts.buyerType ? [opts.buyerType] : parseProfileList(company?.buyerPersonas));
  const formal = useAi && company ? await assessCustomer(userId, customerId, { companyId: company.id, campaignId: opts.campaignId,
    product: opts.product || company.product, buyerTypes, threshold: clampThreshold(opts.threshold), source: "research" }) : null;
  const fit = formal?.fit ?? null;
  const screened = formal?.screened ?? screenLead({
    companyName: customer.companyName,
    business,
    notes: customer.notes,
    tags: customer.tags,
    product: opts.product || "",
    buyerTypes: opts.buyerType ? [opts.buyerType] : [],
    email: customer.email,
    phone: customer.phone,
    allowNoEmail: true,
    website: customer.website,
    evidenceExcerpts: Math.min(excerpts.length, 3),
    crawlAttempted,
    pageText,
    fit,
  });
  const built = buildResearchReport({
    companyName: customer.companyName,
    country: customer.country,
    buyerType: opts.buyerType,
    website: customer.website,
    email: customer.email,
    phone: customer.phone,
    contactName: customer.contactName,
    business: business.slice(0, 800),
    product: opts.product,
    sources,
    score: screened.scored.score,
    qualified: screened.qualified,
    reasons: screened.reasons,
    durationSec: Math.max(1, Math.round((Date.now() - earliest) / 1000)),
    forceDeep: !screened.quick,
    onlySection: opts.section,
  });
  const report = useAi ? await narrateReport(built) : built;
  if (!formal) report.text = "待正式评估：本次为采集初步资料，缺少完整评分上下文或尚未完成正式背调；以下初判不替代正式分数。\n\n" + report.text;
  const mine = splitCustomerNotes(customer.notes).mine;
  const host = hostOf(customer.website);
  await t.customers.update(customerId, {
    notes: joinCustomerNotes(report.text, mine).slice(0, 10000),
    updatedAt: new Date(),
  });
  return { report, screened, host, assessment: formal?.assessment ?? null, pendingAssessment: !formal };
}
