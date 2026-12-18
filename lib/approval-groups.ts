/** 待确认的信按任务合格线分组。前后端共用，不依赖数据库。 */

import { emailKind, emailPurpose, excludedMailboxReason, type EmailKind } from "./email-kind";
import { clampThreshold } from "./score-threshold";

type Scored = { score: number | null; email: string; mail?: { recipientRisk?: string; emailContact?: { needsReview: boolean; coldRecipient?: { autoEligible: boolean } } } };

/** 任务没设合格线或数值不合法时，用默认 70（A+B 档）。规则见 score-threshold.ts。 */
export function resolveThreshold(value: unknown): number {
  return clampThreshold(value);
}

export function meetsThreshold(item: Scored, threshold: number) {
  return item.score != null && item.score >= threshold;
}

/**
 * 分成“达到合格线”和“低于合格线”两组，组内按分数从高到低。
 * bulk：一键通过会处理的信 = 达到合格线、并且有收件邮箱。
 */
export function groupApprovals<T extends Scored>(items: T[], thresholdValue: unknown) {
  const threshold = resolveThreshold(thresholdValue);
  const sorted = [...items].sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  const above = sorted.filter((x) => meetsThreshold(x, threshold));
  const below = sorted.filter((x) => !meetsThreshold(x, threshold));
  const bulk = above.filter((x) => !!x.email && !excludedMailboxReason(x.email) && !x.mail?.recipientRisk
    && x.mail?.emailContact?.coldRecipient?.autoEligible === true
    && !(x.mail?.emailContact?.needsReview ?? emailPurpose(x.email).needsReview));
  return { threshold, above, below, bulk };
}

/** 组的顺序：先看真要发给某个人的，再看发给部门的，最后是发给公司前台的 */
export const MAILBOX_GROUP_ORDER: EmailKind[] = ["personal", "department", "generic"];

export const MAILBOX_GROUP_LABEL: Record<EmailKind, string> = {
  personal: "发给人",
  department: "发给部门",
  generic: "发给公共信箱",
};

/**
 * 按收件箱类型再分一次组（0106）。
 *
 * 为什么值得单独分：托管任务里 60% 的线索只有 info@/sales@，这些信其实是「公司介绍」，
 * 批量一键通过的应该是「发给人」那批；把三类混在一个列表里，用户点「通过全部」时
 * 根本不知道自己顺手发出去了多少封公司介绍。组内保持传入顺序（也就是分数从高到低）。
 */
export function splitByMailbox<T extends { email: string }>(items: T[]) {
  const out: Record<EmailKind, T[]> = { personal: [], department: [], generic: [] };
  for (const item of items) out[emailKind(item.email)].push(item);
  return out;
}
