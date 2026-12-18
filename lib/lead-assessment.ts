import { extractResearch, type loadResearchSources } from "@/lib/research";
import { judgeFit } from "@/lib/lead-fit";
import { screenLead } from "@/lib/research-report";

export async function assessLead(
  loaded: NonNullable<Awaited<ReturnType<typeof loadResearchSources>>>,
  options: { product: string; buyerTypes: string[]; threshold: number; duplicate?: boolean; doNotContact?: boolean },
) {
  const lead = loaded.customer;
  const { product, buyerTypes, threshold, duplicate = false, doNotContact = false } = options;
  const research = extractResearch({
    customer: lead,
    sources: loaded.sources,
    product,
  });
  const realEvidence = research.evidence.filter((e) => e.channel !== "客户备注" && (e.excerpt || e.sourceUrl)).length;
  const pageText = research.evidence
    .filter((e) => e.channel !== "客户备注")
    .map((e) => e.excerpt)
    .filter(Boolean)
    .join("\n");
  const crawlAttempted = loaded.sources.some((s) => s.channel === "content");
  // 评分要看官网全文（首页+内页），不是 8 段 400 字的摘录：摘录常只剩菜单，好买家被判低分
  const fullPages = loaded.sources
    .map((src) => {
      const ev = src.evidence as Record<string, unknown>;
      return String(ev.text || ev.markdown || "");
    })
    .filter(Boolean)
    .join("\n\n");
  const fit = await judgeFit({
    companyName: lead.companyName,
    business: `${research.business}\n${fullPages || pageText}`.slice(0, 6000),
    product,
    buyerTypes,
    country: lead.country,
  });
  const screened = screenLead({
    // 试探量只给已有邮箱的 C 档：不为它们再花钱找联系方式
    exploreKey: lead.email.trim() ? lead.id : "",
    companyName: lead.companyName,
    business: research.business,
    notes: lead.notes,
    tags: lead.tags,
    product,
    buyerTypes,
    email: lead.email,
    phone: lead.phone,
    allowNoEmail: true,
    website: lead.website,
    evidenceExcerpts: realEvidence,
    duplicate,
    doNotContact,
    threshold,
    crawlAttempted,
    pageText,
    fit,
  });
  const scored = screened.scored;
  if (!screened.qualified) scored.qualified = false;
  research.fitScore = scored.score;
  research.fitReasons = [
    ...(fit.tier
      ? [
          `分档 ${fit.tier}${screened.explore ? "（试探量）" : ""}${fit.reasons?.length ? `：${fit.reasons.join("；")}` : ""}`,
          ...(fit.mainBusiness ? [`主营：${fit.mainBusiness}`] : []),
          ...(fit.productEvidence ? [`品类证据：${fit.productEvidence}`] : []),
          ...(fit.importSignal ? [`进口迹象：${fit.importSignal}`] : []),
          ...(fit.inTargetCountry === false ? ["不在目标国家"] : []),
        ]
      : []),
    ...scored.parts.map((p) => `${p.label} ${p.points}/${p.max} ${p.note}`),
  ];
  return { research, screened, fit, fullPages };
}
