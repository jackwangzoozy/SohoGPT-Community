"use client";
import ProblemMailActions from "../emails/ProblemMailActions";
import { isPendingApproval } from "@/lib/email-workflow";
import type { EmailContactView } from "@/lib/email-contact-review";


import { writeLeaseActive } from "@/lib/autopilot/write-lease";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Coins, Mail, Map, Pause, Play, Square } from "lucide-react";
import { Badge, Button, CAMPAIGN_STATUS, Card, CardHeader, Drawer, Field, Input, Modal, Notice, Select, Textarea, statusOf, toneOf, type Tone } from "../components/ui";
import { readCache, writeCache } from "../components/client-cache";
import QualityConfirm, { type QualityPrompt } from "../emails/QualityConfirm";
import Approvals from "./Approvals";
import LeadEvidence, { type LeadEvidenceView } from "./LeadEvidence";
import type { CampaignReviewSummary, CampaignOutcome } from "@/lib/autopilot/review-funnel";
import LetterBody from "@/app/components/LetterBody";
import { ALL_PRODUCT_LINES } from "@/lib/product-lines";
import { doneChipLabel } from "@/lib/autopilot/end-copy";

type Detail = {
  filterCounts?: Record<string, number>;
  reviewFunnel?: CampaignReviewSummary;
  outcome?: CampaignOutcome;
  sampleCount?: number;
  settings: {
    level: string; autonomy: string; budgetMode: string; mode: string;
    reserve: number; cap: number; goal: number; pace: string; paceId: string;
    startedAt: string; runtimeMs: number; dailyCap: number; dailyCapCredits: number; budgetValue: number;
    scoreThreshold: number;
    firstRoundMaps?: boolean;
    /** 本任务只推哪条产品线（0044）；空串 = 全部产品线 */
    product?: string;
  };
  pause: { reason: string; code: string; creditsToday: number; dailyCap: number } | null;
  /** 补邮箱降级（0050）：Hunter 额度用尽后由网页兜底顶上，产出都要人工确认 */
  degrade?: { code: string; reason: string; at: string } | null;
  stats: {
    newLeads: number; newToday: number; researched: number; qualified: number;
    draftsPending: number; draftsConfirmed: number; draftsSent: number; replied?: number;
    unwritten?: { total: number; pending?: number; closed?: number; finding_email?: number; finding_person?: number; no_email: number; email_hold?: number; other_brand: number; duplicate: number; failed: number; waiting: number };
    creditsUsed: number; creditsToday: number; costPerQualified: number | null;
  };
  title?: string;
  countries?: string[];
  buyerTypes?: string[];
  status?: string;
  ended?: string;
  endCode?: "budget" | "goal" | "stopped" | "unknown" | null;
  leads: {
    id: string; companyName: string; email: string; country: string; state: string; low?: boolean; score: number | null; reason: string; status: string;
    /** 邮箱来源可信度 + 人工确认时间：待确认页据此提示「网页搜到的，确认后继续」 */
    emailConfidence?: string; emailConfirmedAt?: string;
    /** 邮箱是谁给的（hunter/tavily/website），待确认页据此写明「本次由 Tavily 网页兜底」 */
    emailProvider?: string;
    /** 0130：客户档案里的联系人姓名，待确认页据此判断信里点的名和收件箱对不对得上 */
    contactName?: string;
    review?: LeadEvidenceView;
    reviewSample?: boolean;
    unwritten?: boolean; mailStage?: string; progress: string; jobError?: string; writeRevision?: number; writeStartedAt?: string; updatedAt: string; foundAt?: string; mail: { to: string; emailContact?: EmailContactView; deliveryIssue?: string; deliveryRevision?: number; deletedAt?: string | null; degraded?: boolean; id: string; subject: string; text: string; signatureText?: string; signatureImageId?: string; recipientRisk?: string; status: string; error: string } | null;
    website?: string; buyerType?: string; report?: string;
  }[];
  units: { id: string; country: string; buyerType: string; status: string; boost: number; qualified: number; total: number; sent?: number; replied?: number; interested?: number }[];
  byBuyerType?: { buyerType: string; total: number; qualified: number; sent: number; replied: number; interested: number; replyRate: number | null }[];
  /** 按实际发出的第几个标题汇总（0112）。三个标题轮换用，这里才能看出哪个标题更容易被回。 */
  bySubjectVariant?: { variant: number; label: string; subject: string; sent: number; replied: number; interested: number; replyRate: number | null; lowSample: boolean }[];
  lessons?: { category: string; count: number; notes: string[] }[];
  rounds: { id: string; startedAt: string; leads: number; drafted: number; queued: number; credits: number; outcome: string; summary: string }[];
  pending: { id: string; to: string; subject: string; degraded: boolean; personalization: string }[];
  credits: { balance: number; roundsLeft: number; daysLeft: number | null; creditsToday: number; dailyCap: number; perLetter?: number };
  collectors?: { channels: { channel: string; runs: number; items: number; actualUsd: number; unknown: number }[]; totalUsd: number; runs: number; unknown: number };
  /** 城市清单：每个市场国这轮按哪份城市表翻（按产品生成 / 静态表兜底），以及还能翻几轮 */
  cities?: { country: string; iso: string; cities: string[]; planned: number; source: "generated" | "static"; rounds: number }[];
};


const TABS = ["线索", "待确认", "动态", "作战地图", "轮次", "积分"] as const;

function duration(ms: number) {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  if (h <= 0) return `${m} 分钟`;
  return `${h} 小时 ${m} 分钟`;
}

export default function CampaignDetail({
  id,
  status,
  onChanged,
  brands,
  onBack,
  side,
  onNew,
  recent,
}: {
  id: string;
  status: string;
  brands: { id: string; name: string }[];
  onChanged: () => void;
  /** 返回任务列表 */
  onBack?: () => void;
  /** “动态”页签里显示的实时事件 */
  side?: ReactNode;
  /** 任务结束后“用新市场再开一个” */
  onNew?: () => void;
  /** 右栏的“AI 动态”：最近几条事件 */
  recent?: ReactNode;
}) {
  const [boundBrand, setBoundBrand] = useState("");
  const [selectedBrand, setSelectedBrand] = useState("");
  const [openLead, setOpenLead] = useState<string | null>(null);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [topUp, setTopUp] = useState(200);
  const [detail, setDetail] = useState<Detail | null>(() => readCache<Detail>(`campaign:${id}`) ?? null);
  const [qualityAsk, setQualityAsk] = useState<{ emailId: string; prompt: QualityPrompt } | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number]>("线索");
  const [filter, setFilter] = useState("全部");
  const [msg, setMsg] = useState("");
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [budgetValue, setBudgetValue] = useState(200);
  const [pace, setPace] = useState("balanced");
  const [scoreThreshold, setScoreThreshold] = useState(70);
  // 城市清单编辑：iso → 一行一个城市的文本
  const [cityOpen, setCityOpen] = useState(false);
  const [cityEdit, setCityEdit] = useState<Record<string, string>>({});

  // 自动更新：记住已经见过的线索，新出现的做一次淡入高亮
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [syncedAt, setSyncedAt] = useState<number>(0);
  const loading = useRef(false);
  const formOpen = useRef(false);

  const load = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try {
      const r = await fetch(`/api/autopilot/campaigns/${id}`, { cache: "no-store" });
      if (!r.ok) return;
      const d = await r.json();
      setBoundBrand(d.campaign.companyId);
      const next: Detail | null = d.detail ?? null;
      if (next) {
        const ids = next.leads.map((l) => l.id);
        if (seen.current) {
          const added = ids.filter((x) => !seen.current!.has(x));
          if (added.length) {
            setFresh((p) => new Set([...p, ...added]));
            setTimeout(() => setFresh((p) => {
              const n = new Set(p);
              for (const x of added) n.delete(x);
              return n;
            }), 2800);
          }
        }
        seen.current = new Set(ids);
      }
      setDetail(next);
      if (next) writeCache(`campaign:${id}`, next);
      setSyncedAt(Date.now());
      // 设置弹窗开着时不覆盖用户正在改的数
      if (next?.settings && !formOpen.current) {
        setBudgetValue(next.settings.budgetValue || 200);
        setPace(next.settings.paceId || "balanced");
        setScoreThreshold(next.settings.scoreThreshold ?? 70);
      }
    } finally {
      loading.current = false;
    }
  }, [id]);

  useEffect(() => {
    seen.current = null;
    void load();
  }, [load]);

  // 任务运行中每 4 秒拉一次；标签页在后台时不拉，切回来马上拉一次
  const liveStatus = detail?.status || status;
  const running = liveStatus === "running";
  useEffect(() => {
    if (!running) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void load();
    };
    const timer = setInterval(tick, 4000);
    const onVis = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [running, load]);

  // 任务自己跑完、暂停时，通知外层刷新状态（按钮、列表跟着变）
  const lastStatus = useRef(liveStatus);
  useEffect(() => {
    if (lastStatus.current !== liveStatus) {
      lastStatus.current = liveStatus;
      onChanged();
    }
  }, [liveStatus, onChanged]);
  useEffect(() => { formOpen.current = budgetOpen || topUpOpen || cityOpen; }, [budgetOpen, topUpOpen, cityOpen]);

  /** 打开城市编辑：用当前实际在翻的那份城市表（没有计划就是静态表）打底 */
  function openCities() {
    const edit: Record<string, string> = {};
    for (const row of detail?.cities ?? []) edit[row.iso || row.country] = row.cities.join("\n");
    setCityEdit(edit);
    setCityOpen(true);
  }

  async function saveCities() {
    const cityPlan: Record<string, string[]> = {};
    for (const [iso, text] of Object.entries(cityEdit)) {
      const cities = text.split(/[\n,，;；]+/).map((s) => s.trim()).filter(Boolean);
      if (cities.length) cityPlan[iso] = cities;
    }
    setCityOpen(false);
    if (!Object.keys(cityPlan).length) { setMsg("城市不能全空，至少留一个"); return; }
    await act({ action: "adjust_budget", cityPlan });
  }

  async function act(body: Record<string, unknown>) {
    const r = await fetch(`/api/autopilot/campaigns/${id}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const d = await r.json().catch(() => ({}));
    setMsg(r.ok ? "已更新" : d.error || "操作失败");
    await load();
    onChanged();
  }

  const [rewriting, setRewriting] = useState<string | null>(null);
  const rewriteBusy = useRef(false);
  async function rewriteLead(lead: Detail["leads"][number]) {
    if (rewriteBusy.current || !lead.mail) return;
    rewriteBusy.current = true;
    setRewriting(lead.id);
    try {
      const r = await fetch(`/api/autopilot/campaigns/${id}/rewrite`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId: lead.id, emailId: lead.mail.id, revision: lead.writeRevision ?? 0 }),
      });
      const d = await r.json().catch(() => ({}));
      setMsg(d.message || d.error || "重写失败，请稍后再试");
      await load();
      onChanged();
    } catch {
      setMsg("连接中断，请刷新查看重写结果后再试");
    } finally {
      rewriteBusy.current = false;
      setRewriting(null);
    }
  }

  const [overriding, setOverriding] = useState(false);
  async function overrideLead(customerId: string) {
    setOverriding(true);
    const r = await fetch("/api/customers/override", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerId, qualified: true }),
    });
    const d = await r.json().catch(() => ({}));
    setOverriding(false);
    setMsg(r.ok ? d.message : d.error || "改判失败");
    await load();
    if (r.ok && d.emailId) { setOpenLead(null); setTab("待确认"); }
  }

  async function confirmDraft(emailId: string, overrideQuality = false) {
    const r = await fetch("/api/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "queue", id: emailId, confirm: true, localTime: true, overrideQuality }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 422 && d.needsConfirm) {
      setQualityAsk({ emailId, prompt: { error: d.error, score: d.score, issues: d.issues ?? [] } });
      return;
    }
    setMsg(r.ok ? "已确认，将按对方当地上午发送（周末也发）" : d.error || "确认失败");
    await load();
  }

  if (!detail) return <Card className="p-4 text-sm text-neutral-500">正在读取任务详情…</Card>;
  const s = detail.settings;
  const rawUnwritten = detail.stats.unwritten ?? { total: 0, no_email: 0, email_hold: 0, other_brand: 0, duplicate: 0, failed: 0, waiting: 0 };
  // 还会写的（排队、在补邮箱）和已结束不写的（查不到邮箱等）分开显示（0058）
  const unwritten = {
    ...rawUnwritten,
    finding_email: rawUnwritten.finding_email ?? 0,
    finding_person: rawUnwritten.finding_person ?? 0,
    email_hold: rawUnwritten.email_hold ?? 0,
    pending: rawUnwritten.pending ?? rawUnwritten.waiting,
    closed: rawUnwritten.closed ?? rawUnwritten.total - rawUnwritten.waiting,
  };
  // 排队等写的那几家要多少积分：预算剩下的不够写完时，按缺的封数提示追加
  const perLetter = detail.credits.perLetter ?? 10;
  const needTopUp = Math.max(0, unwritten.waiting - detail.credits.roundsLeft) * perLetter;
  const leads = detail.leads
    .filter((l) => matchesFilter(l, filter))
    .sort((a, b) => (b.foundAt || "").localeCompare(a.foundAt || ""));
  const needsBrand = !brands.some((brand) => brand.id === boundBrand);
  const stopped = liveStatus === "done" && detail.endCode === "stopped";
  // 「已完成」按结束原因细分：达标收工 / 预算用完 / 手动停止（文案口径见 lib/autopilot/end-copy.ts）
  const doneLabel = liveStatus === "done" ? doneChipLabel(detail.endCode) : null;
  const st = doneLabel ? { ...statusOf(CAMPAIGN_STATUS, liveStatus), label: doneLabel } : statusOf(CAMPAIGN_STATUS, liveStatus);
  const budgetCap = s.mode === "fixed" ? s.cap || s.budgetValue : 0;
  const used = detail.stats.creditsUsed;
  const tabCount: Partial<Record<(typeof TABS)[number], number>> = { 线索: detail.leads.length, 待确认: detail.pending.length };

  return (
    <div className="space-y-7">
      {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

      {/* 标题区：面包屑 + 简短标题 + 状态；客户类型和设置收进一行小字 */}
      <header className="flex flex-wrap items-end gap-4">
        <div className="min-w-0 flex-[1_1_420px]">
          <p className="text-[13px] text-neutral-500">
            {onBack ? <button type="button" onClick={onBack} className="hover:text-neutral-900">托管</button> : "托管"}
            <span className="mx-1.5" aria-hidden>›</span>
            {(detail.countries ?? []).join(" / ") || "任务详情"}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.02em] text-neutral-900">{shortTitle(detail)}</h1>
            <StatusPill status={liveStatus} label={st.label} />
          </div>
          <p className="mt-2 text-[13px] text-neutral-500">
            {[(detail.buyerTypes ?? []).join("、"), `品类 ${s.product?.trim() || ALL_PRODUCT_LINES}`, s.level, `合格线 ${s.scoreThreshold ?? 70}`, s.firstRoundMaps && "首轮固定跑地图", `已运行 ${duration(s.runtimeMs)}`].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {needsBrand && (liveStatus === "draft" || liveStatus === "paused" || stopped || detail.endCode === "budget") && (
            <Select aria-label="任务品牌" value={selectedBrand} onChange={(e) => setSelectedBrand(e.target.value)}>
              <option value="">请选择任务品牌</option>
              {brands.map((brand) => <option key={brand.id} value={brand.id}>{brand.name}</option>)}
            </Select>
          )}
          {liveStatus === "paused" || liveStatus === "draft" || stopped ? (
            // 手动停止的也能继续（0051）；预算用完的走“追加预算”
            <Button variant="primary" icon={<Play className="size-3.5" />} onClick={() => act({ action: liveStatus === "draft" ? "start" : "resume", ...(needsBrand && selectedBrand ? { companyId: selectedBrand } : {}) })}>{liveStatus === "draft" ? "启动" : "继续"}</Button>
          ) : liveStatus === "running" ? (
            <Button icon={<Pause className="size-3.5" />} onClick={() => act({ action: "pause" })}>暂停</Button>
          ) : null}
          {liveStatus !== "done" && <Button onClick={() => setBudgetOpen(true)}>设置</Button>}
          {s.mode === "fixed" && (liveStatus !== "done" || detail.endCode === "budget" || stopped) && (
            <Button icon={<Coins className="size-3.5" />} onClick={() => setTopUpOpen(true)}>追加预算</Button>
          )}
          {liveStatus !== "done" && <Button variant="ghost" className="text-red-600 hover:bg-red-50 hover:text-red-700" icon={<Square className="size-3.5" />} onClick={() => act({ action: "stop" })}>停止</Button>}
        </div>
      </header>

      {detail.pause && (
        <Notice tone="error">
          已暂停：{detail.pause.reason}
          {detail.pause.dailyCap > 0 ? `。今日积分 ${detail.pause.creditsToday}/${detail.pause.dailyCap}` : ""}
        </Notice>
      )}
      {/* 降级不是暂停：任务还在跑，只是补到的邮箱要人点一下确认 —— 不说清楚，用户只会看到“发了没动静” */}
      {detail.degrade && liveStatus !== "done" && (
        <Notice tone="warning">
          <span className="font-medium">已降级到网页兜底，产出需人工确认</span>
          <span className="mt-0.5 block text-[13px]">
            {detail.degrade.reason}。找客户、写信都照常进行；差异只在发信前要你到「待确认」核对一次邮箱。
            {detail.stats.draftsPending > 0 ? ` 现在有 ${detail.stats.draftsPending} 封等着你核对。` : ""}
          </span>
        </Notice>
      )}
      {liveStatus === "done" && detail.ended && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl bg-surface px-4 py-3 text-sm text-neutral-700 shadow-[0_0_0_1px_var(--border)]">
          {/* 结束原因由 detail.ended（endText）说清楚：达标 / 预算用完 / 手动停止，三种原因要做的事不同，
              这里不再加「已完成」这种一刀切的前缀，免得「达标收工」被读成「钱烧完了」 */}
          <span className="min-w-0 flex-1">{detail.ended}。找到的客户和写好的信都还在，可以继续确认和查看。</span>
          {detail.endCode === "goal" && unwritten.pending > 0 && <Button size="sm" onClick={() => act({ action: "finish_pending" })}>处理剩余合格客户</Button>}
          {/* 达标收尾时「查不到邮箱」的算 closed，上面那个按钮不会出现 —— 给一个明确的重开入口，
              否则这批客户永远没有第二次补邮箱的机会（2026-11-27 慢食碗任务留了 9 家） */}
          {unwritten.pending === 0 && (unwritten.no_email + (unwritten.email_hold ?? 0)) > 0 && (
            <Button size="sm" variant="ghost" onClick={() => act({ action: "retry_email" })}>
              继续补这 {unwritten.no_email + (unwritten.email_hold ?? 0)} 家
            </Button>
          )}
          {onNew && <Button size="sm" onClick={onNew}>用新市场再开一个</Button>}
          <a href="/dashboard" className="text-[13px] font-medium text-teal-700 hover:underline">去客户看板跟进 →</a>
        </div>
      )}

      {/* 漏斗：找到 → 背调 → 合格 → 写信 → 发送 → 回复，下面一行是预算 */}
      <section aria-label="任务进度" className="overflow-hidden rounded-2xl bg-surface shadow-[0_0_0_1px_var(--border),0_1px_3px_rgba(10,15,28,0.04)]">
        <div className="grid grid-cols-3 gap-px bg-neutral-100 lg:grid-cols-6">
          <Funnel label="找到" value={detail.stats.newLeads} hint={detail.stats.newToday ? `+${detail.stats.newToday} 今天` : "今天 0"} hintTone={detail.stats.newToday ? "green" : undefined} title="这个任务名下的线索数，和任务列表、线索页是同一个数" />
          <Funnel label="已背调" value={detail.stats.researched} hint={pct(detail.stats.researched, detail.stats.newLeads)} title="已经打完分的线索；比“找到”少的部分还在背调" />
          <Funnel label="合格" value={detail.stats.qualified} hint={unwritten.pending ? `${unwritten.pending} 家待写信` : unwritten.failed ? `${unwritten.failed} 家生成失败` : unwritten.closed ? `${unwritten.closed} 家查不到邮箱等，未写信` : pct(detail.stats.qualified, detail.stats.researched)} hintTone={unwritten.pending ? "accent" : undefined} />
          <Funnel label="已写信" value={detail.stats.draftsPending + detail.stats.draftsConfirmed + detail.stats.draftsSent} hint={detail.stats.draftsPending ? `${detail.stats.draftsPending} 封待确认` : "—"} hintTone={detail.stats.draftsPending ? "accent" : undefined} />
          <Funnel label="已发送" value={detail.stats.draftsSent} hint={detail.stats.draftsConfirmed ? `${detail.stats.draftsConfirmed} 封排队中` : "—"} />
          <Funnel label="已归属真人回复" value={detail.outcome?.human ?? 0} hint={detail.outcome?.accepted ? pct(detail.outcome.human, detail.outcome.accepted) : "—"} title="仅统计与该任务首封邮件确切关联并已处理的真人回复" />
        </div>
        {detail.outcome && (
          <div className="flex flex-wrap gap-x-5 gap-y-1 border-t border-neutral-100 px-5 py-3 text-xs text-neutral-600">
            <span>首封服务器已接收 <b>{detail.outcome.accepted}</b> 人</span>
            <span>正向回复 <b>{detail.outcome.positive}</b>{detail.outcome.accepted ? " · " + pct(detail.outcome.positive, detail.outcome.accepted) : ""}</span>
            <span>有退信标记 <b>{detail.outcome.bounceMarked}</b> 人</span>
            <span>首封结果未明 <b>{detail.outcome.unknown}</b> 人</span>
            <p className="w-full text-neutral-500">按不同收件地址去重；不把服务器接收算进收件箱到达，不计未归属回复和自动回复。</p>
          </div>
        )}
        {detail.reviewFunnel && (
          <div aria-label="客户证据漏斗" className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-neutral-100 px-5 py-3 text-xs text-neutral-700">
            <span>已有姓名 <b>{detail.reviewFunnel.named}</b></span>
            <span>负责人及邮箱已核验 <b>{detail.reviewFunnel.contactReady}</b></span>
            <span>有写信依据 <b>{detail.reviewFunnel.buyerEvidence}</b></span>
            <span>DEMOFEED 单品及草稿已核对 <b>{detail.reviewFunnel.verifiedProduct}</b></span>
            <Button size="sm" variant="ghost" onClick={() => { setTab("线索"); setFilter("证据齐全"); }}>证据齐全 {detail.reviewFunnel.reviewReady}</Button>
            <Button size="sm" variant="ghost" onClick={() => { setTab("线索"); setFilter("抽检样本"); }}>抽检首批 {detail.sampleCount ?? 0} 家</Button>
          </div>
        )}

        {unwritten.pending > 0 && (
          // 还会写的：说清楚在等什么，预算不够时给出一键补法（0050）
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-neutral-100 bg-teal-50/60 px-5 py-3 text-[13px] text-neutral-700">
            <span className="font-medium text-neutral-900">还有 {unwritten.pending} 家合格客户待写信：</span>
            <span className="flex flex-wrap gap-x-3 gap-y-1">
              {PENDING_ORDER.filter((k) => unwritten[k] > 0).map((k) => (
                <span key={k}>{UNWRITTEN_TEXT[k](stopped ? "stopped" : liveStatus)} <b className="font-medium text-neutral-900 tabular-nums">{unwritten[k]}</b> 家</span>
              ))}
            </span>
            <span className="ml-auto flex flex-wrap items-center gap-2">
              {needTopUp > 0 && s.mode === "fixed" && (
                <Button size="sm" variant="primary" onClick={() => { setTopUp(needTopUp); setTopUpOpen(true); }}>追加 {needTopUp} 积分写完</Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => { setTab("线索"); setFilter("未写信"); }}>看是哪几家</Button>
            </span>
          </div>
        )}
        {unwritten.closed > 0 && (
          // 已结束、不会再写的：不算“没写完”，追加预算也不会写，不扣积分（0058）
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-neutral-100 px-5 py-3 text-[13px] text-neutral-500">
            <span>另有 {unwritten.closed} 家合格客户尚无可用开发信：</span>
            <span className="flex flex-wrap gap-x-3 gap-y-1">
              {CLOSED_ORDER.filter((k) => unwritten[k] > 0).map((k) => (
                <span key={k}>{CLOSED_TEXT[k]} <b className="font-medium text-neutral-700 tabular-nums">{unwritten[k]}</b> 家</span>
              ))}
            </span>
            <span className="text-xs">生成失败的可打开客户详情单独重写；查不到邮箱的可在客户看板用电话或 WhatsApp 跟进。</span>
            {unwritten.pending === 0 && (
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => { setTab("线索"); setFilter("未写信"); }}>看是哪几家</Button>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-neutral-100 px-5 py-3 text-xs text-neutral-500">
          {budgetCap > 0 ? (
            <>
              <span title="预算只管写信（每封 10 积分）；找客户、补邮箱、找负责人的采集费按实际花费另扣，见“积分”页和个人中心积分明细">
                写信预算 <b className="font-medium text-neutral-900">{used} / {budgetCap}</b> 积分 <span className="text-neutral-400">· 采集费另计</span>
              </span>
              <span className="h-1 min-w-24 flex-[1_1_160px] rounded-full bg-neutral-100" aria-hidden>
                <span className="block h-1 rounded-full bg-neutral-900 transition-[width] duration-700" style={{ width: `${Math.max(3, Math.min(100, Math.round((used / budgetCap) * 100)))}%` }} />
              </span>
            </>
          ) : s.mode === "goal" && s.goal > 0 ? (
            // 合格线索目标：进度看「合格条数」，数字直接用漏斗里那个 qualified，不另算一遍
            <>
              <span title="达到合格目标后停止找新客户，继续处理已有合格客户；仍受余额和每日积分上限限制">
                合格 <b className="font-medium text-neutral-900">{detail.stats.qualified} / {s.goal}</b> 条 <span className="text-neutral-400">· 达标后处理剩余合格客户</span>
              </span>
              <span className="h-1 min-w-24 flex-[1_1_160px] rounded-full bg-neutral-100" aria-hidden>
                <span className="block h-1 rounded-full bg-neutral-900 transition-[width] duration-700" style={{ width: `${Math.max(3, Math.min(100, Math.round((detail.stats.qualified / s.goal) * 100)))}%` }} />
              </span>
            </>
          ) : s.mode === "reserve" && s.reserve > 0 ? (
            // 保留余额运行：这个数字是「留多少不动」，不是预算上限，所以不给进度条
            <span title="账上留这么多积分不动，其余用于本任务；余额不足时会自动暂停">
              保留 <b className="font-medium text-neutral-900">{s.reserve}</b> 积分 <span className="text-neutral-400">· 已用 {used} 积分</span>
            </span>
          ) : (
            <span>已用 <b className="font-medium text-neutral-900">{used}</b> 积分</span>
          )}
          <span>约还能写 <b className="font-medium text-neutral-900">{detail.credits.roundsLeft}</b> 封</span>
          <span>今日 <b className="font-medium text-neutral-900">{detail.credits.creditsToday}</b> 积分{detail.credits.dailyCap > 0 ? ` / 上限 ${detail.credits.dailyCap}` : ""}</span>
          {detail.stats.costPerQualified != null && <span>每个合格客户 <b className="font-medium text-neutral-900">{detail.stats.costPerQualified}</b> 积分</span>}
          <span>余额 <b className="font-medium text-neutral-900">{detail.credits.balance}</b> · <a href="/profile" className="text-teal-700 hover:underline">充值</a></span>
        </div>
      </section>

      {/* 待确认页签需要整行宽度（清单 + 信 + 依据三栏），右栏先收起 */}
      <div className={`grid items-start gap-6 ${tab === "待确认" ? "" : "lg:grid-cols-[minmax(0,1fr)_300px]"}`}>
        <div className="min-w-0 space-y-4">
          {/* 页签：下划线样式，待确认用强调色数字 */}
          <div role="tablist" aria-label="任务内容" className="flex flex-wrap items-center gap-x-6 border-b border-[var(--border)] text-sm">
            {TABS.map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                data-tab={name}
                aria-selected={tab === name}
                onClick={() => setTab(name)}
                className={`-mb-px flex h-10 items-center gap-1.5 border-b-2 ${tab === name ? "border-neutral-900 font-medium text-neutral-900" : "border-transparent text-neutral-500 hover:text-neutral-800"}`}
              >
                {name}
                {name === "待确认" && tabCount[name] ? (
                  <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-teal-600 px-1.5 text-[11px] font-semibold text-on-brand tabular-nums">{tabCount[name]}</span>
                ) : tabCount[name] ? (
                  <span className="text-neutral-500 tabular-nums">{tabCount[name]}</span>
                ) : null}
              </button>
            ))}
            {running && <LivePill syncedAt={syncedAt} />}
          </div>

          {tab === "线索" && (
            <section aria-label="线索">
              <div className="flex flex-wrap items-center gap-1 pb-1">
                {LEAD_FILTERS.filter((name) => name !== "未写信" || unwritten.total > 0).map((name) => (
                  <button key={name} type="button" onClick={() => setFilter(name)} className={`h-7 rounded-md px-2.5 text-xs ${filter === name ? "bg-neutral-900 text-background" : "text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900"}`}>
                    {name}
                    <span className="ml-1 tabular-nums opacity-70">{detail.filterCounts?.[name] ?? detail.leads.filter((l) => matchesFilter(l, name)).length}</span>
                  </button>
                ))}
              </div>
              {filter === "抽检样本" && <p className="px-2 py-1 text-xs text-neutral-600">按发现时间取最早的最多 30 家，优先按官网域名去重，包含未通过的客户。本筛选不触发查询或发信。</p>}
              <ul>
                {leads.length === 0 && (
                  <li className="py-6 text-sm text-neutral-500">
                    {running && filter === "全部" ? <Searching /> : running ? "这个筛选下暂时还没有，找到后会自动出现" : "这个筛选下还没有客户"}
                  </li>
                )}
                {leads.map((l) => {
                  const isNew = fresh.has(l.id);
                  const why = l.state === "不合格" ? cleanReason(l.reason) : "";
                  return (
                    <li key={l.id} className={isNew ? "animate-lead-in rounded-xl" : ""}>
                      <button
                        type="button"
                        onClick={() => setOpenLead(l.id)}
                        className={`flex w-full items-center gap-3.5 rounded-xl px-3 py-3 text-left transition-colors hover:bg-surface hover:shadow-[0_0_0_1px_var(--border)] ${isNew ? "bg-surface shadow-[0_0_0_1px_var(--color-teal-200),0_6px_20px_-8px_rgb(47_79_216/0.25)]" : ""}`}
                      >
                        <Monogram name={l.companyName || l.email} muted={l.state === "不合格"} />
                        <div className="min-w-0 flex-1">
                          <p className={`flex items-center gap-1.5 truncate text-sm font-medium ${l.state === "不合格" ? "text-neutral-500" : "text-neutral-900"}`}>
                            <span className="truncate">{l.companyName || l.email}</span>
                            {isNew && <span className="shrink-0 text-[11px] font-medium text-teal-700">新</span>}
                          </p>
                          <p className="truncate text-xs text-neutral-500">{why ? `排除：${why}` : [l.country, l.buyerType].filter(Boolean).join(" · ") || l.email}</p>
                        </div>
                        <span className="hidden w-32 shrink-0 items-center gap-1.5 text-xs text-neutral-700 sm:flex"><ProgressDot progress={l.progress} />{l.progress}</span>
                        <Score value={l.score} />
                        <span className="hidden w-16 shrink-0 text-right text-xs text-neutral-500 md:inline">{ago(l.updatedAt)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {tab === "动态" && (side ?? <p className="text-xs text-neutral-500">暂无动态</p>)}

      {tab === "作战地图" && (
        <div className="space-y-4">
          {detail.byBuyerType && detail.byBuyerType.length > 0 && (
            <Card>
              <CardHeader icon={<Map />} title="按客户类型对比" description="跨所有国家汇总。每类发满约 100 封后，回复率才有比较意义。" />
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-sm">
                  <thead className="text-left text-xs text-neutral-500">
                    <tr className="border-b border-neutral-100">
                      <th className="px-4 py-2 font-medium">客户类型</th>
                      <th className="px-3 py-2 text-right font-medium">找到</th>
                      <th className="px-3 py-2 text-right font-medium">合格</th>
                      <th className="px-3 py-2 text-right font-medium">已发</th>
                      <th className="px-3 py-2 text-right font-medium">回复</th>
                      <th className="px-3 py-2 text-right font-medium">有意向</th>
                      <th className="px-4 py-2 text-right font-medium">回复率</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 tabular-nums">
                    {detail.byBuyerType.map((b) => (
                      <tr key={b.buyerType}>
                        <td className="px-4 py-2 font-medium text-neutral-900">{b.buyerType}</td>
                        <td className="px-3 py-2 text-right">{b.total}</td>
                        <td className="px-3 py-2 text-right">{b.qualified}</td>
                        <td className="px-3 py-2 text-right">{b.sent}</td>
                        <td className="px-3 py-2 text-right">{b.replied}</td>
                        <td className="px-3 py-2 text-right">{b.interested}</td>
                        <td className="px-4 py-2 text-right">{b.replyRate == null ? "—" : `${b.replyRate}%`}{b.sent > 0 && b.sent < 100 ? <span className="ml-1 text-xs text-neutral-400">样本少</span> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
          {detail.bySubjectVariant && detail.bySubjectVariant.length > 0 && (
            <Card>
              <CardHeader icon={<Mail />} title="按标题对比" description="三个标题按客户轮流使用。发满约 100 封后差异才有比较意义，样本不足时只作参考。" />
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-sm">
                  <thead className="text-left text-xs text-neutral-500">
                    <tr className="border-b border-neutral-100">
                      <th className="px-4 py-2 font-medium">实际发出的标题</th>
                      <th className="px-3 py-2 text-right font-medium">已发</th>
                      <th className="px-3 py-2 text-right font-medium">回复</th>
                      <th className="px-3 py-2 text-right font-medium">有意向</th>
                      <th className="px-4 py-2 text-right font-medium">回复率</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 tabular-nums">
                    {detail.bySubjectVariant.map((row) => (
                      <tr key={row.variant}>
                        <td className="px-4 py-2">
                          <span className="text-xs text-neutral-400">{row.label}</span>
                          <p className="font-medium text-neutral-900">{row.subject || "（没有记录标题）"}</p>
                        </td>
                        <td className="px-3 py-2 text-right">{row.sent}</td>
                        <td className="px-3 py-2 text-right">{row.replied}</td>
                        <td className="px-3 py-2 text-right">{row.interested}</td>
                        <td className="px-4 py-2 text-right">{row.replyRate == null ? "—" : `${row.replyRate}%`}{row.lowSample && row.sent > 0 ? <span className="ml-1 text-xs text-neutral-400">样本少</span> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
          <Card>
            <CardHeader
              icon={<Map />}
              title="城市清单"
              description="按你的产品列出来的城市，不设上限。改完立刻按新城市数往下翻，已经翻过的轮次不会倒退。"
              actions={<Button size="xs" onClick={openCities}>编辑城市</Button>}
            />
            <ul className="divide-y divide-neutral-100 text-sm">
              {(detail.cities ?? []).length === 0 && <li className="px-4 py-6 text-neutral-400">这个任务还没有选国家</li>}
              {(detail.cities ?? []).map((row) => (
                <li key={row.iso || row.country} className="px-4 py-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-medium text-neutral-900">{row.country}</span>
                    <span className="text-xs text-neutral-500 tabular-nums">
                      {row.cities.length} 个城市 · 共 {row.rounds} 轮 · {row.source === "generated" ? `按产品生成${row.planned ? `（${row.planned} 个）` : ""}` : "静态表兜底"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-neutral-500">
                    {row.cities.slice(0, 12).join("、")}{row.cities.length > 12 ? ` 等 ${row.cities.length} 个` : ""}
                    {row.cities.length === 0 ? "这个国家还没有城市，发现会很快翻完 —— 点「编辑城市」补几个" : ""}
                  </p>
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <CardHeader icon={<Map />} title="国家 × 客户类型" description="每格：找到 → 合格 → 已发 → 回复 / 有意向。点加量为下一轮多处理一条。" />
            <div className="grid gap-2 p-4 sm:grid-cols-2 lg:grid-cols-3">
              {detail.units.map((u) => (
                <div key={u.id} className="rounded-lg border border-neutral-200 p-3 text-sm">
                  <p className="font-medium">{u.country} · {u.buyerType}</p>
                  <p className="mt-1 text-xs text-neutral-500 tabular-nums">
                    {u.status === "skipped" ? "已跳过" : "进行中"} · 找到 {u.total} → 合格 {u.qualified} → 已发 {u.sent ?? 0} → 回复 {u.replied ?? 0} / 有意向 {u.interested ?? 0}
                    {u.boost ? ` · 加量 ${u.boost}` : ""}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <Button size="xs" onClick={() => act({ action: "boost", unitId: u.id })}>加量</Button>
                    {u.status !== "skipped" && <Button size="xs" variant="ghost" onClick={() => act({ action: "skip", unitId: u.id })}>跳过</Button>}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

          {tab === "轮次" && (
        <Card>
          <ul className="divide-y divide-neutral-100 text-sm">
            {detail.rounds.length === 0 && <li className="px-4 py-6 text-neutral-400">还没有完成的轮次</li>}
            {detail.rounds.map((r) => (
              <li key={r.id} className="px-4 py-2.5">
                <p>{r.summary || `${r.leads} 条线索`}</p>
                <p className="text-xs text-neutral-400">{new Date(r.startedAt).toLocaleString("zh-CN")} · 积分 {r.credits}</p>
              </li>
            ))}
          </ul>
        </Card>
      )}

          {tab === "待确认" && (
            <Approvals
              items={detail.leads.filter((l) => l.mail && isPendingApproval(l.mail)).map((l) => ({
                leadId: l.id, company: l.companyName || l.email, country: l.country, buyerType: l.buyerType || "", email: l.mail!.to, score: l.score, reason: l.reason, contactName: l.contactName || "", mail: { ...l.mail!, ...(l.mail!.to.toLowerCase() === l.email.toLowerCase() ? { emailConfidence: l.emailConfidence, emailProvider: l.emailProvider, emailConfirmedAt: l.emailConfirmedAt } : {}) },
              }))}
              threshold={s.scoreThreshold}
              onChanged={() => { void load(); onChanged(); }}
              onOpenLead={(leadId) => setOpenLead(leadId)}
            />
          )}

          {tab === "积分" && (
        <Card>
          <CardHeader icon={<Coins />} title="积分" />
          <dl className="grid grid-cols-3 gap-3 p-4 text-center text-sm">
            <div><dt className="text-xs text-neutral-500">余额</dt><dd className="text-lg font-semibold tabular-nums">{detail.credits.balance}</dd></div>
            <div><dt className="text-xs text-neutral-500">预计还可跑</dt><dd className="text-lg font-semibold tabular-nums">{detail.credits.roundsLeft} 轮</dd></div>
            <div><dt className="text-xs text-neutral-500">大约还能</dt><dd className="text-lg font-semibold tabular-nums">{detail.credits.daysLeft ?? "—"} 天</dd></div>
          </dl>
          <p className="px-4 pb-4 text-xs text-neutral-500">今日已用 {detail.credits.creditsToday}{detail.credits.dailyCap > 0 ? ` / 上限 ${detail.credits.dailyCap}` : ""}</p>
        </Card>
      )}

          {tab === "积分" && detail.collectors && (
        <Card>
          <CardHeader title="采集器对账" description={`本任务明确归属 ${detail.collectors.runs} 次运行，平台回报实际花费 $${detail.collectors.totalUsd.toFixed(3)}${detail.collectors.unknown ? `，另有 ${detail.collectors.unknown} 次花费未回报` : ""}`} />
          <ul className="divide-y divide-neutral-100 text-sm">
            {detail.collectors.channels.length === 0 && <li className="px-4 py-6 text-neutral-400">暂无明确归属本任务的采集运行；历史无归属数据不推算。</li>}
            {detail.collectors.channels.map((c) => (
              <li key={c.channel} className="flex justify-between px-4 py-2 tabular-nums">
                <span>{c.channel}</span>
                <span className="text-neutral-500">{c.runs} 次 · {c.items} 条 · ${c.actualUsd.toFixed(3)}{c.unknown ? ` · ${c.unknown} 次未回报` : ""}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

        </div>

        <aside className={`space-y-6 lg:sticky lg:top-6 ${tab === "待确认" ? "hidden" : ""}`}>
          {/* 唯一的深色块：有信要确认时视线先落在这里 */}
          {detail.pending.length ? (
            <div className="space-y-3.5 rounded-2xl bg-neutral-900 p-5 text-background">
              <p className="text-xs opacity-60">需要你处理</p>
              <p className="text-[17px] leading-snug font-medium tracking-[-0.01em]">{detail.pending.length} 封开发信写好了，确认后按对方当地上午发出（周末也发）。</p>
              <button type="button" onClick={() => setTab("待确认")} className="inline-flex h-9 items-center rounded-lg bg-background px-3.5 text-[13px] font-semibold text-neutral-900 hover:opacity-90">去确认 →</button>
            </div>
          ) : (
            <div className="rounded-2xl p-5 text-sm text-neutral-500 shadow-[0_0_0_1px_var(--border)]">
              {liveStatus === "running" ? "暂时不用你处理，系统在找客户和写信。" : "没有待确认的信。"}
            </div>
          )}

          {recent}

          {(detail.lessons?.length ?? 0) > 0 && (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-neutral-900">AI 已记住的偏好</p>
              <p className="text-xs text-neutral-500">来自你退回的信，这个品牌之后写信都会照着改。</p>
              <ul className="space-y-1.5 text-[13px]">
                {detail.lessons!.map((x) => (
                  <li key={x.category}>
                    <span className="font-medium text-neutral-800">{x.category}</span>
                    <span className="ml-1 text-xs text-neutral-500">×{x.count}</span>
                    {x.notes.map((n) => <p key={n} className="text-xs text-neutral-600">“{n}”</p>)}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <details className="group text-xs text-neutral-500">
            <summary className="cursor-pointer list-none hover:text-neutral-800">关掉页面后会怎样？</summary>
            <p className="mt-2 leading-relaxed">
              托管在服务器上继续运行。找到的客户会同步进「客户看板」，背调报告写在客户备注里。写好的信在“{s.level}”模式下{s.autonomy === "send" ? "达到质量线会自动排队发送" : "先放在“待确认”，你确认后才发"}。积分不够、每日额度用完或连续失败时会自动暂停，并在这里写明原因；预算用完会显示“已完成”，可以追加预算接着跑。
            </p>
          </details>
        </aside>
      </div>

      {(() => {
        const l = detail.leads.find((x) => x.id === openLead);
        if (!l) return null;
        return (
          <Drawer open onClose={() => setOpenLead(null)} label="客户详情" width="max-w-2xl" title={<span className="flex items-center gap-2"><span className="tabular-nums text-teal-700">{l.score ?? "—"}</span>{l.companyName || l.email}</span>} meta={[l.country, l.buyerType, l.website?.replace(/^https?:\/\//, "")].filter(Boolean).join(" · ")}>
            <div className="space-y-4 px-5 py-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                {l.progress !== l.state && <Badge tone={PROGRESS_TONE(l.progress)}>{l.progress}</Badge>}
                <Badge tone={l.state === "合格" ? "green" : l.state === "不合格" ? "red" : "neutral"}>{l.state}{l.score != null ? ` · 匹配分 ${l.score}` : ""}</Badge>
                {l.email && <span className="text-xs text-neutral-500">{l.email}</span>}
              </div>
              {l.review && <LeadEvidence view={l.review} name={l.contactName} hasDraft={!!l.mail} />}
              {l.reason && <p className="rounded-lg bg-neutral-50 p-3 text-xs text-neutral-700"><b>评估：</b>{l.reason}</p>}
              {l.state === "不合格" && !l.mail && (
                // 0064：AI 可能判错，给用户改判的权力
                <div className="flex flex-wrap items-center gap-3 rounded-lg border border-neutral-200 p-3 text-xs text-neutral-600">
                  <span className="flex-1">觉得 AI 判错了？改判合格后按同样的标准写一封信，留在“待确认”由你决定发不发。写成扣 {detail.credits.perLetter ?? 10} 积分。</span>
                  <Button size="sm" loading={overriding} onClick={() => void overrideLead(l.id)}>我觉得合格，写信</Button>
                </div>
              )}
              {l.mail?.degraded && !l.mail.deletedAt && (
                <div className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-neutral-700">
                  <span className="flex-1">生成失败，未计入已写信。重写后仍需确认；系统失败重试不重复扣写信积分。</span>
                  <Button size="sm" loading={rewriting === l.id} disabled={rewriting !== null || (l.status === "rewriting" && writeLeaseActive(l.writeStartedAt))} onClick={() => void rewriteLead(l)}>重写开发信</Button>
                </div>
              )}
              {l.mail && (
                <div className="rounded-lg border border-neutral-200 p-3">
                  <p className="text-xs text-neutral-500">{l.mailStage === "problem" ? l.progress : l.mail.degraded ? "生成失败" : l.mail.status === "draft" ? "✍️ 开发信已写好 · 待确认" : l.progress}</p>
                  <p className="mt-1 font-medium text-neutral-900">{l.mail.subject}</p>
                  {l.mail.error && <p className="mt-1 text-xs text-amber-700">{l.mail.error}</p>}
                  <div className="mt-2 flex flex-wrap gap-2"><ProblemMailActions mail={l.mail} onChanged={()=>{setOpenLead(null);void load();onChanged();}} /></div>
                  <div className="mt-2 max-h-80 overflow-auto text-neutral-800"><LetterBody text={l.mail.text} signatureImageId={l.mail.signatureImageId} /></div>
                  {isPendingApproval(l.mail) && (
                    <div className="mt-3 flex gap-2">
                      <Button size="sm" variant="primary" onClick={() => { setOpenLead(null); setTab("待确认"); }}>去确认</Button>
                    </div>
                  )}
                </div>
              )}
              <div>
                <p className="mb-1 text-xs font-semibold text-neutral-700">背调报告</p>
                {l.report ? (
                  <pre className="max-h-[480px] overflow-auto whitespace-pre-wrap rounded-lg border border-neutral-200 p-3 font-sans text-xs leading-relaxed text-neutral-800">{l.report}</pre>
                ) : (
                  <p className="text-xs text-neutral-500">{l.state === "背调中" ? "还在背调" : "这家没有生成完整报告"}</p>
                )}
              </div>
              <a href="/dashboard" className="inline-block text-xs text-teal-700 hover:underline">去客户看板跟进 →</a>
            </div>
          </Drawer>
        );
      })()}
      <QualityConfirm
        prompt={qualityAsk?.prompt ?? null}
        onCancel={() => setQualityAsk(null)}
        onConfirm={async () => {
          const ask = qualityAsk;
          setQualityAsk(null);
          if (ask) await confirmDraft(ask.emailId, true);
        }}
      />
      <Modal open={topUpOpen} onClose={() => setTopUpOpen(false)} title="追加预算" description="线索和进度都保留，追加后任务接着跑" footer={
        <>
          <Button onClick={() => setTopUpOpen(false)}>取消</Button>
          <Button variant="primary" onClick={() => { setTopUpOpen(false); void act({ action: "top_up", budgetValue: topUp, ...(needsBrand && selectedBrand ? { companyId: selectedBrand } : {}) }); }}>追加 {topUp} 积分</Button>
        </>
      }>
        <Field label="追加多少积分" hint="每封开发信约 10 积分">
          <Input type="number" min={1} value={topUp} onChange={(e) => setTopUp(Math.max(1, Math.floor(Number(e.target.value) || 0)))} />
        </Field>
      </Modal>
      <Modal open={cityOpen} onClose={() => setCityOpen(false)} title="编辑城市" description="一行一个城市（也可以逗号分隔）。空着的国家继续用原来的表。" footer={
        <>
          <Button onClick={() => setCityOpen(false)}>取消</Button>
          <Button variant="primary" onClick={() => void saveCities()}>保存</Button>
        </>
      }>
        <div className="space-y-3">
          {(detail?.cities ?? []).map((row) => (
            <Field key={row.iso || row.country} label={`${row.country} · 现在能翻 ${row.rounds} 轮`} hint={row.source === "generated" ? "按你的产品生成，可以改" : "还在用系统静态表，可以换成你自己的"}>
              <Textarea
                rows={6}
                value={cityEdit[row.iso || row.country] ?? ""}
                onChange={(e) => setCityEdit((prev) => ({ ...prev, [row.iso || row.country]: e.target.value }))}
              />
            </Field>
          ))}
          <p className="text-xs text-neutral-500">轮次 = 1 + ⌈关键词对数⌉ × 城市数。城市越多，这个国家能翻的轮次越多。</p>
        </div>
      </Modal>
      <Modal open={budgetOpen} onClose={() => setBudgetOpen(false)} title="调整预算" footer={
        <>
          <Button onClick={() => setBudgetOpen(false)}>取消</Button>
          <Button variant="primary" onClick={() => { setBudgetOpen(false); void act({ action: "adjust_budget", budgetValue, pace, scoreThreshold }); }}>保存</Button>
        </>
      }>
        <div className="space-y-3">
          <Field
            label={s.mode === "goal" ? "目标合格线索（条）" : s.mode === "reserve" ? "账户保留积分" : "任务预算（积分）"}
            hint={s.mode === "goal" ? "攒够这么多条合格线索就停；这个模式不设积分上限" : s.mode === "reserve" ? "账上留这么多积分不动，其余用于本任务" : "只管写信（每封 10 积分），采集费按实际花费另扣"}
          >
            <Input type="number" min={1} value={budgetValue} onChange={(e) => setBudgetValue(Number(e.target.value))} />
          </Field>
          <Field label="节奏">
            <Select value={pace} onChange={(e) => setPace(e.target.value)}>
              <option value="balanced">均衡</option>
              <option value="sprint">冲刺</option>
            </Select>
          </Field>
          <Field label="合格线" hint="70 = 写 A+B 档；85 = 只写 A 档">
            <Input type="number" min={0} max={100} value={scoreThreshold} onChange={(e) => setScoreThreshold(Number(e.target.value))} />
          </Field>
        </div>
      </Modal>
    </div>
  );
}

/** 漏斗里的一格：小标签 + 大数字 + 一行说明 */
function Funnel({ label, value, hint, hintTone, title }: { label: string; value: number; hint?: string; hintTone?: "green" | "accent"; title?: string }) {
  return (
    <div className="bg-surface px-5 py-5" title={title}>
      <p className="text-xs text-neutral-500">{label}</p>
      <p className={`mt-2.5 text-[34px] leading-none font-medium tracking-[-0.03em] tabular-nums ${value ? "text-neutral-900" : "text-neutral-400"}`}>
        {/* key 跟着数字变：数字一变就重新播放一次 */}
        <span key={value} className="inline-block animate-tick">{value}</span>
      </p>
      <p className={`mt-2.5 text-xs ${hintTone === "green" ? "text-green-700" : hintTone === "accent" ? "text-teal-700" : "text-neutral-500"}`}>{hint || "—"}</p>
    </div>
  );
}

const LEAD_FILTERS = ["全部", "背调中", "合格", "证据齐全", "抽检样本", "未写信", "问题邮件", "已发送", "已排队", "不合格"] as const;

/** 线索筛选：“未写信” = 合格但还没有信（和漏斗下面那行“还有 N 家没写信”同一口径） */
function matchesFilter(l: { state: string; unwritten?: boolean; mailStage?: string; mail: { degraded?: boolean } | null; review?: LeadEvidenceView; reviewSample?: boolean }, filter: string) {
  if (filter === "问题邮件") return l.mailStage === "problem";
  if (filter === "已发送") return l.mailStage === "sent";
  if (filter === "已排队") return l.mailStage === "queued";
  if (filter === "全部") return true;
  if (filter === "证据齐全") return l.review?.evidenceReady === true;
  if (filter === "抽检样本") return l.reviewSample === true;
  if (filter === "未写信") return l.unwritten === true;
  return l.state === filter;
}

type PendingKey = "waiting" | "finding_email" | "finding_person";
type ClosedKey = "no_email" | "email_hold" | "other_brand" | "duplicate" | "failed";
const PENDING_ORDER: PendingKey[] = ["waiting", "finding_person", "finding_email"];
const CLOSED_ORDER: ClosedKey[] = ["no_email", "email_hold", "other_brand", "duplicate", "failed"];
const UNWRITTEN_TEXT: Record<PendingKey, (status: string) => string> = {
  waiting: (st) => (st === "running" ? "排队等写信" : st === "stopped" ? "停止前没轮到，继续后会写" : st === "paused" ? "暂停中，继续后会写" : "预算用完没轮到"),
  finding_email: (st) => (st === "running" ? "正在补邮箱，补到就写" : st === "done" ? "任务已结束，补邮箱尚未完成" : "补邮箱已暂停，继续后接着补"),
  finding_person: (st) => (st === "running" ? "全自动发信的任务先找负责人再写（每步最多等 6 分钟）" : "找负责人没做完，继续后接着写"),
};
const CLOSED_TEXT: Record<ClosedKey, string> = {
  no_email: "各渠道都查不到邮箱",
  email_hold: "邮箱查询反复服务故障，已挂起待核查",
  other_brand: "归其他品牌跟进",
  duplicate: "这个邮箱同品牌写过",
  failed: "生成失败，可单独重写",
};

function pct(n: number, of: number) {
  return of > 0 ? `${Math.round((n / of) * 100)}%` : "—";
}

/** 标题：国家 · 第一个客户类型（多个时写“等 N 类”）；完整列表在下面一行小字里 */
function shortTitle(d: { title?: string; countries?: string[]; buyerTypes?: string[] }) {
  const c = (d.countries ?? []).join(" / ");
  const b = d.buyerTypes ?? [];
  if (!c && !b.length) return d.title || "托管任务";
  return [c, b.length > 1 ? `${b[0]} 等 ${b.length} 类` : b[0]].filter(Boolean).join(" · ");
}

/** 不合格原因：去掉“低分：”“低分（xx）。”这类前缀，只留人能看懂的那句 */
function cleanReason(reason: string) {
  const r = (reason || "").replace(/^低分[^：:。]*[：:。]\s*/, "").trim();
  return r || (reason || "").trim();
}

function StatusPill({ status, label }: { status: string; label: string }) {
  const running = status === "running";
  const tone = running ? "bg-green-50 text-green-700 ring-green-200" : status === "paused" ? "bg-amber-50 text-amber-800 ring-amber-200" : "bg-neutral-100 text-neutral-600 ring-neutral-200";
  return (
    <span className={`inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium ring-1 ring-inset ${tone}`}>
      <span className="relative flex size-1.5">
        {running && <span className="absolute inline-flex size-full animate-ping-soft rounded-full bg-green-500" />}
        <span className={`relative inline-flex size-1.5 rounded-full ${running ? "bg-green-500" : status === "paused" ? "bg-amber-500" : "bg-neutral-400"}`} />
      </span>
      {label}
    </span>
  );
}

/** 公司名首字母方块 */
function Monogram({ name, muted }: { name: string; muted?: boolean }) {
  const words = (name || "?").replace(/[^A-Za-z0-9\u4e00-\u9fa5 ]/g, " ").split(/\s+/).filter(Boolean);
  const text = /^[A-Za-z]/.test(words[0] || "") ? ((words[0]?.[0] || "") + (words[1]?.[0] || "")).toUpperCase() : (name || "?").slice(0, 1);
  return (
    <span className={`flex size-[34px] shrink-0 items-center justify-center rounded-[9px] text-[13px] font-semibold ${muted ? "bg-neutral-50 text-neutral-400" : "bg-neutral-100 text-neutral-600"}`} aria-hidden>
      {text}
    </span>
  );
}

/** 进度前面的小圆点：实心绿 = 合格/已发，强调色 = 等你确认，红 = 排除，空心圈 = 进行中 */
function ProgressDot({ progress }: { progress: string }) {
  const t = PROGRESS_TONE(progress);
  if (t === "neutral") return <span className="size-1.5 shrink-0 rounded-full border-[1.5px] border-neutral-400" aria-hidden />;
  const color = t === "amber" ? "bg-teal-600" : t === "red" ? "bg-red-500" : "bg-green-500";
  return <span className={`size-1.5 shrink-0 rounded-full ${color}`} aria-hidden />;
}

/** 分档 + 分数 + 一根细条：A ≥ 85、B ≥ 70、C 其余（和打分分档一致） */
function Score({ value }: { value: number | null }) {
  if (value == null) return <span className="w-24 shrink-0 text-[13px] text-neutral-400">—</span>;
  const tier = value >= 85 ? "A" : value >= 70 ? "B" : "C";
  return (
    <span className="flex w-24 shrink-0 items-center gap-2">
      <span className={`text-[13px] font-medium tabular-nums ${tier === "C" ? "text-neutral-500" : "text-neutral-900"}`}>{tier} · {value}</span>
      <span className="h-[3px] flex-1 rounded-full bg-neutral-100" aria-hidden>
        <span className={`block h-[3px] rounded-full ${tier === "A" ? "bg-neutral-900" : tier === "B" ? "bg-neutral-500" : "bg-neutral-300"}`} style={{ width: `${Math.max(4, Math.min(100, value))}%` }} />
      </span>
    </span>
  );
}

/** “实时更新中”小标签，带呼吸点和上次更新时间 */
function LivePill({ syncedAt }: { syncedAt: number }) {
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const sec = syncedAt ? Math.max(0, Math.round((Date.now() - syncedAt) / 1000)) : 0;
  return (
    <span className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-teal-700" title="任务运行中，页面每 4 秒自动更新，不用手动刷新">
      <span className="relative flex size-2">
        <span className="absolute inline-flex size-full animate-ping-soft rounded-full bg-teal-400" />
        <span className="relative inline-flex size-2 rounded-full bg-teal-500" />
      </span>
      实时更新中{syncedAt ? ` · ${sec < 3 ? "刚刚" : `${sec} 秒前`}` : ""}
    </span>
  );
}

const SEARCH_STEPS = ["正在联网找目标国家的公司…", "正在打开官网核对主营产品…", "正在判断是不是进口商、分销商…", "正在找采购负责人和邮箱…"];

/** 列表还空着时的等待动画：雷达 + 轮换的步骤说明，让人知道系统在干活 */
function Searching() {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setI((n) => (n + 1) % SEARCH_STEPS.length), 2600);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="flex flex-col items-center gap-3 py-6 text-center">
      <span className="relative flex size-12 items-center justify-center">
        <span className="absolute inline-flex size-full animate-ping-soft rounded-full bg-teal-300/60" />
        <span className="absolute inline-flex size-8 animate-ping-soft rounded-full bg-teal-400/50 [animation-delay:400ms]" />
        <span className="relative inline-flex size-4 rounded-full bg-teal-600" />
      </span>
      <p key={i} className="animate-fade-in text-sm text-neutral-600">{SEARCH_STEPS[i]}</p>
      <p className="text-xs text-neutral-400">找到的客户会自动出现在这里，不用刷新页面。通常 1–3 分钟出第一批。</p>
    </div>
  );
}

function ago(iso: string) {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (m < 60) return `${m} 分钟前`;
  if (m < 60 * 24) return `${Math.round(m / 60)} 小时前`;
  return `${Math.round(m / 1440)} 天前`;
}

function PROGRESS_TONE(p: string): Tone {
  if (p.includes("失败")) return "red";
  if (p.startsWith("客户已回复")) return "green";
  if (p === "已发送" || p.startsWith("已确认")) return "teal";
  if (p.includes("待确认")) return "amber";
  if (p === "不合格" || p === "未能发送" || p === "客户退订") return "red";
  return "neutral";
}
