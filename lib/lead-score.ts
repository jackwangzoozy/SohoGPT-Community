/**
 * 背调之后的线索分。0–100，只看公司本身：产品匹配 35、买家类型 20、业务证据 35、排除项 10。
 * 找不找得到邮箱、电话不进分数（0060）：合格与否看公司是不是目标买家，联系方式由后面去找。
 * 以前“可联系”占 20 分，有 info@ 的普通公司会比没邮箱的好公司分高。
 * 低于合格线的线索标成不合格/低分，调用方不得再花模型写信。
 */
import { productKeywords } from "@/lib/actors/leads";
import { competitorHint, expandTerms, stripReportText } from "@/lib/lead-fit";

export { DEFAULT_SCORE_THRESHOLD, clampThreshold } from "./score-threshold";
import { clampThreshold } from "./score-threshold";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type ScorePart = { label: string; points: number; max: number; note: string };

export type LeadScore = {
  score: number;
  qualified: boolean;
  /** 分数不够，且不是竞争对手、重复或禁止联系。 */
  low: boolean;
  reason: string;
  parts: ScorePart[];
  competitor: boolean;
  blocked: "" | "竞争对手" | "重复线索" | "禁止联系" | "邮箱无效" | "缺邮箱";
};


function clamp(n: number, max: number) {
  return Math.max(0, Math.min(max, n));
}

export function scoreLead(input: {
  companyName?: string;
  business?: string;
  notes?: string;
  tags?: string;
  product?: string;
  buyerTypes?: string[];
  email?: string;
  /** 采集原文条数。客户备注不算真实证据。 */
  evidenceExcerpts?: number;
  duplicate?: boolean;
  doNotContact?: boolean;
  threshold?: number;
  /**
   * 逐级找联系方式时为 true：缺邮箱不算排除项，“可联系”按待补给 10 分、有电话 15 分（有邮箱 20）。
   * 合格与否看匹配度，联系方式由后续采集补。
   */
  allowNoEmail?: boolean;
  phone?: string;
}): LeadScore {
  const threshold = clampThreshold(input.threshold);
  const notes = stripReportText(input.notes || "");
  const businessRaw = stripReportText(input.business || "");
  const hay = `${input.companyName || ""}\n${businessRaw}\n${notes}\n${input.tags || ""}`;
  const hayLower = hay.toLowerCase();
  const business = (businessRaw || notes).trim();
  const keywords = productKeywords(input.product || "");
  const hits = expandTerms(keywords).filter((k) => hayLower.includes(k.toLowerCase()));
  const buyerTypes = (input.buyerTypes ?? []).map((s) => s.trim()).filter(Boolean);
  const buyerHit = buyerTypes.find((b) => hayLower.includes(b.toLowerCase()));
  const email = (input.email || "").trim().toLowerCase();
  const emailOk = EMAIL_RE.test(email);
  const competitor = competitorHint(hay);

  let productPoints = 0;
  let productNote = "未命中产品词";
  if (!keywords.length) {
    productPoints = business.length >= 12 ? 12 : 0;
    productNote = business.length >= 12 ? "未配置产品词，仅有业务描述" : "未配置产品词";
  } else if (hits.length >= 2) {
    productPoints = 35;
    productNote = `命中产品词：${hits.slice(0, 4).join("、")}`;
  } else if (hits.length === 1) {
    productPoints = 22;
    productNote = `命中产品词：${hits[0]}`;
  }

  let buyerPoints = 11;
  let buyerNote = "资料未写明买家类型";
  if (!buyerTypes.length) {
    buyerPoints = 13;
    buyerNote = "未限定买家类型";
  } else if (buyerHit) {
    buyerPoints = 20;
    buyerNote = `买家类型相符：${buyerHit}`;
  }

  let evidencePoints = 0;
  let evidenceNote = "缺少业务证据";
  const excerpts = input.evidenceExcerpts ?? 0;
  if (excerpts > 0) {
    evidencePoints = 35;
    evidenceNote = `有采集原文 ${excerpts} 条`;
  } else if (business.length >= 40) {
    evidencePoints = 25;
    evidenceNote = "有业务描述，缺采集原文";
  } else if (business.length >= 12) {
    evidencePoints = 11;
    evidenceNote = "业务描述较短";
  }

  // 没邮箱只影响“能不能马上写信”（blocked），不影响分数
  const pending = Boolean(input.allowNoEmail) && !email;

  let excludePoints = 10;
  let excludeNote = "非竞争对手、非重复";
  let blocked: LeadScore["blocked"] = "";
  if (competitor) {
    excludePoints = 0;
    excludeNote = "竞争对手";
    blocked = "竞争对手";
  } else if (input.duplicate) {
    excludePoints = 0;
    excludeNote = "重复线索";
    blocked = "重复线索";
  } else if (input.doNotContact) {
    excludePoints = 0;
    excludeNote = "禁止联系";
    blocked = "禁止联系";
  } else if (pending) {
    excludeNote = "非竞争对手、非重复，邮箱待补";
  } else if (!email) {
    // 不扣分：缺邮箱只是这一步不能写信
    excludeNote = "非竞争对手、非重复（缺邮箱）";
    blocked = "缺邮箱";
  } else if (!emailOk) {
    excludeNote = "非竞争对手、非重复（邮箱无效）";
    blocked = "邮箱无效";
  }

  const parts: ScorePart[] = [
    { label: "产品匹配", points: clamp(productPoints, 35), max: 35, note: productNote },
    { label: "买家类型", points: clamp(buyerPoints, 20), max: 20, note: buyerNote },
    { label: "业务证据", points: clamp(evidencePoints, 35), max: 35, note: evidenceNote },
    { label: "排除项", points: clamp(excludePoints, 10), max: 10, note: excludeNote },
  ];
  const score = clamp(parts.reduce((n, p) => n + p.points, 0), 100);
  const qualified = !blocked && score >= threshold;
  const low = !blocked && !qualified;
  const breakdown = parts.map((p) => `${p.label} ${p.points}/${p.max} ${p.note}`).join("；");
  const head = blocked
    ? blocked
    : low
      ? `低分 ${score}/100，未达 ${threshold}`
      : `合格 ${score}/100`;
  return {
    score,
    qualified,
    low,
    reason: `${head}。${breakdown}`.slice(0, 500),
    parts,
    competitor,
    blocked,
  };
}
