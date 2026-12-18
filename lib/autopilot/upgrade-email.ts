/**
 * 补到更好的收件人邮箱之后，把它落到「客户档案 + 还没发出去的那封信」上（0106）。
 *
 * 为什么需要单独一层：`contactRound` 花钱查到的是**客户**的邮箱，而信是**独立一行**，
 * 收件地址写死在 `emails.to` 里。只改客户不改信，信照样发给 info@，等于钱白花；
 * 只改信不改客户，下一封信又回到 info@。
 *
 * 边界（宁可不动，也不要动错）：
 * - 只处理 `status = draft` 且没排期、没人工确认、没有投递问题的草稿；
 * - 只处理「草稿收件人 = 客户原来的邮箱」的情况（说明这封信正是发给那个公共信箱的）；
 * - 换收件人必须重新过一遍 `checkRecipient`（品牌归属、冷却期、退订），过了才改；
 * - 称呼跟着新收件箱走：有经过校验的人名就点名，没有就退回公司级称呼。
 */
import { and, eq, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";
import { addressByName, neutralizeGreeting, splitPersonalization, withPersonalization } from "@/lib/write-email";
import { betterEmail, normalizeEmail, sharedMailbox } from "@/lib/email-kind";
import { greetingNameFor, nameMailboxVerdict } from "@/lib/recipient-name";
import { checkRecipient } from "@/lib/recipient-check";
import { emailBelongsToSite } from "@/lib/lead-identity";

export type UpgradeOutcome =
  | { changed: false; reason: string }
  | { changed: true; from: string; to: string; mailId: string; readdressed: boolean };

/**
 * 把 `next` 换成这条线索的收件邮箱。按 email-kind 的用途排序，明确采购入口优先。
 * `name` 必须已经过 `personBelongsToLead` 校验，这里不再校验。
 */
export async function applyBetterEmail(
  t: TenantRepos,
  opts: { leadId: string; next: string; campaignId?: string; name?: string; confidence?: string; provider?: string; expectedAddress?: string; expectedName?: string },
): Promise<UpgradeOutcome> {
  const next = normalizeEmail(opts.next);
  const lead = await t.customers.get(opts.leadId);
  if (!lead) return { changed: false, reason: "客户不存在" };
  const from = normalizeEmail(lead.email);
  if ((opts.expectedAddress !== undefined && normalizeEmail(opts.expectedAddress) !== from) ||
      (opts.expectedName !== undefined && opts.expectedName.trim() !== lead.contactName.trim())) return { changed: false, reason: "查询期间联系人已修改，本次结果留待重新核对" };
  if (!next || next === from) return { changed: false, reason: "邮箱没有变化" };
  if (!betterEmail(next, from)) return { changed: false, reason: `${next} 不比现在的好` };
  if (lead.website && !emailBelongsToSite(next, lead.website)) return { changed: false, reason: "邮箱与公司官网域名不符，保留人工核对" };
  const recipient = await checkRecipient(t, next);
  if (recipient.reason) return { changed: false, reason: recipient.reason };

  const jobs = await t.campaignJobs.list({
    where: opts.campaignId
      ? and(eq(schema.campaignJobs.campaignId, opts.campaignId), eq(schema.campaignJobs.customerId, lead.id))!
      : eq(schema.campaignJobs.customerId, lead.id),
    limit: 500,
  });
  // 同一客户在多个任务里有未确认草稿时一起更新；历史、排期、回复不改。
  let mailId = "";
  let readdressed = false;
  const alt = (() => { try { const value = JSON.parse(lead.altEmails || "[]"); return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []; } catch { return []; } })();
  const changed = await t.customers.updateWhere(and(eq(schema.customers.id, lead.id), eq(schema.customers.email, lead.email), eq(schema.customers.contactName, lead.contactName))!, {
    email: next,
    altEmails: JSON.stringify([...new Set([from, ...alt])].filter((e) => e && normalizeEmail(e) !== next).slice(0, 20)),
    emailConfidence: recipient.verified ? "verified" : opts.confidence || "unverified",
    emailProvider: opts.provider || "",
    /**
     * 0130：只有姓名和这个新地址对得上时，才把姓名记成「这个地址的联系人」。
     * 以前只要是个人样式信箱就写，于是 `tmanning@client014.test` 上挂着领英查到的
     * Ashley Cline —— 地址主人是 T. Manning，姓名是另一个人，写信就被叫成「Hi Ashley」。
     */
    ...(!sharedMailbox(next) && nameMailboxVerdict(next, opts.name || "") !== "mismatch" ? { contactName: opts.name?.trim() || "" } : {}),
    emailConfirmedAt: null,
    updatedAt: new Date(),
  });
  if (!changed) return { changed: false, reason: "客户地址已变化，本次结果不覆盖" };
  for (const job of jobs) {
    const mail = job.emailId ? await t.emails.get(job.emailId) : undefined;
    const touchable =
      Boolean(mail) &&
      mail!.status === "draft" &&
      !mail!.deletedAt &&
      !mail!.deliveryIssue &&
      !mail!.manualApprovedAt &&
      !mail!.scheduledAt &&
      !mail!.parentId &&
      !mail!.idempotencyKey.startsWith("reply:") &&
      normalizeEmail(mail!.to) === from;
    // 换收件人之前先过一遍收件人检查，没过就只改客户档案（信留给人工）
    if (touchable) {
      const parts = splitPersonalization(mail!.text ?? "");
      const greeting = (text: string) => {
        if (!text) return text;
        const neutral = neutralizeGreeting(text, lead.companyName, mail!.language);
        // 0130：个人样式信箱也要先证明姓名属于这个地址，否则一律团队称呼
        const usable = !sharedMailbox(next) && greetingNameFor(next, opts.name || "");
        return usable ? addressByName(neutral, usable, mail!.language) : neutral;
      };
      const body = greeting(parts.body);
      const updated = await t.emails.updateWhere(
        and(eq(schema.emails.id, mail!.id), eq(schema.emails.status, "draft"), eq(schema.emails.to, mail!.to),
          eq(schema.emails.deliveryRevision, mail!.deliveryRevision), eq(schema.emails.text, mail!.text),
          eq(schema.emails.follow1, mail!.follow1), eq(schema.emails.follow2, mail!.follow2),
          eq(schema.emails.deliveryIssue, ""), sql`${schema.emails.deletedAt} is null`,
          sql`${schema.emails.manualApprovedAt} is null`, sql`${schema.emails.scheduledAt} is null`)!,
        {
          to: next,
          text: withPersonalization(body, parts.note),
          follow1: greeting(mail!.follow1),
          follow2: greeting(mail!.follow2),
          recipientCheckedAddress: recipient.address,
          recipientRisk: recipient.risk,
          recipientRiskApproved: false,
          // 换了收件人 = 换了一封信：旧的质量分和人工确认都不再成立
          qualityScore: null,
          qualityReport: "",
          salesStrategy: {},
          manualApprovedAt: null,
          scheduledAt: null,
        },
      );
      readdressed ||= Boolean(updated);
      if (updated) mailId = mail!.id;
    }
  }
  return { changed: true, from, to: next, mailId, readdressed };
}
