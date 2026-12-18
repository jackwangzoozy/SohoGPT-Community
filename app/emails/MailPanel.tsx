"use client";

import { useEffect, useState } from "react";
import { isDeliveryProblem, type DeliveryAudit } from "@/lib/email-workflow";
import { Clock, Save } from "lucide-react";
import { Badge, Button, Drawer, Field, Input, Notice, Select, Textarea, EMAIL_STATUS, cx, statusOf } from "../components/ui";
import LetterBody, { MailSignatureImage } from "@/app/components/LetterBody";
import { editableOutreachBody } from "@/lib/personalization-note";
import { followDueDate, followState, parseFollowPlan } from "@/lib/follow-state";

export type PanelMail = {
  deliveryIssue?: string; deliveryRevision?: number; deletedAt?: string | null; deliveryHistory?: DeliveryAudit[];
  id: string; to: string; subject: string; subjects?: string; text: string; status: string;
  recipientRisk?: string;
  companyId?: string; signatureText?: string; signatureImageId?: string;
  campaignId?: string; scheduledTaskId?: string; followUpN?: number;
  smtpId: string; scheduledAt: string | null; createdAt: string; error: string;
  /** 写信时按客户国家定的语言；跟进信跟着首封同语言 */
  language?: string;
  follow1?: string;
  follow2?: string;
  /** 跟进计划的 JSON（afterDays + 这封新增了什么价值），给下面展示用 */
  followPlan?: string;
  /**
   * 这两封跟进「已经人工发过」的时间（0032）。跟进信不自动发，是用户复制到邮箱里发的，
   * 没有这个标记就会重复发同一封。null / undefined = 还没发。
   */
  follow1SentAt?: string | null;
  follow2SentAt?: string | null;
  /** 这两封跟进是否已经由系统排队（0111）：{1?: 计划时间, 2?: 计划时间} */
  followQueued?: { 1?: string; 2?: string };
};

/* 跟进信状态算在 lib/follow-state.ts 里（纯函数、可注入 now，方便测时间边界） */

export function parseSubjects(raw?: string | null) {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    const out: string[] = [];
    for (const item of list) {
      const text = String(item ?? "").replace(/\s+/g, " ").trim();
      if (!text || out.some((s) => s.toLowerCase() === text.toLowerCase())) continue;
      out.push(text);
      if (out.length === 3) break;
    }
    return out;
  } catch {
    return [];
  }
}

function subjectsForSave(selected: string, options: string[]) {
  const out: string[] = [];
  for (const item of [selected, ...options]) {
    const text = item.replace(/\s+/g, " ").trim();
    if (!text || out.some((s) => s.toLowerCase() === text.toLowerCase())) continue;
    out.push(text);
    if (out.length === 3) break;
  }
  return out;
}
type Smtp = { id: string; email: string };

/** 只有草稿 / 被拦截的邮件可以编辑，其余只读 */
export const editable = (m: PanelMail) => m.status === "draft" || m.status === "blocked";

/**
 * 邮件侧滑面板：查看正文；草稿可编辑后“保存草稿”。
 *
 * 接口契约不变：/api/emails 没有“更新草稿”动作，保存 = compose 新草稿 + cancel 旧草稿（旧的进入“任务中心 · 已取消”）。
 * 若后端以后增加 update 动作，只需替换 onSave 的实现。
 */
export default function MailPanel({
  mail,
  smtp,
  onClose,
  onSaved,
  onSignatureUpdated,
}: {
  mail: PanelMail | null;
  smtp: Smtp[];
  onClose: () => void;
  onSaved: (newId: string) => void;
  onSignatureUpdated: (patch: Pick<PanelMail, "text" | "signatureText" | "signatureImageId" | "status" | "scheduledAt" | "error">) => void;
}) {
  const [form, setForm] = useState({ to: "", subject: "", text: "", smtpId: "", subjects: [] as string[] });
  const [saving, setSaving] = useState(false);
  const [updatingSignature, setUpdatingSignature] = useState(false);
  const [err, setErr] = useState("");
  const open = mail !== null;
  /** 跟进信「已发」标记（本地态：标记完不用整列表重刷，面板里立刻能看到） */
  const [followSent, setFollowSent] = useState<{ 1: string | null; 2: string | null }>({ 1: null, 2: null });
  const [followBusy, setFollowBusy] = useState(0);
  const [copied, setCopied] = useState(0);
  const [warning, setWarning] = useState("");
  useEffect(() => {
    setWarning("");
    if (mail?.status !== "sent" || mail.followUpN || !(mail.campaignId || mail.scheduledTaskId)) return;
    const controller = new AbortController();
    fetch("/api/emails?followUpSource=" + encodeURIComponent(mail.id), { cache: "no-store", signal: controller.signal })
      .then((r) => r.json()).then((r) => setWarning(r.warning || r.error || ""))
      .catch(() => { if (!controller.signal.aborted) setWarning("未能核对跟进身份，请刷新重试"); });
    return () => controller.abort();
  }, [mail]);

  useEffect(() => {
    if (!mail) return;
    const subjects = parseSubjects(mail.subjects);
    const withCurrent = mail.subject.trim() && !subjects.some((s) => s.toLowerCase() === mail.subject.trim().toLowerCase())
      ? [mail.subject.trim(), ...subjects].slice(0, 3)
      : subjects;
    setForm({ to: mail.to, subject: mail.subject, text: editableOutreachBody(mail.text, mail.signatureText), smtpId: mail.smtpId, subjects: withCurrent });
    setErr("");
  }, [mail]);

  // 跟进标记跟着信件走：换一封信就重新取库里的值
  useEffect(() => {
    setFollowSent({ 1: mail?.follow1SentAt ?? null, 2: mail?.follow2SentAt ?? null });
    setCopied(0);
  }, [mail?.id, mail?.follow1SentAt, mail?.follow2SentAt]);

  /** 标记 / 撤销「这封跟进我已经发了」。跟进信是人工复制发出的，系统只能记用户点的这一下。 */
  async function markFollow(n: 1 | 2, sent: boolean) {
    if (!mail) return;
    setFollowBusy(n);
    setErr("");
    const r = await fetch("/api/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "follow-sent", id: mail.id, follow: n, sent }),
    });
    const d = await r.json().catch(() => ({}));
    setFollowBusy(0);
    if (!r.ok) {
      setErr(d.error || "标记失败");
      return;
    }
    setFollowSent({ 1: d.follow1SentAt ?? null, 2: d.follow2SentAt ?? null });
  }

  async function copyFollow(n: 1 | 2, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(n);
      setTimeout(() => setCopied(0), 2000);
    } catch {
      setErr("复制失败，请手动选中正文复制");
    }
  }

  const canEdit = mail ? editable(mail) : false;
  const dirty =
    mail !== null &&
    (form.to !== mail.to || form.subject !== mail.subject || form.text !== editableOutreachBody(mail.text, mail.signatureText) || form.smtpId !== mail.smtpId);

  async function refreshSignature() {
    if (!mail) return;
    setUpdatingSignature(true);
    setErr("");
    try {
      const response = await fetch("/api/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "refresh-signature", id: mail.id }),
      });
      const result = await response.json();
      if (response.ok) onSignatureUpdated(result.mail);
      else setErr(result.error || "更新签名失败");
    } catch {
      setErr("网络异常，签名未更新");
    } finally {
      setUpdatingSignature(false);
    }
  }

  async function save() {
    if (!mail) return;
    setSaving(true);
    setErr("");
    try {
      const r = await fetch("/api/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: isDeliveryProblem(mail) ? "revise" : "compose",
          ...(isDeliveryProblem(mail) ? { id: mail.id } : {}),
          to: form.to.trim(),
          subject: form.subject,
          subjects: subjectsForSave(form.subject, form.subjects),
          text: form.text,
          smtpId: form.smtpId,
          // 服务端接回旧草稿的个性化说明、任务和品牌，并撤销旧草稿（0059）
          replaces: mail.id,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error || "保存失败");
        return;
      }
      onSaved(String(d.id || mail.id));
    } catch {
      setErr("网络异常，未保存");
    } finally {
      setSaving(false);
    }
  }

  const st = mail ? statusOf(EMAIL_STATUS, mail.status) : null;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      label="邮件详情"
      title={canEdit ? "编辑草稿" : "查看邮件"}
      meta={st ? <Badge tone={st.tone} dot>{st.label}</Badge> : undefined}
      footer={
        <>
          <p className="min-w-0 flex-1 text-xs">
            {err ? <span className="text-red-600">{err}</span> : canEdit ? <span className="text-neutral-400">保存后生成新草稿，原草稿移入“任务中心 · 已取消”</span> : null}
          </p>
          <Button size="sm" onClick={onClose}>关闭</Button>
          {canEdit && (
            <Button size="sm" variant="primary" icon={<Save className="size-3.5" />} onClick={save} disabled={!dirty} loading={saving}>
              保存草稿
            </Button>
          )}
        </>
      }
    >
      {mail && (
        <div className="space-y-4 px-5 py-4">
          <p className="flex items-center gap-1.5 text-xs text-neutral-500 tabular-nums">
            <Clock className="size-3.5" aria-hidden />
            创建于 {new Date(mail.createdAt).toLocaleString("zh-CN")}
            {mail.scheduledAt && ` · 定时 ${new Date(mail.scheduledAt).toLocaleString("zh-CN")}`}
          </p>
          {mail.recipientRisk && <Notice tone="warning">有风险 · {mail.recipientRisk === "catch_all" ? "全收邮箱" : "验证结果不确定"}</Notice>}
          {warning && <Notice tone="warning">{warning}</Notice>}
          {mail.error && <Notice tone="warning">{mail.error}</Notice>}
          {!!mail.deliveryHistory?.length && <details className="rounded-lg border border-neutral-200 p-3 text-xs"><summary className="cursor-pointer font-medium">问题处理记录</summary><div className="mt-2 space-y-2">{mail.deliveryHistory.map((entry,i)=><p key={i}><span className="text-neutral-500">{new Date(entry.at).toLocaleString("zh-CN")}</span> · {entry.note || entry.error}</p>)}</div></details>}
          {mail.companyId && !mail.followUpN && (canEdit || mail.status === "queued") && (
            <Button size="sm" variant="subtle" loading={updatingSignature} disabled={dirty || saving} onClick={refreshSignature}>更新为公司档案签名</Button>
          )}

          <Field label={mail.status === "received" ? "收件邮箱" : "收件人"}>
            <Input value={form.to} disabled={!canEdit || mail.deliveryIssue === "unknown"} onChange={(e) => setForm({ ...form, to: e.target.value })} />
          </Field>
          <Field label="主题">
            <Input value={form.subject} disabled={!canEdit} maxLength={200} onChange={(e) => setForm({ ...form, subject: e.target.value })} />
          </Field>
          {form.subjects.length > 1 && (
            <div>
              <p className="mb-1.5 text-xs text-neutral-500">{canEdit ? "备选标题，点一个作为本封主题" : "备选标题"}</p>
              <div className="flex flex-wrap gap-2">
                {form.subjects.map((option) => {
                  const active = form.subject.trim().toLowerCase() === option.toLowerCase();
                  return canEdit ? (
                    <button
                      key={option}
                      type="button"
                      onClick={() => setForm({ ...form, subject: option })}
                      className={`rounded-full border px-2.5 py-1 text-left text-xs ${active ? "border-teal-600 bg-teal-50 text-teal-800" : "border-neutral-200 bg-white text-neutral-700 hover:border-teal-300"}`}
                    >
                      {option}
                    </button>
                  ) : (
                    <span key={option} className={`rounded-full border px-2.5 py-1 text-xs ${active ? "border-teal-600 bg-teal-50 text-teal-800" : "border-neutral-200 text-neutral-600"}`}>
                      {option}
                    </span>
                  );
                })}
              </div>
            </div>
          )}
          {canEdit && (
            <Field label="发信邮箱">
              <Select value={form.smtpId} onChange={(e) => setForm({ ...form, smtpId: e.target.value })}>
                <option value="">选择发信邮箱</option>
                {smtp.map((s) => <option key={s.id} value={s.id}>{s.email}</option>)}
              </Select>
            </Field>
          )}
          <Field label="正文">
            {canEdit ? (
              <Textarea className="min-h-[45vh] resize-y" value={form.text} maxLength={20000} onChange={(e) => setForm({ ...form, text: e.target.value })} />
            ) : (
              // 纯文本渲染，不解析 HTML，防止收件中的脚本/追踪内容执行
              <div className="rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2.5 text-sm leading-relaxed break-words whitespace-pre-wrap text-neutral-800">
                <LetterBody text={mail.text} signatureImageId={mail.signatureImageId} />
              </div>
            )}
          </Field>
          {canEdit && (mail.signatureText || mail.signatureImageId) && (
            <Field label="邮件签名"><div className="whitespace-pre-wrap text-sm">{mail.signatureText}<MailSignatureImage id={mail.signatureImageId} /></div></Field>
          )}
          {(mail.follow1 || mail.follow2) && (
            <details className="rounded-lg border border-neutral-200 bg-white px-3 py-2">
              <summary className="cursor-pointer text-xs text-neutral-600">
                已同时写好两封跟进信{mail.language && mail.language !== "en" ? "（同语言）" : ""}，到点前不会发
              </summary>
              <div className="mt-3 space-y-3">
                {([1, 2] as const).map((n) => {
                  const text = n === 1 ? mail.follow1 : mail.follow2;
                  if (!text) return null;
                  const plan = parseFollowPlan(mail.followPlan)[n - 1];
                  const afterDays = plan?.afterDays ?? (n === 1 ? 3 : 7);
                  const sentAt = followSent[n];
                  const due = followDueDate(mail, afterDays);
                  const state = followState(mail, sentAt, due, afterDays);
                  // 0111：这封跟进可能已经由「跟进」页签排进队列 —— 那就不该再提示「今天该发」或让人复制重发
                  const queuedRaw = mail.followQueued?.[n] ?? "";
                  const queuedAt = queuedRaw ? new Date(queuedRaw) : null;
                  const queued = queuedRaw
                    ? queuedAt && Number.isFinite(queuedAt.getTime())
                      ? `已排队 · ${queuedAt.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}`
                      : "已排队"
                    : "";
                  return (
                    <div key={n} className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                        <span className="font-medium text-neutral-700">第 {n} 封跟进</span>
                        <span className="text-neutral-500">· 首封后约 {afterDays} 天</span>
                        {plan?.adds ? <span className="text-neutral-500">｜新增：{plan.adds}</span> : null}
                        <span className={cx("rounded-full px-2 py-0.5 text-[11px]", state.tone)}>{state.label}</span>
                        {queued ? <span className="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] text-teal-700">{queued}</span> : null}
                      </div>
                      <div className="rounded-md border border-neutral-200 bg-neutral-50 px-3 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap text-neutral-800">
                        <LetterBody text={text} />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button size="xs" variant="ghost" onClick={() => void copyFollow(n, text)}>
                          {copied === n ? "已复制" : "复制正文"}
                        </Button>
                        {sentAt ? (
                          <Button size="xs" variant="ghost" disabled={followBusy === n} onClick={() => void markFollow(n, false)}>
                            撤销已发标记
                          </Button>
                        ) : queued ? (
                          <span className="text-[11px] text-neutral-400">已交给系统排队，不用再复制</span>
                        ) : (
                          <Button size="xs" disabled={followBusy === n} onClick={() => void markFollow(n, true)}>
                            标记为已发
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
                <p className="text-[11px] text-neutral-400">
                  跟进信不会自动发。复制到自己的邮箱发出去之后点「标记为已发」，免得下次又发一遍。
                </p>
              </div>
            </details>
          )}
        </div>
      )}
    </Drawer>
  );
}
