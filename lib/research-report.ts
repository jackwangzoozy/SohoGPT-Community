import { aiKey } from "@/lib/env";
/**
 * 九段背调报告。不合格只展开三段，其余写「初筛不匹配，未深入背调」，避免空转写信。
 * 每一段带上用到的来源 URL。
 */
import { completeChat } from "@/lib/ai";
import { scoreLead, type LeadScore } from "@/lib/lead-score";
import { clampThreshold } from "@/lib/lead-score";
import { competitorHint, isJunkPage, textMatchesProduct, wrongBuyerForTrade, type FitVerdict, exploreSample } from "@/lib/lead-fit";

export const REPORT_SECTIONS = [
  "企业基本信息",
  "经营状况",
  "信用与合规线索",
  "采购与业务匹配",
  "关键对外触点",
  "关键联系人",
  "合作风险评估",
  "分级与建议",
  "来源",
] as const;

export type ReportSectionTitle = (typeof REPORT_SECTIONS)[number];
export const QUICK_SECTIONS: ReportSectionTitle[] = ["企业基本信息", "采购与业务匹配", "分级与建议"];
export const SHALLOW_NOTE = "初筛不匹配，未深入背调";
export const REPORT_MARK = "[背调报告]";
export const NOTES_MARK = "[我的备注]";

export type ReportSection = { title: ReportSectionTitle; body: string; sources: string[] };

export type ReportSource = {
  channel: string;
  sourceUrl: string;
  evidence: Record<string, unknown>;
};

const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

export function splitCustomerNotes(notes: string) {
  const text = notes || "";
  const reportAt = text.indexOf(REPORT_MARK);
  const notesAt = text.indexOf(NOTES_MARK);
  if (reportAt < 0 && notesAt < 0) return { report: "", mine: text.trim() };
  const report =
    reportAt >= 0
      ? text.slice(reportAt + REPORT_MARK.length, notesAt > reportAt ? notesAt : undefined).trim()
      : "";
  const mine = notesAt >= 0 ? text.slice(notesAt + NOTES_MARK.length).trim() : reportAt > 0 ? text.slice(0, reportAt).trim() : "";
  return { report, mine };
}

export function joinCustomerNotes(report: string, mine: string) {
  return `${REPORT_MARK}\n${report.trim()}\n\n${NOTES_MARK}\n${mine.trim()}`.trim();
}

function excerpt(evidence: Record<string, unknown>) {
  const keys = ["markdown", "text", "description", "about", "biography", "categoryName", "headline", "tagline", "snippet"];
  const text = keys
    .map((k) => str(evidence[k]))
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return isJunkPage(text) ? "" : text;
}

function urlsOf(sources: ReportSource[]) {
  const out: string[] = [];
  for (const src of sources) {
    const url = src.sourceUrl.trim();
    if (/^https?:\/\//i.test(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

export function gradeOf(score: number) {
  if (score >= 90) return "A";
  if (score >= 80) return "A-";
  if (score >= 70) return "B";
  if (score >= 60) return "B-";
  return "C";
}

export function disqualifyReasons(input: {
  scored: LeadScore;
  website?: string;
  business?: string;
  companyName?: string;
  product?: string;
  buyerTypes?: string[];
  crawlAttempted?: boolean;
  pageText?: string;
  fit?: FitVerdict | null;
}): string[] {
  const reasons: string[] = [];
  const blob = `${input.companyName || ""}\n${input.business || ""}\n${input.pageText || ""}`;
  const hinted = input.scored.blocked === "竞争对手" || input.scored.competitor || competitorHint(blob);
  if (input.fit?.competitor === true || (input.fit?.competitor !== false && hinted)) reasons.push("竞争对手或制造商");
  const page = (input.pageText || "").trim();
  // 爬虫没抓到正文不等于网站不存在（很多站挡数据中心代理或纯 JS 渲染）。
  // 只有官网正文和其他来源（搜索摘要、AI 筛选介绍、地图类目）都拿不出业务描述时，才算无法核验。
  const otherEvidence = (input.business || "").replace(/\s+/g, " ").trim();
  if (input.crawlAttempted && page.length < 40 && otherEvidence.length < 15) reasons.push("官网无法核验");
  const described = blob.replace(/\s+/g, " ").trim();
  const categoryMiss = Boolean((input.product || "").trim()) && described.length >= 40 && !textMatchesProduct(input.product || "", described);
  if (input.fit?.categoryFit === false || (input.fit?.categoryFit !== true && categoryMiss)) reasons.push("产品不是核心采购品类");
  if (input.fit?.inTargetCountry === false) reasons.push("不在目标市场");
  if (wrongBuyerForTrade(input.buyerTypes, `${input.website || ""}\n${blob}`)) reasons.push("买家类型不符");
  if (!input.scored.blocked && input.scored.low) reasons.push(input.scored.reason.split("。")[0] || "低分");
  if (input.scored.blocked === "缺邮箱") reasons.push("缺邮箱");
  else if (input.scored.blocked === "重复线索") reasons.push("重复线索");
  else if (input.scored.blocked === "禁止联系") reasons.push("禁止联系");
  else if (input.scored.blocked === "邮箱无效") reasons.push("邮箱无效");
  const unique: string[] = [];
  for (const reason of reasons) if (reason && !unique.includes(reason)) unique.push(reason);
  return unique.slice(0, 3);
}

export function screenLead(input: Parameters<typeof scoreLead>[0] & {
  /** 给了就按它稳定抽约 10% 的 C 档做试探（写信但必须人工确认）。 */
  exploreKey?: string;
  website?: string;
  crawlAttempted?: boolean;
  pageText?: string;
  fit?: FitVerdict | null;
}) {
  const ruled = scoreLead(input);
  // 有模型匹配分时用它（和 sohobot 一样按“会不会买”打分），规则分只在模型不可用时兜底；硬性排除照旧由规则判断。
  const aiScore = typeof input.fit?.score === "number" ? input.fit.score : null;
  const threshold = clampThreshold(input.threshold);
  const scored =
    aiScore == null
      ? ruled
      : (() => {
          const qualified = !ruled.blocked && aiScore >= threshold;
          const low = !ruled.blocked && !qualified;
          const why = (input.fit?.reasons ?? []).join("；");
          const head = ruled.blocked ? ruled.blocked : low ? `低分 ${aiScore}/100，未达 ${threshold}` : `合格 ${aiScore}/100`;
          return {
            ...ruled,
            score: aiScore,
            qualified,
            low,
            reason: `${head}${input.fit?.grade ? `（${input.fit.grade} 档）` : ""}。${why || ruled.reason.split("。").slice(1).join("。")}`.slice(0, 500),
          };
        })();
  const reasons = disqualifyReasons({
    scored,
    website: input.website,
    business: input.business || input.notes,
    companyName: input.companyName,
    product: input.product,
    buyerTypes: input.buyerTypes,
    crawlAttempted: input.crawlAttempted,
    pageText: input.pageText,
    fit: input.fit,
  });
  const hard = reasons.some((r) => r !== "缺邮箱" && !r.startsWith("低分") && r !== "合格");
  const passed = Boolean(scored.qualified) && !hard && !reasons.includes("缺邮箱");
  // C 档留一小部分试探量：不是硬排除、不是重复/禁联，按 key 稳定抽样。分数仍低于合格线，所以草稿一定留待确认。
  const explore =
    !passed && !hard && !ruled.blocked && input.fit?.tier === "C" && Boolean(input.exploreKey) && exploreSample(input.exploreKey!);
  if (explore) scored.reason = `试探量（C 档，需人工确认）。${scored.reason}`.slice(0, 500);
  const qualified = passed || explore;
  return { scored, reasons: explore ? [] : reasons, qualified, explore, quick: !qualified && hard };
}

export function buildResearchReport(input: {
  companyName: string;
  country?: string;
  buyerType?: string;
  website?: string;
  email?: string;
  phone?: string;
  contactName?: string;
  business?: string;
  product?: string;
  sources: ReportSource[];
  score: number;
  qualified: boolean;
  reasons: string[];
  durationSec?: number;
  /** 为 true 时九段都写；不合格默认只写三段。 */
  forceDeep?: boolean;
  onlySection?: string;
}): { header: string; summary: string; sections: ReportSection[]; text: string } {
  const sources = input.sources;
  const pageBits = sources.map((s) => excerpt(s.evidence)).filter(Boolean);
  const pageText = pageBits.join("\n");
  const siteUrls = urlsOf(sources);
  const domain = (input.website || "").replace(/^https?:\/\//i, "").replace(/^www\./, "").split("/")[0] || "";
  const deep = input.forceDeep || input.qualified;
  const contacts = sources.flatMap((s) => {
    const name = str(s.evidence.contactName) || str(s.evidence.fullName) || str(s.evidence.personName);
    return name ? [`${name}（${s.channel}）`] : [];
  });
  if (input.contactName && !contacts.some((c) => c.includes(input.contactName!))) contacts.unshift(input.contactName);

  const bodies: Record<ReportSectionTitle, { body: string; sources: string[] }> = {
    企业基本信息: {
      body: [`公司：${input.companyName || "未知"}`, input.country ? `国家：${input.country}` : "", domain ? `域名：${domain}` : "", input.buyerType ? `买家类型：${input.buyerType}` : ""]
        .filter(Boolean)
        .join("；"),
      sources: siteUrls.slice(0, 3),
    },
    经营状况: {
      body: pageText ? pageText.slice(0, 500) : input.business?.slice(0, 500) || "没有抓到关于我们、产品或门店页面的正文。",
      sources: siteUrls.filter((u) => /about|product|hotel|our-/i.test(u)).slice(0, 4).concat(siteUrls).slice(0, 4),
    },
    信用与合规线索: {
      body: /ISO|OEKO|BSCI|SED|audit|认证/i.test(pageText) ? "页面提到认证或审核相关字样，发信前需人工核对原页，不能写成我方认证。" : "未见可引用的公开信用或合规记录。",
      sources: siteUrls.slice(0, 2),
    },
    采购与业务匹配: {
      body: [
        input.product ? `我方产品：${input.product}` : "未配置我方产品",
        input.business ? `对方业务：${input.business.slice(0, 240)}` : pageText.slice(0, 240) || "没有足够的品类描述",
      ].join("。"),
      sources: siteUrls.slice(0, 3),
    },
    关键对外触点: {
      body: [`官网 ${input.website || "无"}`, `邮箱 ${input.email || "无"}`, `电话 ${input.phone || "无"}`].join("；"),
      sources: siteUrls.slice(0, 4),
    },
    关键联系人: {
      body: contacts.length ? contacts.slice(0, 5).join("、") : "没有可核对的个人姓名。开发信称呼用公司团队。",
      sources: sources.filter((s) => s.channel === "linkedin" || s.channel === "facebook").flatMap((s) => (s.sourceUrl ? [s.sourceUrl] : [])).slice(0, 3),
    },
    合作风险评估: {
      body: input.reasons.length ? `注意：${input.reasons.join("、")}。` : "没有发现竞争对手、无法核验官网或不匹配品类的硬伤。",
      sources: siteUrls.slice(0, 2),
    },
    分级与建议: {
      body: `${input.qualified ? "合格" : "不合格"} · 匹配分 ${input.score} · 等级 ${gradeOf(input.score)}。${
        input.qualified ? "可以起草开发信，发送仍需门控确认。" : "不自动起草开发信。"
      }${input.reasons.length ? ` 原因：${input.reasons.join("、")}。` : ""}`,
      sources: siteUrls.slice(0, 2),
    },
    来源: {
      body: siteUrls.length ? siteUrls.map((u) => `- ${u}`).join("\n") : "没有可打开的来源 URL。",
      sources: siteUrls,
    },
  };

  const sections: ReportSection[] = REPORT_SECTIONS.map((title) => {
    const filled = bodies[title];
    const show = deep || QUICK_SECTIONS.includes(title) || title === input.onlySection;
    if (!show) return { title, body: SHALLOW_NOTE, sources: [] };
    return { title, body: filled.body, sources: [...new Set(filled.sources)] };
  });

  const header = [
    `匹配分 ${input.score}`,
    input.companyName,
    [input.country, input.buyerType, domain].filter(Boolean).join(" · "),
    input.durationSec != null ? `整理用时 ${input.durationSec} 秒` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const summary = `${input.qualified ? "合格" : "不合格"} · 匹配分 ${input.score}${input.reasons.length ? ` · ${input.reasons.join("、")}` : ""}`;
  return { header, summary, sections, text: reportText(header, summary, sections) };
}

export function reportText(header: string, summary: string, sections: ReportSection[]) {
  return [header, summary, ...sections.map((s) => `## ${s.title}\n${s.body}${s.sources.length ? `\n来源：${s.sources.join(" ")}` : ""}`)].join("\n\n");
}

/** 模型改写某一段时如果丢掉原文里的来源 URL，保留原文。 */
export function applyNarration(sections: ReportSection[], nextBodies: Record<string, string>) {
  return sections.map((section) => {
    const next = (nextBodies[section.title] || "").replace(/\s+/g, " ").trim();
    if (!next || next === SHALLOW_NOTE) return section;
    const cited = section.sources.filter((url) => section.body.includes(url));
    if (cited.some((url) => !next.includes(url))) return section;
    return { ...section, body: next.slice(0, 800) };
  });
}

/** 有模型密钥时用抓到的正文改写各段，来源 URL 仍挂在段落后面。没有密钥就用规则稿。 */
export async function narrateReport<T extends { header: string; summary: string; sections: ReportSection[]; text: string }>(report: T): Promise<T> {
  if (!aiKey()) return report;
  const filled = report.sections.filter((s) => s.body && s.body !== SHALLOW_NOTE);
  if (!filled.length) return report;
  try {
    const raw = await completeChat(
      [
        {
          role: "system",
          content:
            "根据已有段落改写背调，不要编造新事实。只输出 JSON：{\"sections\":{\"段落标题\":\"正文\"}}。正文里已经出现的来源 URL 必须原样保留。",
        },
        {
          role: "user",
          content: JSON.stringify({
            sections: Object.fromEntries(filled.map((s) => [s.title, s.body.slice(0, 700)])),
          }),
        },
      ],
      AbortSignal.timeout(Number(process.env.AI_JUDGE_TIMEOUT_MS) || 60_000),
      "judge",
    );
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return report;
    const parsed = JSON.parse(raw.slice(start, end + 1)) as { sections?: Record<string, string> };
    if (!parsed.sections || typeof parsed.sections !== "object") return report;
    const sections = applyNarration(report.sections, parsed.sections);
    return { ...report, sections, text: reportText(report.header, report.summary, sections) };
  } catch {
    return report;
  }
}
