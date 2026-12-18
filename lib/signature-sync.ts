/**
 * 公司档案里改了签名之后，把**还没发出去的信**一次性对齐到新签名。
 *
 * 为什么需要批量：单封的「更新签名」按钮在每张卡片上（`action=refresh-signature`），
 * 但改一次签名往往要动几十封草稿，一封封点不现实。而签名对不上会直接被发送闸门挡住
 * （`checkOutreachSignature` 返回「邮件签名与公司档案不一致，已留草稿」），
 * 也就是说这些信不改就永远发不出去。
 *
 * 只动三种状态：draft（草稿箱）、queued（任务中心排队中）、blocked（投递被拦）。
 * 已发/发送中/结果未知的一律不碰 —— 信已经出去了，改正文没有意义，只会破坏发送记录。
 */
import { and, eq, inArray } from "drizzle-orm";
import { schema, tenant, httpError } from "@/lib/tenancy";
import { applyCompanySignature, checkOutreachSignature } from "@/lib/outreach-signature";
import { auditDelivery, isDeliveryProblem } from "@/lib/email-workflow";
import { isAutomaticFollowUp } from "@/lib/followup";

/** 这些状态的信还没出去，签名可以改。 */
export const SIGNATURE_SYNC_STATUSES = ["draft", "queued", "blocked"] as const;

export type SignatureSyncItem = {
  id: string;
  to: string;
  subject: string;
  status: string;
  /** changed = 已更新；same = 本来就是新签名；skipped + reason = 没动 */
  result: "changed" | "same" | "skipped";
  reason?: string;
};

export type SignatureSyncReport = {
  companyId: string;
  companyName: string;
  total: number;
  changed: number;
  same: number;
  skipped: number;
  items: SignatureSyncItem[];
  /** 同步后仍然存在的硬问题（例如签名图片丢失），前端要如实提示 */
  warnings: string[];
};

export type SignatureSyncOptions = {
  /** 只算不写。运维脚本先干跑一遍看影响面，确认后再落库。 */
  dryRun?: boolean;
};

/**
 * 把某公司所有未发邮件的签名对齐到当前档案。
 *
 * 每一封都走「读当前值 → 算新值 → 按旧值做条件更新」的乐观锁，避免把用户刚编辑的正文覆盖掉。
 */
export async function refreshCompanySignatures(userId: string, companyId: string, opts: SignatureSyncOptions = {}): Promise<SignatureSyncReport> {
  if (!companyId) throw httpError(400, "请先选择公司");
  const t = tenant(userId);
  const company = await t.companies.get(companyId);
  if (!company) throw httpError(404, "公司档案不存在");

  const mails = await t.emails.list({
    where: and(eq(schema.emails.companyId, companyId),
      inArray(schema.emails.status, [...SIGNATURE_SYNC_STATUSES]))!,
  });

  const report: SignatureSyncReport = {
    companyId, companyName: company.name, total: mails.length,
    changed: 0, same: 0, skipped: 0, items: [], warnings: [],
  };

  for (const m of mails) {
    const base = { id: m.id, to: m.to, subject: m.subject, status: m.status };
    if (m.deletedAt) { report.skipped++; report.items.push({ ...base, result: "skipped", reason: "已删除" }); continue; }
    // 跟进信按「人点了才发」管着，签名由 follow-todo 在排队那一刻按档案重算，这里不碰
    if (isAutomaticFollowUp(m)) { report.skipped++; report.items.push({ ...base, result: "skipped", reason: "跟进信在排队时按档案重算签名" }); continue; }
    // 降级草稿正文是「AI 未生成 …」的说明，没有签名段
    if (m.degraded) { report.skipped++; report.items.push({ ...base, result: "skipped", reason: "AI 未生成的草稿没有签名" }); continue; }

    const signed = applyCompanySignature(company, m.text, m.signatureText);
    const unchanged = signed.text === m.text
      && signed.signatureText === m.signatureText
      && signed.signatureImageId === m.signatureImageId;
    if (unchanged) { report.same++; report.items.push({ ...base, result: "same" }); continue; }

    // 更新前先确认新签名本身是完整的：档案里签名图片丢了的时候，
    // 不能把「图片缺失」这种问题批量糊到几十封信上，先报出来让人修档案。
    const check = await checkOutreachSignature(t, { ...m, ...signed });
    if (check.error) {
      report.skipped++;
      report.items.push({ ...base, result: "skipped", reason: check.error });
      if (!report.warnings.includes(check.error)) report.warnings.push(check.error);
      continue;
    }

    if (opts.dryRun) { report.changed++; report.items.push({ ...base, result: "changed", reason: "干跑：确认后会改" }); continue; }

    const updated = await t.emails.updateWhere(
      and(eq(schema.emails.id, m.id), eq(schema.emails.status, m.status), eq(schema.emails.text, m.text),
        eq(schema.emails.signatureText, m.signatureText), eq(schema.emails.signatureImageId, m.signatureImageId))!,
      {
        ...signed,
        /**
         * 状态、排期、人工确认标记**都不动**，只换签名。
         *
         * 这是和单封「更新签名」刻意不同的地方：单封是「我要改这一封」，所以退回草稿、
         * 清掉确认、重新走一遍；批量是「档案变了，把所有信对齐」，用户期望它们照原计划发。
         * 尤其是排好期的信 —— 不清 manualApprovedAt，它才不会在发送闸门那里又被要求确认一次。
         */
        // 投递有问题的信：保留问题本身，但核对结果作废，需要重新确认一次
        ...(isDeliveryProblem(m)
          ? { deliveryRevision: m.deliveryRevision + 1, deliveryHistory: auditDelivery(m, "signature_synced", "批量同步公司签名，原发送问题仍需核对") }
          : {}),
      },
    );
    if (updated) { report.changed++; report.items.push({ ...base, result: "changed" }); }
    else { report.skipped++; report.items.push({ ...base, result: "skipped", reason: "这封刚被改动，请刷新后再同步" }); }
  }

  return report;
}

/** 前端一键同步用的一句话结果。 */
export function signatureSyncMessage(r: SignatureSyncReport) {
  const head = r.changed
    ? `已把 ${r.changed} 封信的签名更新为「${r.companyName}」的当前签名`
    : `这 ${r.same} 封信的签名已经是最新的`;
  const tail = [
    r.skipped ? `${r.skipped} 封没动` : "",
    r.warnings.length ? `另有问题：${r.warnings.join("；")}` : "",
  ].filter(Boolean).join("，");
  return tail ? `${head}；${tail}` : head;
}
