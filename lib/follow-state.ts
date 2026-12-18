/**
 * 跟进信的「该发了 / 已发了」状态。
 *
 * 为什么要单独放一个文件：跟进信是**人工复制发出**的（系统只生成正文，不代发），
 * 所以之前界面上只有一段文本，看不出这封到底发没发过 —— 客户多了就会重复发、或者漏发。
 * 现在数据库里记 `follow1_sent_at` / `follow2_sent_at`，这里算显示状态。
 *
 * 纯函数（`now` 可注入），不依赖 React，方便直接测时间边界。
 */

export const DAY_MS = 24 * 60 * 60_000;

/**
 * 跟进计划：只取展示和到期计算要用的两个字段，脏数据一律按默认天数。
 * 服务端算「今天该发哪些」和面板展示必须用同一份解析，否则两边到期日会差一天。
 */
export function parseFollowPlan(raw?: string | null): { afterDays: number; adds: string }[] {
  if (!raw) return [];
  try {
    const obj = JSON.parse(raw) as { follow1?: { afterDays?: unknown; adds?: unknown }; follow2?: { afterDays?: unknown; adds?: unknown } };
    return [obj.follow1, obj.follow2].map((x, i) => ({
      afterDays: Number(x?.afterDays) > 0 ? Number(x?.afterDays) : i === 0 ? 3 : 7,
      adds: String(x?.adds ?? "").trim(),
    }));
  } catch {
    return [];
  }
}

/** 跟进信要用的那几个字段（PanelMail 结构上兼容，所以组件里可以直接传） */
export type FollowMail = {
  status: string;
  createdAt: string | Date;
  scheduledAt?: string | Date | null;
};

/** 首封算不算已经出去了。`sending` / `unknown` 也按已发算：那时信已经在路上，跟进日期按它推。 */
export const firstMailSent = (mail: FollowMail) => ["sent", "sending", "unknown"].includes(mail.status);

export const fmtDay = (d: Date) => `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")}`;

const asDate = (v: string | Date | null | undefined): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
};

/**
 * 首封的「已发出」基准时间 + N 天 = 这封跟进该发的日子。
 *
 * 库里没有单独的 sent_at 列，已发的信就用计划发送时间，其余用写信时间 —— 误差在分钟级，
 * 用来算「第 3 天该发跟进」够用（跟进本来就有 2–4 / 6–8 天的区间）。
 */
export function followDueDate(mail: FollowMail, afterDays: number, now: Date = new Date()): Date {
  const at = firstMailSent(mail) ? asDate(mail.scheduledAt) ?? asDate(mail.createdAt) : asDate(mail.createdAt);
  const base = at ?? now;
  return new Date(base.getTime() + afterDays * DAY_MS);
}

export type FollowState = { tone: string; label: string; sent: boolean };

/**
 * 这封跟进现在什么状态。优先级：已发 > 首封还没发（只说规则）> 还有几天 > 今天该发 > 已过期。
 * 「今天该发」和「已过期」都用琥珀色：两种都需要人动手。
 */
export function followState(
  mail: FollowMail,
  sentAt: string | Date | null | undefined,
  due: Date,
  afterDays: number,
  now: number = Date.now(),
): FollowState {
  const sent = asDate(sentAt);
  if (sent) return { tone: "bg-emerald-50 text-emerald-700", label: `已发 ${fmtDay(sent)}`, sent: true };
  if (!firstMailSent(mail)) return { tone: "bg-neutral-100 text-neutral-600", label: `首封发出后 ${afterDays} 天`, sent: false };
  const days = Math.round((due.getTime() - now) / DAY_MS);
  if (days > 0) return { tone: "bg-sky-50 text-sky-700", label: `${days} 天后到期（${fmtDay(due)}）`, sent: false };
  if (days === 0) return { tone: "bg-amber-50 text-amber-700", label: "今天该发了", sent: false };
  return { tone: "bg-amber-50 text-amber-700", label: `已到期 ${-days} 天（${fmtDay(due)}）`, sent: false };
}
