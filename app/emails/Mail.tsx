"use client";
import ProblemMailActions from "./ProblemMailActions";
import { isDeliveryProblem } from "@/lib/email-workflow";


import { useCallback, useEffect, useState } from "react";
import { Ban, CalendarClock, Eye, FileSignature, Inbox, Mail as MailIcon, PenLine, RefreshCw, Save, Send, ShieldCheck, Undo2 } from "lucide-react";
import MailTimes from "./MailTimes";
import MailPanel, { parseSubjects } from "./MailPanel";
import QualityConfirm, { type QualityPrompt } from "./QualityConfirm";
import { readCache, writeCache } from "../components/client-cache";
import { useCurrentCompany } from "../components/company-context";
import { parseCompanyIds } from "@/lib/company-bind";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Notice,
  PageHeader,
  Select,
  Skeleton,
  Tabs,
  Textarea,
  EMAIL_STATUS,
  statusOf,
  toneOf,
} from "../components/ui";

type Mail = {
  deliveryIssue?: string; deliveryRevision?: number; deletedAt?: string | null;
  id: string; to: string; from?: string; subject: string; subjects?: string; text: string; status: string;
  smtpId: string; sendingAt?: string | null; scheduledAt: string | null; createdAt: string; error: string;
  customerName?: string; replyIntent?: string; replyNeedsAttributionReview?: boolean;
  companyId?: string; signatureText?: string; signatureImageId?: string;
  /** AI 没写出来的降级草稿（正文就是「AI 未生成 …」那份说明），不能发，只能再次生成 */
  degraded?: boolean; campaignId?: string;
};
type Smtp = { id: string; email: string; host: string; port: number; configured: boolean; companyIds?: string[] | string };
type Imap = { id: string; email: string; host: string; port: number; configured: boolean };

type TabId = "inbox" | "sent" | "tasks" | "drafts" | "follow";
const TABS: { id: TabId; label: string }[] = [
  { id: "follow", label: "跟进" },
  { id: "inbox", label: "收件箱" },
  { id: "sent", label: "发件箱" },
  { id: "tasks", label: "任务中心" },
  { id: "drafts", label: "草稿" },
];

/** 「跟进」页签的一条：首封已经发出去，系统同一次调用就写好了这封跟进，到点由人一键排队。 */
type FollowItem = {
  firstId: string;
  to: string;
  customerName: string;
  follow: 1 | 2;
  state: "overdue" | "due" | "upcoming" | "queued" | "sent";
  dueAt: string;
  days: number;
  adds: string;
  canQueue: boolean;
  reason: string;
};
type FollowSummary = { overdue: number; due: number; upcoming: number; queued: number; todo: number };

export default function Mail() {
  const { currentCompanyId, loaded: companiesLoaded } = useCurrentCompany();
  const [tab, setTab] = useState<TabId>("drafts");
  // 每个页签各自缓存：切回来立即有内容，切页签也不用等（见 components/client-cache.ts）
  const cachedMail = readCache<{ emails: Mail[]; counts: Record<string, number> }>(`mail:${currentCompanyId}:drafts`);
  const cachedAccounts = readCache<{ smtp: Smtp[]; imap: Imap[] }>("mail:accounts");
  const [mails, setMails] = useState<Mail[]>(cachedMail?.emails ?? []);
  const [loaded, setLoaded] = useState(Boolean(cachedMail));
  const [counts, setCounts] = useState<Record<string, number>>(cachedMail?.counts ?? {});
  const [follow, setFollow] = useState<FollowItem[]>([]);
  const [followSummary, setFollowSummary] = useState<FollowSummary>({ overdue: 0, due: 0, upcoming: 0, queued: 0, todo: 0 });
  const [smtp, setSmtp] = useState<Smtp[]>(cachedAccounts?.smtp ?? []);
  const [imap, setImap] = useState<Imap[]>(cachedAccounts?.imap ?? []);
  const [msg, setMsg] = useState("");
  const [form, setForm] = useState({ to: "", subject: "", text: "", smtpId: "" });
  const [composeBrand, setComposeBrand] = useState("");
  const [when, setWhen] = useState("");
  const [localTime, setLocalTime] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [viewing, setViewing] = useState<Mail | null>(null);
  /** 质量分不达标、等用户决定的那次操作 */
  const [pendingQuality, setPendingQuality] = useState<{ prompt: QualityPrompt; body: Record<string, unknown>; key: string } | null>(null);
  const closePanel = useCallback(() => setViewing(null), []);

  const load = useCallback(async (t: string) => {
    if (!companiesLoaded || !currentCompanyId) {
      if (companiesLoaded) { setMails([]); setCounts({}); setLoaded(true); }
      return;
    }
    const query = new URLSearchParams({ tab: t });
    if (currentCompanyId) query.set("companyId", currentCompanyId);
    const r = await fetch(`/api/emails?${query}`, { cache: "no-store" });
    setLoaded(true);
    if (!r.ok) return;
    const d = await r.json();
    const emails: Mail[] = d.emails ?? [];
    const nextCounts: Record<string, number> = d.counts ?? {};
    setMails(emails);
    // 跟进页签的数据和角标数字都来自同一次接口，不另算
    if (Array.isArray(d.follow)) setFollow(d.follow as FollowItem[]);
    if (d.followSummary) setFollowSummary(d.followSummary as FollowSummary);
    writeCache(`mail:${currentCompanyId}:${t}`, { emails, counts: nextCounts });
    const url = new URL(location.href);
    const draftId = url.searchParams.get("draft");
    const draft = draftId && (d.emails as Mail[]).find((mail) => mail.id === draftId);
    if (draft) {
      setViewing(draft);
      url.searchParams.delete("draft");
      history.replaceState(null, "", url);
    }
    setCounts(nextCounts);
  }, [companiesLoaded, currentCompanyId]);

  useEffect(() => {
    // 先摆上这个页签上次的数据，再拉新的
    const c = readCache<{ emails: Mail[]; counts: Record<string, number> }>(`mail:${currentCompanyId}:${tab}`);
    if (c) {
      setMails(c.emails);
      setCounts(c.counts);
      setLoaded(true);
    }
    load(tab);
    fetch("/api/settings", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        const allSmtp = (d.smtpAccounts ?? []) as Smtp[];
        const payload = { smtp: currentCompanyId ? allSmtp.filter((account) => (Array.isArray(account.companyIds) ? account.companyIds : parseCompanyIds(account.companyIds)).includes(currentCompanyId)) : [], imap: currentCompanyId ? (d.imapAccounts ?? []) as Imap[] : [] };
        setSmtp(payload.smtp);
        setImap(payload.imap);
        writeCache("mail:accounts", payload);
      })
      .catch(() => {});
  }, [tab, load, currentCompanyId]);

  useEffect(() => {
    const p = new URLSearchParams(location.search);
    const to = p.get("to");
    if (to) {
      setComposeBrand(p.get("companyId") || "");
      setForm({
        to,
        subject: p.get("subject") ?? "",
        text: p.get("text") ?? "",
        smtpId: "",
      });
    }
  }, []);

  /** 跟进：把「今天到期 + 已过期」的一次性排进队列。逐封调同一个接口，失败逐条说明原因。 */
  async function queueAllDue() {
    const list = follow.filter((i) => i.canQueue && (i.state === "due" || i.state === "overdue"));
    if (!list.length) return;
    setBusy("follow-all");
    let ok = 0;
    const errors: string[] = [];
    for (const item of list) {
      try {
        const r = await fetch("/api/emails", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "queue-follow", id: item.firstId, follow: item.follow, confirm: true }),
        });
        const d = await r.json().catch(() => ({}));
        if (r.ok) ok++;
        else errors.push(`${item.customerName}：${d.error || "没排上"}`);
      } catch {
        errors.push(`${item.customerName}：网络异常`);
      }
    }
    setBusy(null);
    setMsg(errors.length ? `已排 ${ok} 封；${errors.length} 封没排上（${errors.slice(0, 3).join("；")}）` : `已排 ${ok} 封跟进，按对方当地时间排队`);
    load("follow");
  }

  async function post(body: Record<string, unknown>, key = String(body.action), okText = "操作成功") {
    setBusy(key);
    try {
      const r = await fetch("/api/emails", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const d = await r.json();
      if (r.status === 422 && d.needsConfirm) {
        setPendingQuality({ prompt: { error: d.error, score: d.score, issues: d.issues ?? [] }, body, key });
        return false;
      }
      // 后端给了 message 就用它的（例如「再次生成」失败时要说清还是没写出来、扣没扣积分）
      setMsg(r.ok ? (typeof d.message === "string" && d.message ? d.message : okText) : d.error || "操作失败");
      if (r.ok) load(tab);
      return r.ok;
    } finally {
      setBusy(null);
    }
  }

  /**
   * 批量把未发邮件的签名对齐到公司档案的当前签名。
   *
   * 公司档案改了签名之后，这些信的正文里还是旧签名，发送闸门会以「签名与公司档案不一致」
   * 把它们挡下来。以前只能一封封点卡片上的「更新签名」，几十封就得点几十次。
   */
  async function syncSignatures() {
    if (!currentCompanyId) return;
    if (!window.confirm("把草稿箱和任务中心里还没发出去的信，签名统一换成公司档案里的当前签名？\n\n· 已发送、发送中的信不会动\n· 已排期的信保留原排期\n· 改动后请刷新页面看结果")) return;
    await post({ action: "refresh-signatures", companyId: currentCompanyId }, "refresh-signatures", "签名已同步");
  }

  return (
    <div className="space-y-5 p-6">
      <PageHeader
        title="邮件管理"
        description="草稿保存不发送；排队前会要求确认。发送失败或结果未知时不会自动重试，避免重复投递。"
        actions={(
          <>
            {smtp[0] && (
              <Button size="sm" icon={<ShieldCheck className="size-4" />} loading={busy === "verify"} onClick={() => post({ action: "verify", id: smtp[0]!.id })}>
                验证 SMTP
              </Button>
            )}
            {imap[0] && (
              <Button size="sm" icon={<RefreshCw className="size-4" />} loading={busy === "sync"} onClick={() => post({ action: "sync", id: imap[0]!.id })}>
                同步收件
              </Button>
            )}
            {currentCompanyId && (
              <Button size="sm" variant="subtle" icon={<FileSignature className="size-4" />} loading={busy === "refresh-signatures"}
                title="公司档案里改过签名之后，把草稿箱和任务中心里还没发出去的信一次性换成新签名"
                onClick={syncSignatures}>
                同步公司签名
              </Button>
            )}
          </>
        )}
      />

      {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

      <div className="grid items-start gap-5 lg:grid-cols-[380px_1fr]">
        <Card>
          <CardHeader icon={<PenLine />} title="撰写 / 载入草稿" description="从客户看板点「写信」会自动填入这里" />
          <div className="space-y-3 p-4">
            <Field label="发件邮箱" hint={smtp.length ? undefined : "还没有发信邮箱，请先在「公司管理 · 邮箱配置」添加"}>
              <Select value={form.smtpId} onChange={(e) => setForm({ ...form, smtpId: e.target.value })}>
                <option value="">选择发信邮箱</option>
                {smtp.map((s) => <option key={s.id} value={s.id}>{s.email}{s.configured ? "" : "（缺授权码）"}</option>)}
              </Select>
            </Field>
            <Field label="收件人">
              <Input type="email" placeholder="buyer@client023.test" value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} />
            </Field>
            <Field label="主题">
              <Input placeholder="邮件主题" value={form.subject} maxLength={200} onChange={(e) => setForm({ ...form, subject: e.target.value })} />
            </Field>
            <Field label="正文">
              <Textarea rows={9} placeholder="正文" value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} />
            </Field>
            <label className="flex items-center gap-2 text-xs text-neutral-600">
              <input type="checkbox" checked={localTime} onChange={(e) => setLocalTime(e.target.checked)} />
              按对方当地时间发送
            </label>
            <Field label={<span className="inline-flex items-center gap-1"><CalendarClock className="size-3.5" aria-hidden />指定时间</span>} hint={localTime ? "已按对方当地工作时间排队，指定时间仅作不早于" : "关闭当地时间后，用这个时间或立即排队"}>
              <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
            </Field>
            <Button
              variant="primary"
              className="w-full"
              icon={<Save className="size-4" />}
              loading={busy === "compose"}
              onClick={async () => {
                const ok = await post({
                  action: "compose", companyId: composeBrand || currentCompanyId || undefined, to: form.to, subject: form.subject, text: form.text, smtpId: form.smtpId,
                });
                if (ok) { setComposeBrand(""); setForm({ to: "", subject: "", text: "", smtpId: form.smtpId }); setTab("drafts"); }
              }}
            >
              保存为草稿
            </Button>
          </div>
        </Card>

        <Card className="min-w-0">
          <Tabs className="px-3" value={tab} onChange={setTab} items={TABS.map((t) => ({ ...t, count: counts[t.id] }))} />
          {tab === "follow" ? (
            <FollowTodo
              items={follow}
              summary={followSummary}
              loading={!loaded}
              busyAll={busy === "follow-all"}
              onQueueAll={queueAllDue}
              onQueue={(item) => post({ action: "queue-follow", id: item.firstId, follow: item.follow, confirm: true },
                `follow:${item.firstId}:${item.follow}`, `第 ${item.follow} 封跟进已排进队列`)}
            />
          ) : !loaded ? (
            <div className="space-y-3 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)}</div>
          ) : mails.length === 0 ? (
            <EmptyState
              icon={tab === "inbox" ? <Inbox /> : <MailIcon />}
              title={{ drafts: "没有草稿", tasks: "任务中心是空的", sent: "发件箱是空的", inbox: "收件箱是空的", follow: "今天没有要发的跟进" }[tab]}
              description={tab === "inbox" ? "配置收信邮箱后点「同步收件」" : tab === "drafts" ? "在左侧撰写，或让 AI 在对话里帮你写" : undefined}
            />
          ) : (
            <ul className="divide-y divide-neutral-100">
              {mails.map((m) => {
                const st = statusOf(EMAIL_STATUS, m.status);
                const editable = m.status === "draft" || m.status === "blocked";
                const options = parseSubjects(m.subjects);
                return (
                  <li key={m.id} className="group px-4 py-3 transition-colors hover:bg-neutral-50/70">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <button onClick={() => setViewing(m)} className="block max-w-full truncate text-left text-sm font-medium text-neutral-900 hover:text-teal-700">
                          {m.subject || "(无主题)"}
                        </button>
                        <p className="mt-0.5 truncate text-xs text-neutral-500">
                          {m.status === "received" ? `来自 ${m.from || m.to}` : `发往 ${m.to}`}
                          {m.customerName ? ` · ${m.customerName}` : ""}
                          {m.replyIntent ? ` · ${m.replyIntent}` : ""}
                        </p>
                        <div className="mt-1 text-xs text-neutral-500"><MailTimes {...m} /></div>
                        {m.replyNeedsAttributionReview && (
                          <p className="mt-1 text-xs text-amber-700">待核对回复归属，未计入客户回复</p>
                        )}
                        {m.error && <p className="mt-1 text-xs text-amber-700">{m.error}</p>}
                        {options.length > 1 && (
                          <p className="mt-1 text-xs text-teal-700">备选标题 {options.length} 个</p>
                        )}
                      </div>
                      {m.degraded && <Badge tone="amber">AI 未生成</Badge>}
                      <Badge tone={isDeliveryProblem(m) ? "amber" : st.tone} dot>{isDeliveryProblem(m) ? "问题邮件" : st.label}</Badge>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      <ProblemMailActions mail={m} allowDelete={tab === "drafts" || tab === "tasks"} onChanged={()=>load(tab)} />
                      {/* 降级草稿（「AI 未生成 …」）正文就是一份说明，发出去没有意义：
                          不给排队/立即发送，只给「再次生成」。重写走任务那条路，不重复扣积分。 */}
                      {m.degraded && m.status === "draft" && !isDeliveryProblem(m) && (
                        <Button size="xs" variant="subtle" icon={<RefreshCw className="size-3" />} loading={busy === `regen-${m.id}`}
                          title="让 AI 用已保存的背调再写一次；写不出来不会扣积分"
                          onClick={() => post({ action: "regenerate", id: m.id }, `regen-${m.id}`, "已重新生成")}>
                          {busy === `regen-${m.id}` ? "正在生成…" : "再次生成"}
                        </Button>
                      )}
                      {editable && !isDeliveryProblem(m) && !m.degraded && (
                        <>
                          <Button size="xs" variant="subtle" icon={<Send className="size-3" />} loading={busy === `queue-${m.id}`}
                            onClick={() => post({ action: "queue", id: m.id, confirm: true, localTime, when: when || undefined }, `queue-${m.id}`)}>
                            {localTime ? "按当地时间排队" : when ? "定时发送" : "排队发送"}
                          </Button>
                          <Button size="xs" variant="ghost" icon={<Send className="size-3" />} loading={busy === `send-${m.id}`}
                            onClick={() => post({ action: "send", id: m.id, confirm: true }, `send-${m.id}`)}>
                            立即发送
                          </Button>
                        </>
                      )}
                      {m.status === "queued" && (
                        <>
                          <Button size="xs" variant="subtle" icon={<Send className="size-3" />} loading={busy === `send-${m.id}`} onClick={() => post({ action: "send", id: m.id }, `send-${m.id}`)}>立即发送</Button>
                          <Button size="xs" variant="ghost" icon={<Undo2 className="size-3" />} onClick={() => post({ action: "cancel", id: m.id }, `cancel-${m.id}`)}>取消</Button>
                        </>
                      )}
                      <Button size="xs" variant="ghost" icon={editable ? <PenLine className="size-3" /> : <Eye className="size-3" />} onClick={() => setViewing(m)}>
                        {editable ? "查看 / 编辑" : "查看正文"}
                      </Button>
                      <Button size="xs" variant="ghost" icon={<Ban className="size-3" />} className="ml-auto text-neutral-400 hover:text-red-600"
                        onClick={() => post({ action: "suppress", email: m.to }, `sup-${m.id}`)}>
                        加入禁止联系
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      <QualityConfirm
        prompt={pendingQuality?.prompt ?? null}
        busy={Boolean(pendingQuality && busy === pendingQuality.key)}
        onCancel={() => setPendingQuality(null)}
        onConfirm={async () => {
          const p = pendingQuality;
          if (!p) return;
          await post({ ...p.body, overrideQuality: true }, p.key);
          setPendingQuality(null);
        }}
      />

      <MailPanel
        mail={viewing}
        smtp={smtp}
        onClose={closePanel}
        onSignatureUpdated={(patch) => {
          setViewing((current) => current && current.id === viewing?.id ? { ...current, ...patch } : current);
          setMsg("签名已更新，请核对后重新确认发送");
          load(tab);
        }}
        onSaved={() => {
          setViewing(null);
          setMsg("草稿已保存");
          load(tab);
        }}
      />
    </div>
  );
}

const FOLLOW_TONE: Record<FollowItem["state"], string> = {
  overdue: "bg-amber-50 text-amber-700",
  due: "bg-amber-50 text-amber-700",
  upcoming: "bg-sky-50 text-sky-700",
  queued: "bg-teal-50 text-teal-700",
  sent: "bg-neutral-100 text-neutral-600",
};

const FOLLOW_LABEL: Record<FollowItem["state"], string> = {
  overdue: "已过期",
  due: "今天该发",
  upcoming: "还没到",
  queued: "已排队",
  sent: "已发过",
};

/**
 * 跟进待办列表（0111）。
 *
 * 为什么单独一栏而不是塞进草稿箱：跟进信不是「还没发的信」，它是「已经该发的第二刀」。
 * 放在草稿里，人要先在几十封草稿里认出哪封是跟进、算清楚今天是第几天，才会去动手；
 * 这里直接把「今天该发 / 已过期几天 / 已经排了」摊开，点一下就进队列。
 */
function FollowTodo({ items, summary, loading, busyAll, onQueue, onQueueAll }: {
  items: FollowItem[];
  summary: FollowSummary;
  loading: boolean;
  busyAll: boolean;
  onQueue: (item: FollowItem) => Promise<boolean>;
  onQueueAll: () => void;
}) {
  const [running, setRunning] = useState("");
  const actionable = items.filter((i) => i.canQueue);
  if (loading && !items.length) return <div className="space-y-3 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)}</div>;
  if (!items.length) {
    return (
      <EmptyState
        icon={<MailIcon />}
        title="今天没有要发的跟进"
        description="首封发出后会按计划天数出现在这里。客户已经回过信的不再列出来。"
      />
    );
  }
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-100 px-4 py-3">
        <p className="text-xs text-neutral-600">
          今天要动手 <span className="font-medium text-neutral-900 tabular-nums">{summary.todo}</span> 封
          {summary.overdue > 0 ? ` · 已过期 ${summary.overdue}` : ""}
          {summary.queued > 0 ? ` · 已排队 ${summary.queued}` : ""}
          {summary.upcoming > 0 ? ` · 还没到 ${summary.upcoming}` : ""}
        </p>
        {actionable.length > 0 && (
          <Button size="xs" loading={busyAll} onClick={onQueueAll}>
            把今天到期的 {actionable.length} 封一起排进队列
          </Button>
        )}
      </div>
      <ul className="divide-y divide-neutral-100">
        {items.map((item) => {
          const key = `${item.firstId}:${item.follow}`;
          return (
            <li key={key} className="px-4 py-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-neutral-900">
                    {item.customerName} <span className="font-normal text-neutral-400">· {item.to}</span>
                  </p>
                  <p className="mt-0.5 text-xs text-neutral-600">
                    第 {item.follow} 封跟进 · {new Date(item.dueAt).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} 到期
                    {item.days < 0 ? ` · 过期 ${-item.days} 天` : item.days > 0 ? ` · 还有 ${item.days} 天` : ""}
                    {item.adds ? ` ｜新增：${item.adds}` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`rounded-full px-2 py-0.5 text-[11px] ${FOLLOW_TONE[item.state]}`}>{FOLLOW_LABEL[item.state]}</span>
                  {item.canQueue ? (
                    <Button size="xs" loading={running === key || busyAll} onClick={async () => {
                      setRunning(key);
                      await onQueue(item);
                      setRunning("");
                    }}>
                      排进队列
                    </Button>
                  ) : (
                    <span className="text-[11px] text-neutral-400">{item.reason}</span>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="px-4 py-3 text-[11px] leading-relaxed text-neutral-400">
        跟进信不自动发。点「排进队列」后会走和首封同一套门禁：品牌政策、事实核查、签名、每日上限和同邮箱间隔都照旧；
        客户已回复、已退订、首封投递有问题的不会出现在这里。
      </p>
    </div>
  );
}
