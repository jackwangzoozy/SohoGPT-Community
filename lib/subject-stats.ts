/**
 * 按「实际发出的第几个标题」汇总（0112）。
 *
 * 为什么单独一个纯函数：这是新的统计口径，页面、接口和测试都必须走同一份计算。
 * 加新数字的规矩见 AGENTS.md 第 2 条 —— 先登记口径，再只在这一处算。
 *
 * 口径：
 * - 分母 = 已经发出去的首封（sent / unknown 都算发出，与 `campaignStats` 的「已发」一致）；
 *   排队中、草稿、问题邮件不进分母。
 * - 分子 = 客户回了信且意图不是「自动回复」「退订」，与 `campaignStats.replied` 同义。
 * - 样本不足 100 封时仍然给数字，但标记 `lowSample`，界面上必须显示「样本少」——
 *   不能拿 12 封信的差异去下一个标题好坏的结论。
 */
import { subjectVariantLabel } from "./subject-variant";

export type SubjectVariantRow = {
  /** 这封信实际用的是第几个标题（0/1/2） */
  variant: number;
  /** 实际发出的标题，用来在界面上认出是哪一句 */
  subject: string;
  /** 已经发出（sent / unknown） */
  sent: boolean;
  /** 客户回了信，且不是自动回复/退订 */
  replied: boolean;
  /** 回复里算「有效兴趣」的（询价/要样品/要目录/感兴趣） */
  interested: boolean;
};

export type SubjectVariantStat = {
  variant: number;
  label: string;
  /** 最新一封用这个标题的样例，方便人眼确认 */
  subject: string;
  sent: number;
  replied: number;
  interested: number;
  /** 百分比，一位小数；分母为 0 时 null，不显示 0% */
  replyRate: number | null;
  lowSample: boolean;
};

/** 低于这个已发封数就不下结论（沿用任务页「每类发满约 100 封才有比较意义」的说法）。 */
export const SUBJECT_SAMPLE_MIN = 100;

export function subjectVariantStats(rows: SubjectVariantRow[]): SubjectVariantStat[] {
  const buckets = new Map<number, { subject: string; sent: number; replied: number; interested: number }>();
  for (const row of rows) {
    const variant = row.variant >= 0 && row.variant <= 2 ? row.variant : 0;
    const bucket = buckets.get(variant) ?? { subject: "", sent: 0, replied: 0, interested: 0 };
    if (!bucket.subject && row.subject) bucket.subject = row.subject;
    if (row.sent) {
      bucket.sent++;
      if (row.replied) bucket.replied++;
      if (row.interested) bucket.interested++;
    }
    buckets.set(variant, bucket);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([variant, bucket]) => ({
      variant,
      label: subjectVariantLabel(variant),
      subject: bucket.subject,
      sent: bucket.sent,
      replied: bucket.replied,
      interested: bucket.interested,
      replyRate: bucket.sent ? Math.round((bucket.replied / bucket.sent) * 1000) / 10 : null,
      lowSample: bucket.sent < SUBJECT_SAMPLE_MIN,
    }));
}
