/**
 * 今日跟进待办 + 一键排队（0111）。
 *
 * 为什么要有这个文件：`write-email` 每次写首封时，同一次模型调用就把两封跟进信
 * （follow1 / follow2）和到期天数一起产出了，但此前只能在一封信的面板里逐封翻看，
 * 客户一多必然漏发。跟进信本身不产生新的模型成本，漏发等于白扔一次已经付费的写作。
 *
 * 边界（不是「打开自动跟进」）：
 * - 这里只解决「看得见 + 一次点击送进队列」，仍然要人点；
 * - 到期、已回复、退订、首封有投递问题、签名对不上，一律不进待办或不许排队；
 * - 队列沿用 `enqueueEmail()` 的同一套节奏、日上限和查重；
 * - `followup.ts` 的自动跟进仍然是关闭的（`FOLLOWUP_DISABLED`），本次没有打开它。
 */
import { and, eq, sql } from "drizzle-orm";
import { schema } from "./db";
import { httpError, tenant } from "./tenancy";
import { isSuppressed } from "./mail";
import { followUpIdentity } from "./followup-identity";
import { applyCompanySignature, checkOutreachSignature } from "./outreach-signature";
import { hasPlaceholder } from "./write-email";
import { enqueueEmail } from "./mail-queue";
import { manualQualityCheck, reviewStoredOutreach } from "./send-gate";
import { DAY_MS, followDueDate, parseFollowPlan } from "./follow-state";
import { normalizePace } from "./autopilot/budget";
import { hasLinkedHumanReply } from "./inbox";

export type FollowTodoState = "overdue" | "due" | "upcoming" | "queued" | "sent";

export type FollowTodoItem = {
  /** 首封的邮件 id —— 排队时用它定位 follow1/follow2 */
  firstId: string;
  to: string;
  customerName: string;
  /** 第几封跟进（1 或 2） */
  follow: 1 | 2;
  state: FollowTodoState;
  /** 到期日（首封发出时间 + 计划天数） */
  dueAt: string;
  /** 距离到期还有几天；负数表示已经过期几天 */
  days: number;
  /** 这封跟进新增了什么价值（模型写计划时的一句话） */
  adds: string;
  language: string;
  /** 现在能不能一键排队；不能时 reason 写清为什么 */
  canQueue: boolean;
  reason: string;
};

type FirstMail = {
  id: string;
  to: string;
  status: string;
  followUpN: number;
  /** 首封自己也是空的；这里留着是为了复用一个筛选函数 */
  parentId?: string;
  subject: string;
  follow1: string;
  follow2: string;
  followPlan: string;
  follow1SentAt: Date | string | null;
  follow2SentAt: Date | string | null;
  createdAt: Date | string;
  scheduledAt?: Date | string | null;
  language?: string;
  deletedAt?: Date | string | null;
  bouncedAt?: Date | string | null;
  deliveryIssue?: string;
  companyId?: string;
  campaignId?: string;
  signatureText?: string;
  signatureImageId?: string;
  styleVersion?: string;
  replyIntent?: string;
  replyProcessedAt?: Date | string | null;
};

type FollowChild = { parentId: string; followUpN: number; status: string; scheduledAt?: Date | string | null };
type TodoLead = { email: string; companyName: string; replyIntent: string };

const CHILD_DONE = ["queued", "sending", "sent", "unknown"];

/** 「客户已经回过」：自动回复不算，其它任何回复（含暂不需要/拒绝）都不再跟进。 */
export function repliedAlready(intent: string) {
  return Boolean(intent) && intent !== "自动回复";
}

/**
 * 纯计算：这批首封里，哪些跟进现在该发 / 已经排队 / 已经发过。
 *
 * 只返回首封真的发出去（status=sent）的信；客户已回复的直接不出现。
 * 第二封只有在第一封「已发或已排队」时才出现 —— 不能让第二封越过第一封。
 */
export function followTodo(
  mails: FirstMail[],
  children: FollowChild[],
  leads: TodoLead[],
  now: Date = new Date(),
): FollowTodoItem[] {
  const leadOf = new Map(leads.filter((l) => l.email).map((l) => [l.email.toLowerCase(), l]));
  const childOf = new Map(children.map((c) => [`${c.parentId}:${c.followUpN}`, c]));
  const items: FollowTodoItem[] = [];

  for (const mail of mails) {
    if (mail.deletedAt || mail.status !== "sent" || mail.followUpN !== 0) continue;
    const lead = leadOf.get(mail.to.toLowerCase());
    if (repliedAlready(lead?.replyIntent || "")) continue;
    const plan = parseFollowPlan(mail.followPlan);
    let previousClosed = true;
    /** 第 1 封真的出去了（或正在路上）。第 2 封不能越过它 —— 排队接口也会再查一次。 */
    let previousSent = true;
    for (const n of [1, 2] as const) {
      const text = (n === 1 ? mail.follow1 : mail.follow2 || "").trim();
      if (!text) { previousClosed = false; break; }
      const afterDays = plan[n - 1]?.afterDays ?? (n === 1 ? 3 : 7);
      const due = followDueDate(mail, afterDays, now);
      const manualAt = n === 1 ? mail.follow1SentAt : mail.follow2SentAt;
      const child = childOf.get(`${mail.id}:${n}`);
      const childDone = Boolean(child && CHILD_DONE.includes(child.status));
      const childSent = Boolean(child && ["sending", "sent", "unknown"].includes(child.status));
      const days = Math.round((due.getTime() - now.getTime()) / DAY_MS);
      const state: FollowTodoState = manualAt ? "sent" : childDone ? "queued" : days > 0 ? "upcoming" : days === 0 ? "due" : "overdue";
      const reason = mail.bouncedAt || mail.deliveryIssue
        ? "首封投递有问题，先核对再跟进"
        : n === 2 && !previousSent
          ? "先发第 1 封"
          : "";
      if (state !== "sent" && state !== "queued" && !previousClosed) break;
      items.push({
        firstId: mail.id, to: mail.to, customerName: lead?.companyName || mail.to, follow: n, state,
        dueAt: due.toISOString(), days, adds: plan[n - 1]?.adds || "", language: mail.language || "en",
        canQueue: !reason && (state === "due" || state === "overdue"),
        reason: reason || (state === "sent" ? "已经发出" : state === "queued" ? "已经排队" : ""),
      });
      previousClosed = state === "sent" || state === "queued";
      previousSent = state === "sent" || childSent;
    }
  }
  const rank: Record<FollowTodoState, number> = { overdue: 0, due: 1, upcoming: 2, queued: 3, sent: 4 };
  return items.sort((a, b) => rank[a.state] - rank[b.state] || a.dueAt.localeCompare(b.dueAt) || a.to.localeCompare(b.to));
}

/** 待办摘要：界面顶部那几个数字。口径只在这里算。 */
export function followTodoSummary(items: FollowTodoItem[]) {
  return {
    overdue: items.filter((i) => i.state === "overdue").length,
    due: items.filter((i) => i.state === "due").length,
    upcoming: items.filter((i) => i.state === "upcoming").length,
    queued: items.filter((i) => i.state === "queued").length,
    /** 今天需要动手的 = 到期 + 已过期 */
    todo: items.filter((i) => i.state === "overdue" || i.state === "due").length,
  };
}

const firstsOf = <T extends FirstMail>(mails: T[]) => mails.filter((m) => !m.deletedAt && m.status === "sent" && m.followUpN === 0
  && Boolean((m.follow1 || "").trim() || (m.follow2 || "").trim()));

/**
 * 手头已经有一批邮件和客户时直接算，不再查库 —— 邮件页本来就整表取回来了。
 * 列表角标和「跟进」页签必须走这一条，否则同一个数字会有两套算法。
 */
export function followTodoFromRows<T extends FirstMail>(
  mails: T[],
  people: TodoLead[],
  now: Date = new Date(),
) {
  const replied = new Set(mails.filter((m) => m.status === "received" && m.parentId &&
    m.replyProcessedAt && repliedAlready(m.replyIntent || "")).map((m) => m.parentId));
  const firsts = firstsOf(mails).filter((m) => !replied.has(m.id));
  const firstIds = new Set(firsts.map((m) => m.id));
  const children = mails
    .filter((m) => m.status !== "received" && m.parentId && firstIds.has(m.parentId) && !m.deletedAt)
    .map((m) => ({ parentId: m.parentId || "", followUpN: m.followUpN, status: m.status, scheduledAt: m.scheduledAt }));
  const items = followTodo(firsts, children, people, now);
  return { items, summary: followTodoSummary(items) };
}

/**
 * 一键排队：把第 n 封跟进的正文变成一封真正排队的信。
 *
 * 为什么落成新邮件而不是「顺手发」：只有落成 emails 行，发送记录、失败退回、
 * 任务中心、查重和每日上限才都还在同一套口径里；否则跟进信就成了系统看不见的野信。
 */
export async function queueFollowUp(userId: string, firstId: string, follow: 1 | 2, now: Date = new Date()) {
  const t = tenant(userId);
  const first = await t.emails.get(firstId);
  if (!first || first.deletedAt) throw httpError(404, "首封不存在或已删除");
  if (first.status !== "sent" || first.followUpN !== 0) throw httpError(409, "只能对已经发出去的首封排跟进");
  const prose = (follow === 1 ? first.follow1 : first.follow2).trim();
  if (!prose) throw httpError(409, `这封信没有第 ${follow} 封跟进的正文`);

  const [lead] = await t.customers.list({ where: eq(sql`lower(${schema.customers.email})`, first.to.toLowerCase()), limit: 1 });
  if (repliedAlready(lead?.replyIntent || "")) throw httpError(409, `客户已经有回复（${lead?.replyIntent}），不再跟进`);
  if (await hasLinkedHumanReply(t, first)) throw httpError(409, "该邮件线程已经收到客户回复，不再跟进");
  if (await isSuppressed(userId, first.to)) throw httpError(409, "这个邮箱已退订或禁止联系");
  if (first.bouncedAt || first.deliveryIssue) throw httpError(409, "首封投递有问题，请先核对后再决定是否跟进");

  const earlier = await t.emails.find(and(eq(schema.emails.parentId, first.id), eq(schema.emails.followUpN, follow))!);
  if (earlier && !earlier.deletedAt && earlier.status !== "cancelled") throw httpError(409, "这封跟进已经排过队或发过了");
  if (follow === 2) {
    const firstFollow = await t.emails.find(and(eq(schema.emails.parentId, first.id), eq(schema.emails.followUpN, 1))!);
    // 第 1 封只在排队中也不行：第二封不能越过还没发出去的第一封
    const firstDone = Boolean(firstFollow && ["sending", "sent", "unknown"].includes(firstFollow.status)) || Boolean(first.follow1SentAt);
    if (!firstDone) throw httpError(409, "先发第 1 封跟进，第 2 封不能越过它");
  }

  const identity = await followUpIdentity(t, first);
  if ("error" in identity) throw httpError(409, identity.error || "无法确认首封的品牌和签名，请人工核对");
  const { company } = identity;
  // 签名一律按公司档案重算：首封发出去之后改过签名，这封信必须用新的那份（和首封不一致时下面会明确报错）。
  const signed = applyCompanySignature(company, prose, first.signatureText || undefined);
  if (hasPlaceholder(signed.text)) throw httpError(409, "跟进正文里还有未替换的占位符，请人工改好再排");

  const subject = /^re:/i.test(first.subject.trim()) ? first.subject.trim() : `Re: ${first.subject.trim()}`.slice(0, 200);
  const id = crypto.randomUUID();
  const child = {
    id,
    to: first.to,
    subject: subject.slice(0, 200),
    subjects: JSON.stringify([subject.slice(0, 200)]),
    text: signed.text,
    signatureText: signed.signatureText,
    signatureImageId: signed.signatureImageId,
    status: "draft",
    companyId: first.companyId,
    campaignId: first.campaignId,
    smtpId: first.smtpId,
    parentId: first.id,
    followUpN: follow,
    language: first.language || "en",
    styleVersion: first.styleVersion || "v5",
    origin: "manual",
    createdAt: now,
    idempotencyKey: `follow:${first.id}:${follow}`,
    personalization: `第 ${follow} 封跟进：人工一键排队，文案来自首封同一次生成。`,
  };

  const signatureCheck = await checkOutreachSignature(t, child);
  if (signatureCheck.error) throw httpError(409, `${signatureCheck.error}（首封发出后签名改过？先在草稿里刷新首封签名，再排跟进）`);

  // 质检走「回复」口径：不要求首封那套三标题和 90 词结构，但事实、禁区、语言、签名一样要过。
  const review = await reviewStoredOutreach(userId, child);
  const gate = manualQualityCheck(review, false);
  if (gate) throw httpError(422, gate.error);

  await t.emails.insert({ ...child, qualityScore: review.final_score, qualityReport: JSON.stringify(review) });
  try {
    const at = await enqueueEmail(userId, { ...(await t.emails.get(id))! }, first.smtpId, lead?.country || "", lead?.timezone, now,
      normalizePace("balanced"), { manualApprovedAt: now, campaignId: first.campaignId, origin: "manual" });
    return { id, scheduledAt: at.toISOString(), score: review.final_score };
  } catch (e) {
    // 排队被拒（政策、邮箱停用、并发变更…）：这封跟进不能留成「看起来能发」的草稿，标记取消并说明原因。
    await t.emails.update(id, { status: "cancelled", error: (e as Error).message.slice(0, 200) });
    throw e;
  }
}
