"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Pencil, Undo2 } from "lucide-react";
import { Button, Card, EmptyState, Field, Input, Modal, Notice, Textarea, cx, toneOf } from "../components/ui";
import QualityConfirm, { type QualityPrompt } from "../emails/QualityConfirm";
import { REJECT_REASONS, type RejectReason } from "@/lib/reject-reasons";
import { MAILBOX_GROUP_LABEL, MAILBOX_GROUP_ORDER, groupApprovals, meetsThreshold, splitByMailbox } from "@/lib/approval-groups";
import LetterBody, { MailSignatureImage } from "@/app/components/LetterBody";
import { EMAIL_KIND_BADGE, emailKind, emailPurpose, excludedMailboxReason, namedIntoShared, sharedMailbox } from "@/lib/email-kind";
import { nameMismatchesMailbox } from "@/lib/recipient-name";
import type { EmailContactView } from "@/lib/email-contact-review";
import { greetedPerson } from "@/lib/mail-language";
import { editableOutreachBody } from "@/lib/personalization-note";
import { emailConfidenceLabel, type EmailConfidence } from "@/lib/search/types";

export type ApprovalItem = {
  leadId: string;
  company: string;
  country: string;
  buyerType: string;
  email: string;
  score: number | null;
  reason: string;
  /** 0130：客户档案里的联系人姓名，用来判断信里点的名和这个收件箱对不对得上 */
  contactName?: string;
  mail: {
    id: string;
    subject: string;
    text: string;
    signatureText?: string;
    signatureImageId?: string;
    error?: string;
    recipientRisk?: string;
    /** 邮箱来源可信度（public_found = Tavily 网页搜到的，未验证） */
    emailConfidence?: string;
    /** 邮箱是谁给的（hunter / tavily / website）：用来写清「本次由 Tavily 网页兜底」 */
    emailProvider?: string;
    /** 用户确认过这个邮箱的时间 */
    emailConfirmedAt?: string;
    emailContact?: EmailContactView;
  };
};

/** 邮箱需要人工确认才能发：有可信度、不是 verified、还没确认过 */
function needsEmailConfirm(mail: ApprovalItem["mail"]) {
  const c = String(mail.emailConfidence ?? "").trim();
  return !!mail.emailContact?.needsReview || (Boolean(c) && c !== "verified" && !mail.emailConfirmedAt);
}

/**
 * 这个邮箱是谁给的。
 * 只说“网页搜到的”用户会疑神疑鬼；说清「本次由 Tavily 网页兜底（Hunter 额度用尽）」，
 * 他才知道这是系统降级而不是乱编，也才知道为什么突然要自己点一下确认。
 */
function emailSourceText(mail: ApprovalItem["mail"]) {
  const p = String(mail.emailProvider ?? "").trim().toLowerCase();
  if (p === "tavily") return "网页搜索（Tavily）";
  if (p === "hunter") return "由 Hunter 查到";
  if (p === "website") return "从对方官网抓到的";
  return "";
}

async function post(body: Record<string, unknown>) {
  const r = await fetch("/api/emails", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, d };
}

/** 确认这个邮箱可以用（写进 customers.email_confirmed_at），之后这家的信不再被拦 */
async function confirmEmail(leadId: string, email: string, reviewNote: string, sourceUrl: string, contactRole: string, cold: boolean) {
  const r = await fetch("/api/customers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "confirm_email", id: leadId, email, reviewNote, sourceUrl, contactRole, recordColdEvidence: cold }),
  });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, d };
}

/**
 * 待确认的开发信，参照 sohobot 的审核页：左边按匹配分排好的清单，右边一封信的全文。
 * 通过（A）/ 编辑（E）/ 退回（R）/ 跳过，J/K 切换。
 * 所有待确认的信都列出来，按任务合格线分成两组；一键通过只处理达到合格线的，
 * 低于合格线的可以逐封通过，通过前提醒一次。
 */
export default function Approvals({
  items,
  threshold: thresholdValue,
  onChanged,
  onOpenLead,
}: {
  items: ApprovalItem[];
  /** 本任务的合格线（设置里的数字），没有就按 70 */
  threshold?: number;
  onChanged: () => void;
  onOpenLead: (leadId: string) => void;
}) {
  const groups = useMemo(() => groupApprovals(items, thresholdValue), [items, thresholdValue]);
  const { threshold } = groups;
  const list = useMemo(() => [...groups.above, ...groups.below], [groups]);
  // 按信的 id 记住选中哪一封：页面自动刷新、新信插进来时，选中的信不会跳成别的
  const [selId, setSelId] = useState<string | null>(null);
  const [lowAsk, setLowAsk] = useState<ApprovalItem | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ subject: string; text: string } | null>(null);
  const [rejecting, setRejecting] = useState<{ category: RejectReason | ""; note: string } | null>(null);
  const [quality, setQuality] = useState<{ id: string; prompt: QualityPrompt } | null>(null);
  /** 邮箱未验证、需要先确认才能排发的那一封 */
  const [emailAsk, setEmailAsk] = useState<{ item: ApprovalItem; override: boolean; lowOk: boolean; cold?: boolean } | null>(null);
  const [emailReviewNote, setEmailReviewNote] = useState("");
  const [emailReviewUrl, setEmailReviewUrl] = useState("");
  const [emailReviewRole, setEmailReviewRole] = useState("");
  const [emailReviewResult, setEmailReviewResult] = useState("");
  const coldReview = emailAsk?.cold ? emailAsk.item.mail.emailContact?.coldRecipient : undefined;
  const namedReview = !!emailAsk && !sharedMailbox(emailAsk.item.email);
  useEffect(() => { setEmailReviewNote(""); setEmailReviewUrl(""); setEmailReviewRole(""); setEmailReviewResult(""); }, [emailAsk?.item.mail.id]);
  const found = selId ? list.findIndex((x) => x.mail.id === selId) : -1;
  const idx = found >= 0 ? found : 0;
  const cur = list[idx];
  const high = groups.bulk;
  const go = useCallback((i: number) => {
    const x = list[Math.max(0, Math.min(list.length - 1, i))];
    if (x) setSelId(x.mail.id);
  }, [list]);

  // 选中的信被通过/退回后不在列表里了，就停在原来的位置（下一封）
  const lastIdx = useRef(0);
  useEffect(() => {
    if (found >= 0) lastIdx.current = found;
    else if (selId && list.length) setSelId(list[Math.min(lastIdx.current, list.length - 1)].mail.id);
  }, [found, selId, list]);

  const approve = useCallback(async (id: string, override = false, lowOk = false) => {
    const item = list.find((x) => x.mail.id === id);
    if (item && !lowOk && !meetsThreshold(item, threshold)) {
      setLowAsk(item);
      return false;
    }
    setBusy(true);
    const r = await post({ action: "queue", id, confirm: true, localTime: true, overrideQuality: override });
    setBusy(false);
    if (r.status === 422 && r.d.needsConfirm) {
      setQuality({ id, prompt: { error: r.d.error, score: r.d.score, issues: r.d.issues ?? [] } });
      return false;
    }
    // 邮箱来自网页搜索（Tavily 兜底）：先让用户确认这个地址能用，再继续排发
    if (r.status === 422 && r.d.needsEmailConfirm) {
      if (item) setEmailAsk({ item: { ...item, mail: { ...item.mail, ...(r.d.emailContact ? { emailContact: r.d.emailContact } : {}) } }, override, lowOk, cold: r.d.needsColdRecipientProof === true });
      else setMsg(r.d.error || "先确认这个邮箱可以用");
      return false;
    }
    setMsg(r.ok ? "已通过，将按对方当地上午发送（周末也发）" : r.d.error || "操作失败");
    if (r.ok) onChanged();
    return r.ok;
  }, [onChanged, list, threshold]);

  /** 确认邮箱 → 立刻接着走原来的通过流程（质量检查、排期都在 approve 里，不另开一条路） */
  async function confirmEmailThenApprove() {
    if (!emailAsk) return;
    const { item, override, lowOk } = emailAsk;
    setBusy(true);
    const r = await confirmEmail(item.leadId, item.email, emailReviewNote, emailReviewUrl, emailReviewRole, !!coldReview);
    setBusy(false);
    if (!r.ok) {
      setEmailReviewResult(r.d.error || "确认邮箱失败");
      return;
    }
    setEmailAsk(null);
    setMsg(r.d.message || "已确认邮箱");
    onChanged();
    if (!coldReview) await approve(item.mail.id, override, lowOk);
  }

  async function verifyCurrentRecipient() {
    if (!emailAsk) return;
    setBusy(true);
    try {
      const response = await fetch("/api/customers", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "verify_email_recipient", id: emailAsk.item.leadId, email: emailAsk.item.email }) });
      const d = await response.json().catch(() => ({}));
      const source = d.verification?.source === "cache" ? "（复用近期记录）"
        : d.verification?.source === "provider" ? "（独立验证服务）"
        : d.verification?.source === "dns" ? "（只检查域名）" : "";
      setEmailReviewResult((response.ok ? d.message || "验证完成；尚未排期" : d.error || "未获得验证结论") + source);
      if (response.ok) onChanged();
    } catch { setEmailReviewResult("验证未完成，请稍后重试。"); }
    finally { setBusy(false); }
  }

  /**
   * 批量通过只做「确定能过」的那部分。
   *
   * 以前这里把所有失败都算成「没过质量检查」—— 实际上最常见的失败是邮箱待确认（422 needsEmailConfirm），
   * 用户看到的是「批过了，但只过了 0 封」，既不知道卡在哪，也不知道该怎么办。
   * 现在按原因分开计数，并直接把选中项跳到第一封需要确认邮箱的信上。
   */
  async function approveAllHigh() {
    setBusy(true);
    let ok = 0;
    let quality = 0;
    let other = 0;
    let lastError = "";
    const needEmail: string[] = [];
    let firstNeedEmail = "";
    for (const x of high) {
      const r = await post({ action: "queue", id: x.mail.id, confirm: true, localTime: true, bulkApproval: true });
      if (r.ok) {
        ok++;
        continue;
      }
      if (r.status === 422 && r.d.needsEmailConfirm) {
        needEmail.push(x.company || x.email);
        if (!firstNeedEmail) firstNeedEmail = x.mail.id;
        continue;
      }
      if (r.status === 422 && r.d.needsConfirm) {
        quality++;
        continue;
      }
      other++;
      lastError = r.d.error || lastError;
    }
    setBusy(false);
    const parts = [`已通过 ${ok} 封`];
    if (needEmail.length) {
      const names = needEmail.slice(0, 2).join("、");
      parts.push(`${needEmail.length} 封要先确认收件邮箱（${names}${needEmail.length > 2 ? "…" : ""}），已带你到第一封`);
    }
    if (quality) parts.push(`${quality} 封没过质量检查`);
    if (other) parts.push(`${other} 封失败${lastError ? `：${lastError}` : ""}`);
    setMsg(parts.join("；"));
    if (firstNeedEmail) setSelId(firstNeedEmail);
    onChanged();
  }

  async function saveEdit() {
    if (!cur || !editing) return;
    setBusy(true);
    const r = await post({ action: "revise", id: cur.mail.id, subject: editing.subject, text: editing.text });
    setBusy(false);
    setMsg(r.ok ? "已保存修改" : r.d.error || "保存失败");
    if (r.ok) {
      setEditing(null);
      onChanged();
    }
  }

  async function refreshSignature(id: string) {
    setBusy(true);
    try {
      const r = await post({ action: "refresh-signature", id });
      setMsg(r.ok ? "签名已更新，请核对预览后确认发送" : r.d.error || "更新签名失败");
      if (r.ok) onChanged();
    } catch {
      setMsg("网络异常，签名未更新");
    } finally {
      setBusy(false);
    }
  }

  async function reject(category: RejectReason, note: string) {
    if (!cur) return;
    setBusy(true);
    const r = await post({ action: "reject", id: cur.mail.id, category, reason: note.trim() });
    setBusy(false);
    setRejecting(null);
    setMsg(
      r.ok
        ? category === "不是目标客户"
          ? "已退回，这家客户已标为不合格"
          : `已退回。之后同一品牌写信会避开“${category}${note.trim() ? `：${note.trim().slice(0, 30)}` : ""}”`
        : r.d.error || "操作失败",
    );
    if (r.ok) onChanged();
  }

  // 键盘：A 通过 / E 编辑 / R 退回 / J K 上下切换（输入框里不触发）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || editing || rejecting != null || quality || lowAsk || !cur) return;
      const k = e.key.toLowerCase();
      if (k === "j") go(idx + 1);
      else if (k === "k") go(idx - 1);
      else if (k === "a" && cur.email) void approve(cur.mail.id);
      else if (k === "e") setEditing({ subject: cur.mail.subject, text: editableOutreachBody(cur.mail.text, cur.mail.signatureText) });
      else if (k === "r") setRejecting({ category: "", note: "" });
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cur, idx, go, editing, rejecting, quality, lowAsk, approve]);

  if (!list.length) return <Card><EmptyState icon={<Check />} title="没有待确认的信" description="新写好的信会出现在这里" className="py-10" /></Card>;

  /** 0106：把「Hi Monica,」改成「致 X 团队，」—— 收件箱是公共/部门信箱时不该点某个人的名 */
  const fixGreeting = async (x: ApprovalItem) => {
    setBusy(true);
    const r = await post({ action: "neutralize_greeting", id: x.mail.id });
    setBusy(false);
    setMsg(r.ok ? "已改成公司级称呼，不再点名" : String((r.d as { error?: string }).error || "改称呼失败"));
    if (r.ok) onChanged();
  };

  const tier = (v: number | null) => (v == null ? "" : v >= 85 ? "A" : v >= 70 ? "B" : "C");
  // 普通函数而不是组件：自动刷新时按钮不重新挂载，键盘焦点不会丢
  const item = (x: ApprovalItem, i: number) => (
    <button
      key={x.mail.id}
      type="button"
      aria-current={i === idx ? "true" : undefined}
      onClick={() => { go(i); setEditing(null); }}
      className={cx(
        "flex w-full items-center gap-3 rounded-[10px] p-3 text-left transition-colors",
        i === idx ? "bg-surface shadow-[0_0_0_1px_var(--border),0_2px_6px_rgba(10,15,28,0.05)]" : "hover:bg-neutral-100",
      )}
    >
      <span className="min-w-0 flex-1">
        <span className={cx("block truncate text-sm font-medium", i < groups.above.length ? "text-neutral-900" : "text-neutral-700")}>
          {x.company}
          {x.mail.recipientRisk && " · 有风险"}
          {x.email && emailKind(x.email) !== "personal" && (
            <span className="ml-1.5 rounded bg-amber-50 px-1 align-middle text-[10px] font-normal text-amber-800 ring-1 ring-amber-200 ring-inset">{EMAIL_KIND_BADGE[emailKind(x.email)]}</span>
          )}
          {namedIntoShared(x.email, greetedPerson(x.mail.text)) && (
            <span title="收件箱是公共/部门信箱，信里却点了某个人的名：收信人会觉得发错了人。打开这封信可以一键改回公司级称呼" className="ml-1 rounded bg-red-50 px-1 align-middle text-[10px] font-normal text-red-700 ring-1 ring-red-200 ring-inset">
              点名
            </span>
          )}
          {/*
            0130：个人样式信箱，但信里写的名字对不上这个地址（tmanning@ 写成 Hi Ashley）。
            姓名来自领英背调，只证明属于这家公司；邮箱来自官网，只说明公司有这个地址。
          */}
          {!sharedMailbox(x.email) && nameMismatchesMailbox(x.email, greetedPerson(x.mail.text), x.contactName || "") && (
            <span title="信里称呼的人和这个邮箱对不上：这个姓名来自公司背调，不代表是这个信箱的主人。打开这封信可以一键改回公司级称呼" className="ml-1 rounded bg-red-50 px-1 align-middle text-[10px] font-normal text-red-700 ring-1 ring-red-200 ring-inset">
              错名
            </span>
          )}
        </span>
        <span className={cx("mt-0.5 block truncate text-xs", x.email ? "text-neutral-500" : "text-red-600")}>{x.email ? [x.country, tier(x.score)].filter(Boolean).join(" · ") : "缺少收件邮箱"}</span>
      </span>
      <span className={cx("text-sm font-semibold tabular-nums", i < groups.above.length ? "text-neutral-900" : "text-neutral-500")}>{x.score ?? "—"}</span>
    </button>
  );

  return (
    <div className="space-y-5">
      {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-[13px] text-neutral-500">确认后按收件人当地上午发出（周末也照发）；退回选原因，AI 之后写这个品牌的信会避开。</p>
        {high.length > 0 && (
          <Button variant="primary" loading={busy} onClick={approveAllHigh}>批量通过可直接确认 · {high.length} 封</Button>
        )}
      </div>
      <div className="grid items-start gap-7 lg:grid-cols-[250px_minmax(0,1fr)] xl:grid-cols-[250px_minmax(0,1fr)_240px]">
        {/* 左：清单，按合格线分两组 */}
        <nav aria-label="待确认清单" className="space-y-1 lg:sticky lg:top-6 lg:max-h-[calc(100dvh-8rem)] lg:overflow-y-auto">
          {(() => {
            // 0106：达到合格线的按收件箱类型分组（发给人 → 发给部门 → 发给公共信箱）。
            // 一键通过的是「发给人」那批；公共信箱的信是公司介绍，混在同一个列表里会被顺手批量发出去。
            const by = splitByMailbox(groups.above);
            const pos = new Map(list.map((x, i) => [x.mail.id, i]));
            const at = (x: ApprovalItem) => pos.get(x.mail.id) ?? 0;
            return (
              <>
                <p className="px-1 pb-1 text-[11px] font-medium tracking-[0.04em] text-neutral-500">达到合格线 · {groups.above.length}</p>
                {MAILBOX_GROUP_ORDER.map((kind) =>
                  by[kind].length ? (
                    <div key={kind} className="pb-1">
                      <p className="px-1 pt-2 pb-1 text-[11px] text-neutral-400">
                        {MAILBOX_GROUP_LABEL[kind]} · {by[kind].length}
                      </p>
                      {by[kind].map((x) => item(x, at(x)))}
                    </div>
                  ) : null,
                )}
              </>
            );
          })()}
          {groups.below.length > 0 && (
            <>
              <p className="px-1 pt-4 pb-1 text-[11px] font-medium tracking-[0.04em] text-neutral-500">低于合格线 · {groups.below.length} · 逐封决定</p>
              {list.slice(groups.above.length).map((x, j) => item(x, groups.above.length + j))}
            </>
          )}
        </nav>

        {/* 中：信本身，像一张纸 */}
        {cur && (
          <section aria-label="开发信" className="min-w-0 space-y-4">
            <article className="rounded-2xl bg-surface px-6 py-7 shadow-[0_0_0_1px_var(--border),0_12px_32px_-16px_rgba(10,15,28,0.14)] sm:px-11 sm:py-9">
              <div className="flex flex-wrap gap-x-6 gap-y-1 text-[13px] text-neutral-500">
                <span>致 {cur.email ? <b className="font-medium text-neutral-900">{cur.email}</b> : <span className="text-red-600">缺少收件邮箱，先到客户看板补邮箱</span>}
                  {cur.email && emailKind(cur.email) === "generic" && (
                    <span title="公司共用联系入口，按公司团队写信；确认来源与用途后使用" className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800 ring-1 ring-amber-200 ring-inset">公共邮箱</span>
                  )}
                </span>
                <span>{cur.company}</span>
                <span>对方当地上午发出（9:00–16:30，周末也发）</span>
              </div>
              <div className="mt-4 space-y-1 rounded-lg bg-neutral-50 px-3 py-2 text-xs text-neutral-600">
                <p>邮箱用途：{cur.mail.emailContact?.purpose || emailPurpose(cur.email).label}</p>
                <p>{cur.mail.emailContact?.explanation || emailPurpose(cur.email).explanation}</p>
                {cur.mail.emailContact?.coldRecipient && <p>精准收件：{cur.mail.emailContact.coldRecipient.autoEligible ? "负责人及逐地址验证通过" : cur.mail.emailContact.coldRecipient.reason}</p>}
                <p>收件核验：{cur.mail.emailContact?.verification || "未记录有效核验结果"}</p>
                <p>来源：{cur.mail.emailContact?.provider || emailSourceText(cur.mail) || "来源未记录"}</p>
                {cur.mail.emailContact?.sourceUrls.map(url => <a key={url} href={url} target="_blank" rel="noopener noreferrer" className="block truncate underline">{url}</a>)}
                {cur.mail.emailContact?.reviewed && <p>人工确认依据：{cur.mail.emailContact.reviewNote}</p>}
                {excludedMailboxReason(cur.email) && <p className="text-red-700">{excludedMailboxReason(cur.email)}</p>}
              </div>
              {namedIntoShared(cur.email, greetedPerson(cur.mail.text)) && (
                <p className="mt-4 inline-flex flex-wrap items-center gap-2 rounded-md bg-red-50 px-2 py-1 text-xs text-red-700 ring-1 ring-red-200 ring-inset">
                  这封信在给 <b className="font-medium">{greetedPerson(cur.mail.text)}</b> 写信，收件箱却是公共/部门信箱 —— 对方会觉得发错了人。
                  <Button size="sm" variant="subtle" disabled={busy} onClick={() => void fixGreeting(cur)}>改成公司级称呼</Button>
                </p>
              )}
              {!sharedMailbox(cur.email) && nameMismatchesMailbox(cur.email, greetedPerson(cur.mail.text), cur.contactName || "") && (
                <p className="mt-4 inline-flex flex-wrap items-center gap-2 rounded-md bg-red-50 px-2 py-1 text-xs text-red-700 ring-1 ring-red-200 ring-inset">
                  信里称呼 <b className="font-medium">{greetedPerson(cur.mail.text)}</b>，但收件箱是 <b className="font-medium">{cur.email}</b> —— 名字和地址对不上，对方会觉得发错了人。
                  <Button size="sm" variant="subtle" disabled={busy} onClick={() => void fixGreeting(cur)}>改成公司级称呼</Button>
                </p>
              )}
              {needsEmailConfirm(cur.mail) && (
                <p className="mt-4 inline-flex flex-wrap items-center gap-2 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-800 ring-1 ring-amber-200 ring-inset">
                  收件邮箱是{emailConfidenceLabel(cur.mail.emailConfidence as EmailConfidence) || "未验证"}
                  {emailSourceText(cur.mail) ? `（${emailSourceText(cur.mail)}）` : ""}
                  ，系统先留在草稿；确认这个邮箱可以用之后，这封信会继续排发。
                </p>
              )}
              {!meetsThreshold(cur, threshold) && (
                <p className="mt-4 inline-flex rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-800 ring-1 ring-amber-200 ring-inset">低于合格线 {threshold}：系统判断不太像目标客户，发不发由你决定</p>
              )}
              {editing ? (
                <div className="mt-6 space-y-3">
                  <Field label="主题"><Input value={editing.subject} onChange={(e) => setEditing({ ...editing, subject: e.target.value })} /></Field>
                  <Field label="正文" hint="只改发给客户的正文；个性化说明会保留，不会发出"><Textarea rows={16} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} /></Field>
                  {(cur.mail.signatureText || cur.mail.signatureImageId) && <Field label="邮件签名"><div className="whitespace-pre-wrap text-sm">{cur.mail.signatureText}<MailSignatureImage id={cur.mail.signatureImageId} /></div></Field>}
                  <div className="flex gap-2">
                    <Button variant="primary" loading={busy} onClick={saveEdit}>保存修改</Button>
                    <Button onClick={() => setEditing(null)}>取消</Button>
                  </div>
                </div>
              ) : (
                <>
                  {cur.mail.recipientRisk && <Notice tone="warning">有风险 · {cur.mail.recipientRisk === "catch_all" ? "全收邮箱" : "验证结果不确定"}，请逐封确认。</Notice>}
                  <h2 className="mt-7 text-[22px] leading-snug font-semibold tracking-[-0.015em] text-neutral-900">{cur.mail.subject}</h2>
                  {cur.mail.error && <Notice tone="warning">{cur.mail.error}</Notice>}
                  <LetterBody text={cur.mail.text} signatureImageId={cur.mail.signatureImageId} className="mt-4 text-[15px] leading-[1.7] text-neutral-800" />
                  <Button size="sm" variant="subtle" className="mt-3" disabled={busy} onClick={() => void refreshSignature(cur.mail.id)}>更新为公司档案签名</Button>
                </>
              )}
            </article>
            {!editing && (
              // 浮在页面底部：信再长也不用滚到底才能点通过
              <div className="sticky bottom-4 z-10 flex justify-center">
                <div className="flex flex-wrap items-center gap-1 rounded-2xl bg-neutral-900 p-1.5 shadow-[0_12px_28px_-10px_rgba(10,15,28,0.45)]">
                  <button type="button" disabled={!cur.email || !!excludedMailboxReason(cur.email) || busy} onClick={() => approve(cur.mail.id)} className="inline-flex h-10 items-center gap-1.5 rounded-[10px] bg-background px-4 text-sm font-semibold text-neutral-900 hover:opacity-90 disabled:opacity-50">
                    <Check className="size-4" aria-hidden />通过<kbd className="ml-1 text-[11px] font-normal text-neutral-500">A</kbd>
                  </button>
                  <button type="button" onClick={() => setEditing({ subject: cur.mail.subject, text: editableOutreachBody(cur.mail.text, cur.mail.signatureText) })} className="inline-flex h-10 items-center gap-1.5 rounded-[10px] px-3.5 text-sm text-background/90 hover:bg-white/10">
                    <Pencil className="size-4" aria-hidden />编辑<kbd className="ml-1 text-[11px] opacity-50">E</kbd>
                  </button>
                  <button type="button" onClick={() => setRejecting({ category: "", note: "" })} className="inline-flex h-10 items-center gap-1.5 rounded-[10px] px-3.5 text-sm text-background/90 hover:bg-white/10">
                    <Undo2 className="size-4" aria-hidden />退回<kbd className="ml-1 text-[11px] opacity-50">R</kbd>
                  </button>
                  <span className="mx-1 h-5 w-px bg-white/15" aria-hidden />
                  <button type="button" onClick={() => go(idx + 1)} className="inline-flex h-10 items-center gap-1.5 rounded-[10px] px-3.5 text-[13px] text-background/70 hover:bg-white/10">
                    下一封<kbd className="ml-1 text-[11px] opacity-60">J</kbd>
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* 右：为什么写给它 */}
        {cur && (
          <aside className="hidden space-y-5 text-[13px] xl:block">
            <div>
              <p className="text-[11px] font-medium tracking-[0.04em] text-neutral-500">为什么写给它</p>
              <p className="mt-2.5 flex items-baseline gap-2">
                <span className="text-[32px] leading-none font-medium tracking-[-0.03em] tabular-nums">{cur.score ?? "—"}</span>
                <span className="text-neutral-500">{tier(cur.score) ? `${tier(cur.score)} 档` : "未打分"}</span>
              </p>
              <span className="mt-3 block h-[3px] rounded-full bg-neutral-100" aria-hidden>
                <span className="block h-[3px] rounded-full bg-neutral-900" style={{ width: `${Math.max(4, Math.min(100, cur.score ?? 0))}%` }} />
              </span>
            </div>
            <dl className="grid grid-cols-[44px_minmax(0,1fr)] gap-x-3 gap-y-2.5 border-t border-[var(--border)] pt-4">
              <dt className="text-neutral-500">国家</dt><dd>{cur.country || "—"}</dd>
              <dt className="text-neutral-500">类型</dt><dd>{cur.buyerType || "—"}</dd>
            </dl>
            {cur.reason && <p className="border-t border-[var(--border)] pt-4 leading-relaxed text-neutral-700">{cur.reason}</p>}
            <button type="button" onClick={() => onOpenLead(cur.leadId)} className="font-medium text-teal-700 hover:underline">完整背调报告 →</button>
          </aside>
        )}
      </div>
      <Modal open={rejecting != null} onClose={() => setRejecting(null)} title="退回这封信" description="选一个原因，AI 之后写信会避开；“不是目标客户”会把这家标为不合格" footer={
        <>
          <Button onClick={() => setRejecting(null)}>取消</Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={!rejecting?.category || (rejecting.category === "其他" && !rejecting.note.trim())}
            onClick={() => rejecting?.category && reject(rejecting.category, rejecting.note)}
          >
            退回
          </Button>
        </>
      }>
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {REJECT_REASONS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setRejecting((r) => ({ category: c, note: r?.note ?? "" }))}
                className={cx("rounded-full border px-3 py-1 text-sm", rejecting?.category === c ? "border-teal-600 bg-teal-50 text-teal-800" : "border-neutral-200 text-neutral-700 hover:border-teal-300")}
              >
                {c}
              </button>
            ))}
          </div>
          <Textarea
            rows={3}
            value={rejecting?.note ?? ""}
            onChange={(e) => setRejecting((r) => ({ category: r?.category ?? "", note: e.target.value }))}
            placeholder={rejecting?.category === "其他" ? "说一句哪里不好（必填），例如：开头太套路" : "补充一句（选填），例如：不要写 48 小时报价"}
          />
        </div>
      </Modal>
      <Modal open={lowAsk != null} onClose={() => setLowAsk(null)} title="这封信低于合格线，确定要发吗？" description={lowAsk ? `${lowAsk.company} 的匹配分是 ${lowAsk.score ?? "—"}，低于这个任务的合格线 ${threshold}。系统判断它不太像目标客户，但你更了解情况，可以照样发。` : ""} footer={
        <>
          <Button onClick={() => setLowAsk(null)}>再想想</Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={async () => {
              const x = lowAsk;
              setLowAsk(null);
              if (x) await approve(x.mail.id, false, true);
            }}
          >
            确定发送
          </Button>
        </>
      }>
        <p className="text-sm text-neutral-600">通过后同样按对方当地工作时间发送，也同样要过质量检查。</p>
      </Modal>
      <Modal open={emailAsk != null} onClose={() => setEmailAsk(null)} title="核对收件邮箱的来源与用途" description={emailAsk ? `${emailAsk.item.company} · ${emailAsk.item.email}。人工确认用途不会把邮箱标为已验证，也不保证最终送达；换地址后需要重新确认。` : ""} footer={
        <>
          <Button onClick={() => setEmailAsk(null)}>再看看</Button>
          {coldReview && <Button loading={busy} onClick={verifyCurrentRecipient}>逐地址验证（不发信）</Button>}
          <Button variant="primary" loading={busy} disabled={!!emailAsk && (coldReview ? emailReviewNote.trim().length < 8 || !emailReviewUrl.trim() || (namedReview && !emailReviewRole.trim()) : emailPurpose(emailAsk.item.email).needsReview && emailReviewNote.trim().length < 8)} onClick={confirmEmailThenApprove}>{coldReview ? "只保存核对依据" : "记录依据并继续"}</Button>
        </>
      }>
        <div className="space-y-3">
          <p className="text-sm text-neutral-600">核对公司归属，以及此邮箱是否接收供应商合作或可以转交采购。隐私、奖励等无关用途不能通过确认放行。</p>
          <Field label="来源及用途核对依据" hint="例如：官网联系页列为业务入口，可转交采购；至少 8 个字"><Textarea rows={3} value={emailReviewNote} onChange={e => setEmailReviewNote(e.target.value)} /></Field>
          <Field label={coldReview ? "客户官网证据链接（必填）" : "来源网页（选填）"}><Input value={emailReviewUrl} onChange={e => setEmailReviewUrl(e.target.value)} placeholder="https://…/contact" /></Field>
          {coldReview && namedReview && <Field label="当前采购相关岗位" hint="按官网证据填写；姓名取客户档案中的当前联系人"><Input value={emailReviewRole} onChange={e => setEmailReviewRole(e.target.value)} placeholder="Category Buyer" /></Field>}
          {emailReviewResult && <p role="status" className="text-sm text-neutral-700">{emailReviewResult}</p>}
        </div>
      </Modal>
      <QualityConfirm
        prompt={quality?.prompt ?? null}
        onCancel={() => setQuality(null)}
        onConfirm={async () => {
          const q = quality;
          setQuality(null);
          if (q) await approve(q.id, true, true);
        }}
      />
    </div>
  );
}
