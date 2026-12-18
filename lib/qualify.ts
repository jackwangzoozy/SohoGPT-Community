/** 背调资格。不合格、低分、竞争对手、重复和禁止联系都不写信。 */
import { DEFAULT_SCORE_THRESHOLD, scoreLead, type LeadScore } from "@/lib/lead-score";

export type Qualification = {
  qualified: boolean | null;
  score: number | null;
  reason: string;
  competitor: boolean;
  low: boolean;
};

export function qualifyLead(input: {
  companyName?: string;
  business?: string;
  notes?: string;
  tags?: string;
  product?: string;
  buyerTypes?: string[];
  email?: string;
  evidenceExcerpts?: number;
  duplicate?: boolean;
  doNotContact?: boolean;
  threshold?: number;
  /** 旧调用会传入规则分。有产品或业务文本时改由 scoreLead 重算，不再把 60 当分界。 */
  fitScore?: number | null;
  fitReasons?: string[];
}): Qualification {
  const hasRubric = Boolean(
    input.product || input.business || input.notes || input.email || input.buyerTypes?.length || input.duplicate || input.doNotContact,
  );
  if (!hasRubric && input.fitScore != null) {
    const threshold = input.threshold ?? DEFAULT_SCORE_THRESHOLD;
    const competitor = false;
    const qualified = input.fitScore >= threshold;
    return {
      qualified,
      score: input.fitScore,
      reason: qualified ? (input.fitReasons ?? []).filter(Boolean).slice(0, 3).join("；") || `合格 ${input.fitScore}/100` : `低分 ${input.fitScore}/100，未达 ${threshold}`,
      competitor,
      low: !qualified,
    };
  }
  const scored: LeadScore = scoreLead(input);
  return {
    qualified: scored.qualified,
    score: scored.score,
    reason: scored.reason,
    competitor: scored.competitor,
    low: scored.low,
  };
}
