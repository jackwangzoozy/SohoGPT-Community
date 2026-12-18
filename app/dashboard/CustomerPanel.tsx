"use client";

import { useCallback, useEffect, useState } from "react";
import {
  ArrowRightLeft,
  Bot,
  Clock,
  GitMerge,
  Globe,
  History,
  Inbox,
  Languages,
  Mail,
  MapPin,
  MessageCircle,
  Phone,
  Plus,
  Radar,
  Send,
  StickyNote,
  Tag,
  UserRound,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { Avatar, Badge, Button, Drawer, EmptyState, Notice, Select, Skeleton, Textarea, STAGE_TONE, cx, toneOf } from "../components/ui";
import { readCache, writeCache } from "../components/client-cache";
import { EMAIL_LANGUAGES, EMAIL_LANGUAGE_LABELS, languageForCountry } from "@/lib/mail-language";
import { timezoneGuessedAsUtc } from "@/lib/autopilot/send-time";
import { CONFIDENCE, RUN_CN, parseTags } from "./sourcing";
import { useCurrentCompany } from "../components/company-context";

type Detail = {
  customer: {
    id: string; companyName: string; contactName?: string; website: string; email: string; phone: string; whatsapp?: string; country: string;
    stage: string; source: string; notes: string; updatedAt: string; altEmails: string[]; altWebsites: string[];
    timezone?: string;
    assessmentLabel?: string;
    /** 写信语言覆盖：空串 = 按国家推断（languageForCountry） */
    language?: string;
    channel?: string; confidence?: string; tags?: string[]; fitScore?: number | null; lastSeenAt?: string | null;
  };
  assessments?: { id: string; product: string; score: number; qualified: boolean; threshold: number; ruleVersion: string; createdAt: string; reason: string; manual: boolean }[];
  sources?: Source[];
  timeline: { id: string; at: string; kind: string; title: string; detail?: string; status?: string }[];
  duplicates: { id: string; companyName: string; email: string; website: string; stage: string; reasons: string[] }[];
};
type Lite = { id: string; companyName: string; email: string };
type Source = {
  id: string; channel: string; channelLabel: string; sourceUrl: string; confidence: string; tags: unknown; fields: unknown;
  evidence: Record<string, unknown> | null; runId: string; actor: string; runStatus: string | null; runInput: unknown; createdAt: string;
};

const KIND: Record<string, { Icon: LucideIcon; color: string }> = {
  email_out: { Icon: Send, color: "bg-sky-100 text-sky-700" },
  email_in: { Icon: Inbox, color: "bg-emerald-100 text-emerald-700" },
  stage: { Icon: ArrowRightLeft, color: "bg-violet-100 text-violet-700" },
  note: { Icon: StickyNote, color: "bg-neutral-100 text-neutral-600" },
  created: { Icon: Plus, color: "bg-neutral-100 text-neutral-600" },
  merged: { Icon: GitMerge, color: "bg-amber-100 text-amber-700" },
  autopilot: { Icon: Bot, color: "bg-teal-100 text-teal-700" },
  evidence: { Icon: Radar, color: "bg-orange-100 text-orange-700" },
};

/**
 * 客户详情侧滑面板（任务 8）：字段、往来时间线、编辑备注、删除、合并重复客户。
 */
export default function CustomerPanel({
  customerId,
  all,
  onClose,
  onChanged,
  onDraft,
}: {
  customerId: string | null;
  all: Lite[];
  onClose: () => void;
  onChanged: () => void;
  onDraft: (id: string) => void;
}) {
  const { currentCompanyId } = useCurrentCompany();
  const [data, setData] = useState<Detail | null>(null);
  const [notes, setNotes] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState("");
  const [section, setSection] = useState("经营状况");
  const [report, setReport] = useState("");
  const open = customerId !== null;

  const load = useCallback(async (id: string) => {
    const r = await fetch(`/api/customers/${id}?companyId=${encodeURIComponent(currentCompanyId)}`, { cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      setMsg(d.error || "加载失败");
      setData(null);
      return;
    }
    setData(d as Detail);
    const parts = splitNotes((d as Detail).customer.notes);
    setReport(parts.report);
    setNotes(parts.mine);
    writeCache(`customer:${currentCompanyId}:${id}`, d as Detail);
  }, [currentCompanyId]);

  useEffect(() => {
    setMsg("");
    setPick("");
    /**
     * 同一个客户第二次点开时先用上次的详情铺满，再后台刷新。
     * 否则每次点开都是「空白抽屉 → 三个灰条 → 内容」，来回对照几个客户时特别晃眼。
     */
    const cached = customerId ? readCache<Detail>(`customer:${currentCompanyId}:${customerId}`) : undefined;
    setData(cached ?? null);
    if (cached) {
      const parts = splitNotes(cached.customer.notes);
      setReport(parts.report);
      setNotes(parts.mine);
    }
    if (customerId) void load(customerId);
  }, [customerId, currentCompanyId, load]);

  async function saveNotes() {
    if (!data) return;
    setBusy(true);
    const r = await fetch("/api/customers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "update", id: data.customer.id, notes: joinNotes(report, notes), expectedUpdatedAt: data.customer.updatedAt }),
    });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) {
      setMsg(r.status === 409 ? "客户已被更新，已重新加载，请重新编辑" : d.error || "保存失败");
      if (r.status === 409) void load(data.customer.id);
      return;
    }
    setMsg("备注已保存");
    void load(data.customer.id);
    onChanged();
  }

  async function remove() {
    if (!data || !confirm(`确定删除「${data.customer.companyName}」？往来邮件会保留，客户记录与其事件将被删除。`)) return;
    setBusy(true);
    const r = await fetch(`/api/customers/${data.customer.id}`, { method: "DELETE" });
    setBusy(false);
    if (!r.ok) {
      setMsg((await r.json().catch(() => ({}))).error || "删除失败");
      return;
    }
    onChanged();
    onClose();
  }

  async function act(action: "priority" | "not_target" | "research", sectionName?: string) {
    if (!data) return;
    setBusy(true);
    const r = await fetch("/api/customers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, id: data.customer.id, section: sectionName }),
    });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) {
      setMsg(d.error || "操作失败");
      return;
    }
    setMsg(action === "research" ? (d.qualified ? "这一节已重写" : `已更新。${(d.reasons || []).join("、")}`) : "已更新");
    void load(data.customer.id);
    onChanged();
  }

  async function saveLanguage(language: string) {
    if (!data || language === (data.customer.language ?? "")) return;
    setBusy(true);
    const r = await fetch("/api/customers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "update", id: data.customer.id, language }),
    });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) {
      setMsg(d.error || "语言设置失败");
      return;
    }
    setMsg(language ? `写信语言已固定为${EMAIL_LANGUAGE_LABELS[language as keyof typeof EMAIL_LANGUAGE_LABELS]}` : "写信语言改回按国家推断");
    void load(data.customer.id);
    onChanged();
  }

  async function merge(sourceId: string, name: string) {
    if (!data || !confirm(`把「${name}」合并进「${data.customer.companyName}」？\n副客户的邮箱、网站、备注、往来记录都会并入当前客户，然后删除副客户。`)) return;
    setBusy(true);
    const r = await fetch(`/api/customers/${data.customer.id}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceId }),
    });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) {
      setMsg(d.error || "合并失败");
      return;
    }
    setMsg(d.already ? "该客户已合并过" : `已合并「${name}」`);
    setPick("");
    void load(data.customer.id);
    onChanged();
  }

  const c = data?.customer;
  const others = all.filter((x) => x.id !== customerId);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      label="客户详情"
      width="max-w-2xl"
      title={
        <span className="flex items-center gap-2.5">
          {c && <Avatar name={c.companyName} />}
          <span className="truncate">{c?.companyName ?? "客户详情"}</span>
        </span>
      }
      meta={c ? <Badge tone={STAGE_TONE[c.stage] ?? "neutral"} dot>{c.stage}</Badge> : undefined}
      footer={
        <>
          <Button variant="danger" size="sm" icon={<Trash2 className="size-3.5" />} disabled={!c || busy} onClick={remove}>
            删除客户
          </Button>
          <span className="flex-1" />
          <Button size="sm" onClick={onClose}>关闭</Button>
        </>
      }
    >
      <div className="space-y-6 px-5 py-4">
        {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

        {!c ? (
          msg ? null : (
            <div className="space-y-3">
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-24 w-full" />
            </div>
          )
        ) : (
          <>
            <section className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border border-neutral-200 bg-neutral-50/60 p-4 text-sm">
              {([
                [UserRound, "联系人", c.contactName || "未填写"],
                [Mail, "邮箱", [c.email, ...c.altEmails].filter(Boolean).join("、")],
                [Globe, "网站", [c.website, ...c.altWebsites].filter(Boolean).join("、")],
                [Phone, "电话", c.phone],
                [MessageCircle, "WhatsApp", c.whatsapp || ""],
                [MapPin, "国家", timezoneGuessedAsUtc(c.country, c.timezone) ? `${c.country || "未填写"} · 时区按 UTC 估计` : c.country],
                [Tag, "来源", c.source],
                [Clock, "更新于", new Date(c.updatedAt).toLocaleString("zh-CN")],
              ] as const).map(([Icon, k, v]) => (
                <div key={k} className="min-w-0">
                  <p className="flex items-center gap-1 text-[11px] text-neutral-500"><Icon className="size-3" aria-hidden />{k}</p>
                  <p className="mt-0.5 truncate text-neutral-900" title={v}>{v || "—"}</p>
                </div>
              ))}
            </section>

            {/* 国家只是概率：马德里的公司可能全英文、国内采购商在德国分部可能用中文，所以给一条覆盖 */}
            <section className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="flex items-center gap-1 text-[11px] text-neutral-500">
                <Languages className="size-3" aria-hidden />写信语言
              </span>
              <Select
                value={c.language || ""}
                disabled={busy}
                onChange={(e) => void saveLanguage(e.target.value)}
                aria-label="写信语言"
                className="h-8 w-48 text-xs"
              >
                <option value="">按国家推断（{EMAIL_LANGUAGE_LABELS[languageForCountry(c.country)]}）</option>
                {EMAIL_LANGUAGES.map((l) => (
                  <option key={l} value={l}>{EMAIL_LANGUAGE_LABELS[l]}</option>
                ))}
              </Select>
              <span className="text-[11px] text-neutral-500">开发信与跟进信都按这里写</span>
            </section>

            <section className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={() => act("priority")}>重点跟进</Button>
              <Button size="sm" disabled={busy} onClick={() => act("not_target")}>不是目标客户</Button>
              <Button size="sm" disabled={busy || !c.email} onClick={() => { onClose(); onDraft(c.id); }}>起草并去确认</Button>
              <Select value={section} onChange={(e) => setSection(e.target.value)} aria-label="重新背调某一节" className="h-8 w-40 text-xs">
                {["企业基本信息", "经营状况", "信用与合规线索", "采购与业务匹配", "关键对外触点", "关键联系人", "合作风险评估", "分级与建议", "来源"].map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </Select>
              <Button size="sm" disabled={busy} onClick={() => act("research", section)}>重新背调这一节</Button>
            </section>
            {report && (
              <section>
                <h3 className="mb-2 text-xs font-semibold text-neutral-700">背调报告</h3>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-xs text-neutral-700">{report}</pre>
              </section>
            )}
            {!!data?.assessments?.length && (
              <details className="text-xs text-neutral-600">
                <summary className="cursor-pointer font-medium">客户匹配评估记录（与开发信质量分分开）</summary>
                <ul className="mt-2 space-y-2">{data.assessments.map(a => <li key={a.id} className="rounded border border-neutral-200 p-2">
                  <p>{a.product} · {a.score} 分 · {a.qualified ? "合格" : "不合格"} · 合格线 {a.threshold}{a.manual ? " · 人工改判" : ""}</p>
                  <p>{new Date(a.createdAt).toLocaleString()} · {a.ruleVersion}</p><p>{a.reason}</p>
                </li>)}</ul>
              </details>
            )}
            <SourcesSection c={c} sources={data.sources ?? []} />

            <section>
              <h3 className="mb-1.5 text-xs font-semibold text-neutral-700">我的备注</h3>
              <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={4} maxLength={10000} aria-label="我的备注" />
              <div className="mt-2 flex justify-end">
                <Button size="sm" variant="primary" disabled={notes === splitNotes(c.notes).mine} loading={busy} onClick={saveNotes}>
                  保存备注
                </Button>
              </div>
            </section>

            <section>
              <h3 className="mb-3 flex items-center gap-2 text-xs font-semibold text-neutral-700">
                往来时间线 <span className="rounded-full bg-neutral-100 px-1.5 text-[11px] font-normal text-neutral-500 tabular-nums">{data.timeline.length}</span>
              </h3>
              {data.timeline.length === 0 ? (
                <EmptyState icon={<History />} title="暂无记录" description="发信、收信、阶段变更都会出现在这里" className="py-6" />
              ) : (
                <ol className="relative space-y-4 before:absolute before:top-2 before:bottom-2 before:left-[13px] before:w-px before:bg-neutral-200">
                  {data.timeline.map((i) => {
                    const k = KIND[i.kind] ?? KIND.note!;
                    return (
                      <li key={i.id} className="relative flex gap-3">
                        <span className={cx("relative z-10 flex size-7 shrink-0 items-center justify-center rounded-full ring-4 ring-surface", k.color)}>
                          <k.Icon className="size-3.5" aria-hidden />
                        </span>
                        <div className="min-w-0 flex-1 pt-0.5">
                          <div className="flex items-baseline gap-2">
                            <p className="min-w-0 flex-1 truncate text-sm text-neutral-900">{i.title}</p>
                            {i.status && <Badge>{i.status}</Badge>}
                          </div>
                          {i.detail && <p className="truncate text-xs text-neutral-500" title={i.detail}>{i.detail}</p>}
                          <p className="text-[11px] text-neutral-400 tabular-nums">{new Date(i.at).toLocaleString("zh-CN")}</p>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>

            <section className="rounded-xl border border-amber-200 bg-amber-50/50 p-4">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-amber-900"><GitMerge className="size-3.5" aria-hidden />合并重复客户</h3>
              {data.duplicates.length > 0 ? (
                <ul className="mt-3 space-y-2">
                  {data.duplicates.map((d) => (
                    <li key={d.id} className="flex items-center gap-2 rounded-lg border border-amber-200 bg-surface px-3 py-2 text-sm">
                      <Avatar name={d.companyName} size="sm" />
                      <span className="min-w-0 flex-1 truncate">{d.companyName} <span className="text-xs text-neutral-500">{d.email || d.website}</span></span>
                      {d.reasons.map((r) => <Badge key={r} tone="amber">{r}</Badge>)}
                      <Button size="xs" disabled={busy} onClick={() => merge(d.id, d.companyName)}>合并进来</Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-xs text-neutral-500">没有发现邮箱、网站或企业域名相同的客户。</p>
              )}
              <div className="mt-3 flex gap-2">
                <Select value={pick} onChange={(e) => setPick(e.target.value)} className="min-w-0 flex-1" aria-label="选择要合并的客户">
                  <option value="">手动选择要合并进来的客户…</option>
                  {others.map((o) => <option key={o.id} value={o.id}>{o.companyName}{o.email ? ` · ${o.email}` : ""}</option>)}
                </Select>
                <Button disabled={!pick || busy} onClick={() => merge(pick, others.find((o) => o.id === pick)?.companyName ?? "")}>
                  合并
                </Button>
              </div>
            </section>
          </>
        )}
      </div>
    </Drawer>
  );
}

const FIELD_CN: Record<string, string> = { companyName: "公司名", website: "官网", email: "邮箱", phone: "电话", country: "国家" };

function splitNotes(notes: string) {
  const reportAt = notes.indexOf("[背调报告]");
  const notesAt = notes.indexOf("[我的备注]");
  if (reportAt < 0 && notesAt < 0) return { report: "", mine: notes };
  return {
    report: reportAt >= 0 ? notes.slice(reportAt, notesAt > reportAt ? notesAt : undefined).trim() : "",
    mine: notesAt >= 0 ? notes.slice(notesAt + "[我的备注]".length).trim() : "",
  };
}

function joinNotes(report: string, mine: string) {
  if (!report) return mine;
  return `${report}\n\n[我的备注]\n${mine}`.trim();
}

/** 来源与证据：每次被采集命中一条；展开看原始字段快照、可信度理由、产生它的运行参数 */
function SourcesSection({ c, sources }: { c: Detail["customer"]; sources: Source[] }) {
  const conf = c.confidence ? CONFIDENCE[c.confidence] : undefined;
  return (
    <section>
      <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold text-neutral-700">
        来源与证据
        {conf && <span title={conf.hint}><Badge tone={conf.tone}>{conf.label}</Badge></span>}
        {parseTags(c.tags).map((t) => <Badge key={t} tone={t === "海关线索" ? "violet" : "sky"}>{t}</Badge>)}
        {c.fitScore != null && <span className="font-normal text-neutral-500" title="客户与品牌产品的匹配分，与开发信质量分分开">客户匹配 {c.fitScore}</span>}
      </h3>
      {c.assessmentLabel && <p className="mb-2 text-[11px] text-neutral-500">{c.assessmentLabel}</p>}
      {sources.length === 0 ? (
        <p className="text-xs text-neutral-500">{c.source && c.source !== "ai" ? "来自固定任务采集器或手工录入，没有逐条证据记录。" : "手工录入或 AI 对话添加，没有采集证据。"}</p>
      ) : (
        <ul className="space-y-2">
          {sources.map((s) => {
            const sc = CONFIDENCE[s.confidence];
            const reasons = Array.isArray(s.evidence?._confidenceReasons) ? (s.evidence?._confidenceReasons as string[]) : [];
            const ev = Object.fromEntries(Object.entries(s.evidence ?? {}).filter(([k]) => !k.startsWith("_")));
            const fields = Array.isArray(s.fields) ? (s.fields as string[]) : [];
            return (
              <li key={s.id}>
                <details className="group rounded-lg border border-neutral-200 bg-surface text-xs">
                  <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2">
                    <Badge>{s.channelLabel}</Badge>
                    {sc && <Badge tone={sc.tone}>{sc.label}</Badge>}
                    <span className="min-w-0 flex-1 truncate text-neutral-600" title={s.sourceUrl}>{s.sourceUrl || "（无来源地址）"}</span>
                    <span className="shrink-0 text-neutral-400 tabular-nums">{new Date(s.createdAt).toLocaleDateString("zh-CN")}</span>
                  </summary>
                  <div className="space-y-2 border-t border-neutral-100 px-3 py-2">
                    {fields.length > 0 && <p className="text-neutral-600">提供了：{fields.map((f) => FIELD_CN[f] ?? f).join("、")}</p>}
                    {reasons.length > 0 && <p className="text-neutral-600">可信度依据：{reasons.join("、")}</p>}
                    {s.sourceUrl && /^https?:\/\//.test(s.sourceUrl) && (
                      <a href={s.sourceUrl} target="_blank" rel="noreferrer noopener" className="inline-block text-teal-700 hover:underline">打开原始来源 ↗</a>
                    )}
                    <p className="text-neutral-500">
                      运行 <span className="font-mono">{s.runId.slice(0, 8)}</span> · 数据源 <span className="font-mono">{s.actor}</span>
                      {s.runStatus ? ` · ${RUN_CN[s.runStatus] ?? s.runStatus}` : ""}
                    </p>
                    {s.runInput != null && (
                      <pre className="max-h-32 overflow-auto rounded bg-neutral-50 p-2 font-mono text-[11px] text-neutral-600">{JSON.stringify(s.runInput, null, 2)}</pre>
                    )}
                    <pre className="max-h-48 overflow-auto rounded bg-neutral-50 p-2 font-mono text-[11px] text-neutral-600">{JSON.stringify(ev, null, 2)}</pre>
                  </div>
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
