"use client";

import DraftBrandDialog from "./DraftBrandDialog";
import CustomerImportDialog from "./CustomerImportDialog";
import BatchDraftDialog from "./BatchDraftDialog";
import BatchResearchPanel from "./BatchResearchPanel";
import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Database, Download, Globe, LayoutList, Mail, MapPin, MessageCircle, PenLine, Phone, Radar, Plus, RefreshCw, Search, SquareKanban, Trash2, Upload } from "lucide-react";
import { emailKind } from "@/lib/email-kind";
import { CUSTOMER_PAGE_SIZE, customerCountryOptions, customerListCounts, customerListPage, sortCustomerList } from "@/lib/customer-list-view";
import CustomerPanel from "./CustomerPanel";
import SourcingPanel from "./SourcingPanel";
import { readCache, writeCache } from "../components/client-cache";
import { companyQuery, useCurrentCompany } from "../components/company-context";
import { timezoneGuessedAsUtc } from "@/lib/autopilot/send-time";
import { CONFIDENCE, daysSince, parseTags } from "./sourcing";
import { onIntent, takeIntent } from "../components/intents";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CardHeader,
  Dot,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  Skeleton,
  Switch,
  Textarea,
  STAGE_BORDER,
  STAGE_TONE,
  cx,
  toneOf,
} from "../components/ui";

type Customer = {
  assessmentLabel?: string; assessmentId?: string | null; assessmentAt?: string;
  id: string; companyName: string; website: string; email: string; phone: string; whatsapp?: string; qualifiedBy?: string;
  country: string; stage: string; notes: string; updatedAt: string;
  channel?: string; confidence?: string; emailIssue?: string; issueAddress?: string; tags?: string; fitScore?: number | null; fitReason?: string; qualified?: boolean | null; lastSeenAt?: string | null;
  contactName?: string; replyIntent?: string; lastContactAt?: string | null; managed?: boolean;
  timezone?: string; researchSummary?: string; researchFull?: string;
  sources?: { channel: string; label: string; fields: string[]; sourceUrl: string }[];
  brand?: { owner: string; ownerId: string; touched: { name: string; at: string }[]; cooldownLeft: number; locked: boolean } | null;
};

function gateHeadline(c: Pick<Customer, "fitScore" | "fitReason" | "qualified" | "assessmentLabel">) {
  const score = c.fitScore != null ? ` ${c.fitScore}` : "";
  if (c.assessmentLabel?.startsWith("历史参考")) return `客户历史参考${score} · 上下文未留存`;
  if (c.qualified === true) return `客户合格${score}`;
  if (c.qualified === false) return `客户不合格${c.fitReason?.startsWith("低分") ? " · 低分" : ""}${score}`;
  if (c.fitScore != null) return `匹配度${score}`;
  return "";
}
type Run = { id: string; kind: string; status: string; importedCount: number; createdAt: string };
type Collector = {
  id: string; name: string; kind: string; taskId: string; ready: boolean;
  keywords: string; location: string; urls: string; limit: number; budget: number;
};
const STAGES = ["新线索", "已联系", "跟进中", "报价中", "成交", "失败"];

const RUN_TONE: Record<string, "green" | "amber" | "red" | "neutral"> = {
  SUCCEEDED: "green", RUNNING: "amber", READY: "amber", FAILED: "red", ABORTED: "red", "TIMED-OUT": "red",
};

const host = (url: string) => {
  try {
    return new URL(/^https?:\/\//.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

export default function Board() {
  const { currentCompanyId, currentCompany, loaded: companiesLoaded } = useCurrentCompany();
  // 切回看板时先用上次的数据渲染，避免「骨架屏 → 数据到达」那一下闪（见 components/client-cache.ts）
  const cachedCustomers = readCache<Customer[]>(`customers:${currentCompanyId}`);
  const cachedCollectors = readCache<{ collectors: Collector[]; runs: Run[]; apifyOn: boolean }>("collectors");
  const [list, setList] = useState<Customer[]>(cachedCustomers ?? []);
  const [loaded, setLoaded] = useState(Boolean(cachedCustomers));
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");
  const [collectors, setCollectors] = useState<Collector[]>(cachedCollectors?.collectors ?? []);
  const [runs, setRuns] = useState<Run[]>(cachedCollectors?.runs ?? []);
  const [apifyOn, setApifyOn] = useState(Boolean(cachedCollectors?.apifyOn));
  /** 拖拽中的卡片 / 悬停的目标列 / 正在保存的卡片 */
  const [dragId, setDragId] = useState<string | null>(null);
  const [overStage, setOverStage] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  /** 正在彻底删除的客户（失败列卡片的删除按钮） */
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  /** 详情面板中的客户 */
  const [detailId, setDetailId] = useState<string | null>(null);
  const [readTab, setReadTab] = useState<"report" | "profile">("report");
  const closeDetail = useCallback(() => setDetailId(null), []);
  /** 新增客户弹窗 */
  const [adding, setAdding] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addErr, setAddErr] = useState("");
  const [importing, setImporting] = useState<{ id: string; name: string } | null>(null);
  const [selection, setSelection] = useState<{ scope: string; ids: string[] }>({ scope: "", ids: [] });
  const [batchDraft, setBatchDraft] = useState<{ companyId: string; companyName: string; customers: Customer[] } | null>(null);
  const [batchResearch, setBatchResearch] = useState<{ companyId: string; companyName: string; customers: { id: string; companyName: string }[] } | null>(null);
  const [collectorsOpen, setCollectorsOpen] = useState(false);
  const [staleDays, setStaleDays] = useState(90);
  const [country, setCountry] = useState("全部");
  const [scope, setScope] = useState("全部");
  const [stageChip, setStageChip] = useState("全部");
  const [gate, setGate] = useState("全部");
  const [sortBy, setSortBy] = useState("updated");
  const [pagination, setPagination] = useState({ scope: "", page: 1 });
  const [brandFilter, setBrandFilter] = useState("全部");
  const [view, setView] = useState<"board" | "list">("board");
  const [reading, setReading] = useState<Customer | null>(null);

  const load = useCallback(async () => {
    if (!companiesLoaded || !currentCompanyId) {
      if (companiesLoaded) { setList([]); setLoaded(true); }
      return;
    }
    const query = companyQuery(currentCompanyId);
    const r = await fetch(`/api/customers${query ? `?${query}` : ""}`, { cache: "no-store" });
    if (r.ok) {
      const rows: Customer[] = (await r.json()).customers ?? [];
      setList(rows);
      writeCache(`customers:${currentCompanyId}`, rows);
    }
    setLoaded(true);
  }, [companiesLoaded, currentCompanyId]);

  const loadCollectors = useCallback(async () => {
    const r = await fetch("/api/collectors", { cache: "no-store" });
    if (!r.ok) return;
    const d = await r.json();
    const payload = {
      collectors: (d.collectors ?? []) as Collector[],
      runs: (d.runs ?? []) as Run[],
      apifyOn: Boolean(d.apifyConfigured),
    };
    setCollectors(payload.collectors);
    setRuns(payload.runs);
    setApifyOn(payload.apifyOn);
    writeCache("collectors", payload);
  }, []);

  useEffect(() => { load(); loadCollectors(); }, [load, loadCollectors]);

  // 命令面板「新增客户」：跳到看板后直接打开新增弹窗
  useEffect(() => {
    const consume = () => {
      if (takeIntent(["add-customer"])) {
        setAddErr("");
        setAdding(true);
      }
    };
    consume();
    return onIntent(consume);
  }, []);

  /**
   * 移动阶段：先乐观更新本地列表，再调用原有 update 接口（带 expectedUpdatedAt 乐观锁）。
   * 失败（含 409 冲突）时回滚到移动前的位置并提示。
   */
  async function move(c: Customer, stage: string) {
    if (c.stage === stage || savingId) return;
    const prev = list;
    setMsg("");
    setConflict(false);
    setSavingId(c.id);
    setList((l) => l.map((x) => (x.id === c.id ? { ...x, stage } : x)));
    try {
      const r = await fetch("/api/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update", id: c.id, stage, expectedUpdatedAt: c.updatedAt }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setList(prev);
        if (r.status === 409 || d.conflict) {
          setConflict(true);
          setMsg(d.error || "该客户已被更新，请刷新后重试");
        } else {
          setMsg(d.error || "更新失败");
        }
        return;
      }
      await load(); // 拿到新的 updatedAt，下一次拖拽的乐观锁才准确
    } catch {
      setList(prev);
      setMsg("网络异常，已恢复原位置");
    } finally {
      setSavingId(null);
    }
  }

  /**
   * 彻底删除客户（失败列卡片上的「删除」）。
   *
   * 后端是硬删除：客户行 + 往来事件 + 采集证据 + 背调记录 + 任务里这条线索一起清掉，
   * 已发出去的邮件保留（发送记录不该跟着客户消失）。删完立刻从本地列表移除并同步缓存，
   * 否则切到别的页面再回来，缓存里那条又会冒出来。
   */
  async function removeCustomer(c: Customer) {
    if (removingId) return;
    const ok = confirm(
      `彻底删除「${c.companyName}」？\n\n` +
        "删除后无法恢复：客户记录、往来事件、采集证据、背调记录，以及任务里的这条线索都会一并删掉。\n" +
        "已经发出去的邮件不受影响，仍留在「邮件管理」里。",
    );
    if (!ok) return;
    setMsg("");
    setRemovingId(c.id);
    try {
      const r = await fetch(`/api/customers/${c.id}`, { method: "DELETE" });
      const d = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) {
        setMsg(d.error || "删除失败");
        return;
      }
      const next = list.filter((x) => x.id !== c.id);
      setList(next);
      if (currentCompanyId) writeCache(`customers:${currentCompanyId}`, next);
      if (detailId === c.id) setDetailId(null);
      setMsg(`已彻底删除「${c.companyName}」`);
    } catch {
      setMsg("网络异常，没有删掉，请重试");
    } finally {
      setRemovingId(null);
    }
  }

  function onDrop(e: React.DragEvent, stage: string) {
    e.preventDefault();
    setOverStage(null);
    const id = e.dataTransfer.getData("text/plain") || dragId;
    setDragId(null);
    const c = list.find((x) => x.id === id);
    if (c) void move(c, stage);
  }

  async function add(form: FormData) {
    if (!currentCompanyId) { setAddErr("请先在左侧添加并选择公司"); return; }
    setAddBusy(true);
    setAddErr("");
    const r = await fetch("/api/customers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "create",
        companyId: currentCompanyId,
        companyName: String(form.get("companyName") || ""),
        contactName: String(form.get("contactName") || ""),
        website: String(form.get("website") || ""),
        email: String(form.get("email") || ""),
        country: String(form.get("country") || ""),
        notes: String(form.get("notes") || "") || undefined,
      }),
    });
    const d = await r.json().catch(() => ({}));
    setAddBusy(false);
    if (!r.ok) {
      setAddErr(d.error || "添加失败");
      return;
    }
    setAdding(false);
    setMsg(d.linked ? "客户已存在，已关联当前品牌，原有资料保留" : "已添加");
    load();
  }

  /** 用户改判合格（0064）：按同样的标准写信，信留在待确认 */
  // 0066：不用浏览器原生确认框（会卡住页面和自动化测试，也看不出进度），改成页面里的弹窗，
  // 写信那 30–90 秒弹窗里一直显示“正在写信”，写完在弹窗里给结果
  const [overrideFor, setOverrideFor] = useState<Customer | null>(null);
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [overrideResult, setOverrideResult] = useState<{ ok: boolean; text: string } | null>(null);

  const [overrideBrands, setOverrideBrands] = useState<{ id: string; name: string }[]>([]);
  const [overrideBrand, setOverrideBrand] = useState("");

  function askOverride(c: Customer) {
    setOverrideResult(null);
    setOverrideBrands([]);
    setOverrideBrand("");
    setOverrideFor(c);
  }

  async function override() {
    const c = overrideFor;
    if (!c || overrideBusy) return;
    setOverrideBusy(true);
    setSavingId(c.id);
    try {
      const r = await fetch("/api/customers/override", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId: c.id, qualified: true, companyId: overrideBrand || undefined }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.status === 409 && d.brands?.length) { setOverrideBrands(d.brands); return; }
      setOverrideResult({ ok: r.ok, text: r.ok ? d.message : d.error || `改判失败（${r.status}）` });
    } catch {
      setOverrideResult({ ok: false, text: "网络断了，没有确认结果。请刷新看看客户状态，再决定要不要重试" });
    } finally {
      setOverrideBusy(false);
      setSavingId(null);
      load();
    }
  }

  const [draftCustomer, setDraftCustomer] = useState<string | null>(null);

  async function refreshRun(r: Run) {
    const res = await fetch("/api/collectors", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "refresh", id: r.id }),
    });
    const d = await res.json();
    setMsg(res.ok ? `刷新成功：新增 ${d.added}，更新 ${d.updated}` : d.error);
    load(); loadCollectors();
  }

  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const weekAgo = Date.now() - 7 * 86400000;
  let filtered = list.filter((c) => {
    if (country !== "全部" && c.country !== country) return false;
    if (brandFilter === "未归属" && c.brand) return false;
    if (brandFilter !== "全部" && brandFilter !== "未归属" && c.brand?.owner !== brandFilter) return false;
    if (stageChip !== "全部" && c.stage !== stageChip) return false;
    if (gate === "合格" && c.qualified !== true) return false;
    if (gate === "不合格" && c.qualified !== false) return false;
    if (scope === "正在推进" && c.stage !== "跟进中" && c.stage !== "报价中") return false;
    if (scope === "7天未更新" && new Date(c.updatedAt).getTime() > weekAgo) return false;
    if (scope === "缺少联系方式" && (c.email || c.phone)) return false;
    if (!tokens.length) return true;
    const hay = `${c.companyName} ${c.contactName || ""} ${c.tags || ""} ${c.email} ${c.country} ${c.website}`.toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
  filtered = sortCustomerList(filtered, sortBy);
  const countries = ["全部", ...customerCountryOptions(list)];
  const counts = customerListCounts(list);
  const brandOptions = ["全部", ...Array.from(new Set(list.map((c) => c.brand?.owner).filter((x): x is string => Boolean(x)))), "未归属"];
  const paginationScope = JSON.stringify([currentCompanyId, q, country, scope, stageChip, gate, brandFilter, sortBy]);
  const paged = customerListPage(filtered, pagination.scope === paginationScope ? pagination.page : 1);
  const selectionScope = JSON.stringify([paginationScope, paged.page]);
  const selected = new Set(selection.scope === selectionScope ? selection.ids.filter(id => paged.rows.some(c => c.id === id)) : []);
  useEffect(() => { setSelection({ scope: "", ids: [] }); }, [paginationScope, paged.page]);
  function toggleCustomer(id: string) {
    if (selected.has(id)) selected.delete(id);
    else if (selected.size >= 50) { setMsg("每批最多选择 50 位客户，请处理完本批后再继续"); return; }
    else selected.add(id);
    setSelection({ scope: selectionScope, ids: [...selected] });
  }
  function toggleVisible() {
    const ids = paged.rows.map(c => c.id);
    setSelection({ scope: selectionScope, ids: ids.every(id => selected.has(id)) ? [] : ids });
  }
  function exportFiltered() {
    const header = ["公司", "联系人", "邮箱", "电话", "国家", "阶段", "归属品牌", "回复意图", "匹配度", "备注"];
    const body = filtered.map((c) => [c.companyName, c.contactName || "", c.email, c.phone, c.country, c.stage, c.brand?.owner || "", c.replyIntent || "", c.fitScore ?? "", c.notes]);
    const csv = "\ufeff" + [header, ...body].map((r) => r.map((v) => `"${String(v ?? "").replaceAll('"', '""')}"`).join(",")).join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "customers-filtered.csv";
    a.click();
    URL.revokeObjectURL(url);
  }
  const readyCount = collectors.filter((c) => c.ready).length;
  const pager = (position: "顶部" | "底部") => <nav aria-label={`客户分页（${position}）`} className="flex flex-wrap items-center justify-between gap-3 text-xs text-neutral-600">
    <p aria-live="polite">共 {paged.total} 位客户 · 每页 {CUSTOMER_PAGE_SIZE} 位 · {paged.total ? `当前第 ${paged.first}–${paged.last} 位` : "暂无符合条件的客户"}</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={paged.page <= 1} onClick={() => setPagination({ scope: paginationScope, page: 1 })}>首页</Button>
      <Button size="sm" disabled={paged.page <= 1} onClick={() => setPagination({ scope: paginationScope, page: paged.page - 1 })}>上一页</Button>
      <label className="flex min-h-9 items-center gap-1">第
        <select aria-label={`页码（${position}）`} className="h-8 rounded-md border border-neutral-200 bg-surface px-2 tabular-nums" value={paged.page} disabled={!paged.pages}
          onChange={e => setPagination({ scope: paginationScope, page: Number(e.target.value) })}>
          {paged.pages ? Array.from({ length: paged.pages }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>) : <option value={0}>0</option>}
        </select> / {paged.pages} 页</label>
      <Button size="sm" disabled={!paged.pages || paged.page >= paged.pages} onClick={() => setPagination({ scope: paginationScope, page: paged.page + 1 })}>下一页</Button>
      <Button size="sm" disabled={!paged.pages || paged.page >= paged.pages} onClick={() => setPagination({ scope: paginationScope, page: paged.pages })}>末页</Button>
    </div>
  </nav>;

  return (
    <div className="space-y-5 p-6">
      <PageHeader
        title="客户看板"
        description={<>共 <span className="tabular-nums">{counts.total}</span> 位客户 · 点公司名查看详情与往来时间线</>}
        actions={
          <>
            <Input icon={<Search />} value={q} onChange={(e) => setQ(e.target.value)} placeholder="公司 联系人 标签，空格组合" title="快捷键：/" className="w-64" aria-label="搜索客户" data-hotkey="search" />
            <Button icon={<Download className="size-4" />} onClick={exportFiltered}>导出当前结果</Button>
            <Button icon={<Upload className="size-4" />} disabled={!currentCompany} onClick={() => currentCompany && setImporting(currentCompany)}>批量导入</Button>
            <Button icon={view === "board" ? <LayoutList className="size-4" /> : <SquareKanban className="size-4" />} onClick={() => setView(view === "board" ? "list" : "board")}>
              {view === "board" ? "列表" : "看板"}
            </Button>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => { setAddErr(""); setAdding(true); }}>
              新增客户
            </Button>
          </>
        }
      />

      {msg && (
        <Notice
          tone={conflict ? "warning" : toneOf(msg)}
          onClose={() => { setMsg(""); setConflict(false); }}
          action={conflict ? (
            <Button size="xs" onClick={() => { setConflict(false); setMsg(""); void load(); }} icon={<RefreshCw className="size-3.5" />}>
              刷新看板
            </Button>
          ) : undefined}
        >
          {msg}
        </Notice>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select aria-label="国家" value={country} onChange={(e) => setCountry(e.target.value)} className="h-8 rounded-md border border-neutral-200 bg-surface px-2">
          {countries.map((name) => <option key={name} value={name}>{name === "全部" ? "全部国家" : name}</option>)}
        </select>
        {brandOptions.length > 2 && (
          <select aria-label="品牌" value={brandFilter} onChange={(e) => setBrandFilter(e.target.value)} className="h-8 rounded-md border border-neutral-200 bg-surface px-2">
            {brandOptions.map((name) => <option key={name} value={name}>{name === "全部" ? "全部品牌" : name}</option>)}
          </select>
        )}
        <select aria-label="范围" value={scope} onChange={(e) => setScope(e.target.value)} className="h-8 rounded-md border border-neutral-200 bg-surface px-2">
          {["全部", "正在推进", "7天未更新", "缺少联系方式"].map((name) => <option key={name}>{name}</option>)}
        </select>
        <select aria-label="排序" value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="h-8 rounded-md border border-neutral-200 bg-surface px-2">
          <option value="updated">按更新时间</option>
          <option value="score">按匹配度</option>
          <option value="country_asc">按国家 A→Z</option>
          <option value="country_desc">按国家 Z→A</option>
        </select>
        {["全部", "合格", "不合格"].map((name) => (
          <button key={`gate-${name}`} type="button" onClick={() => setGate(name)} className={cx("rounded-full px-2 py-1", gate === name ? "bg-teal-700 text-white" : "bg-teal-50 text-teal-800")}>
            {name === "全部" ? "评分全部" : name}
          </button>
        ))}
        {["全部", ...STAGES].map((name) => {
          const n = name === "全部" ? counts.total : counts.stages[name] || 0;
          return (
            <button key={name} type="button" onClick={() => setStageChip(name)} className={cx("rounded-full px-2 py-1", stageChip === name ? "bg-neutral-900 text-white" : "bg-neutral-100 text-neutral-600")}>
              {name} {n}
            </button>
          );
        })}
      </div>

      {pager("顶部")}
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-neutral-200 bg-surface px-3 py-2 text-xs">
        <label className="flex min-h-9 cursor-pointer items-center gap-2 text-neutral-700">
          <input type="checkbox" className="size-4 accent-[var(--brand)]" disabled={!paged.rows.length}
            checked={paged.rows.length > 0 && paged.rows.every(c => selected.has(c.id))} onChange={toggleVisible} />
          全选本页
        </label>
        <span className="text-neutral-600">已选 {selected.size} 位 · 换页或更改筛选、排序会清空选择</span>
        <Button size="sm" variant="primary" icon={<PenLine className="size-3.5" />} disabled={!selected.size || !currentCompany}
          onClick={() => currentCompany && setBatchDraft({ companyId: currentCompany.id, companyName: currentCompany.name, customers: filtered.filter(c => selected.has(c.id)) })}>
          批量起草
        </Button>
        <Button size="sm" variant="secondary" icon={<Radar className="size-3.5" />} disabled={!selected.size || !currentCompany || stageChip !== "新线索"}
          title={stageChip === "新线索" ? "对当前品牌已选的导入新线索做背调" : "批量背调仅对「新线索」阶段开放"}
          onClick={() => currentCompany && setBatchResearch({ companyId: currentCompany.id, companyName: currentCompany.name, customers: filtered.filter(c => selected.has(c.id)).map(c => ({ id: c.id, companyName: c.companyName })) })}>
          批量背调
        </Button>
        {selected.size > 0 && <Button size="sm" variant="ghost" onClick={() => setSelection({ scope: selectionScope, ids: [] })}>清空选择</Button>}
      </div>

      {view === "list" ? (
        <Card className="overflow-x-auto">
          <table className="w-full min-w-[1040px] text-sm">
            <thead className="border-b border-neutral-200 text-left text-xs text-neutral-500">
              <tr>
                <th className="px-3 py-2"><span className="sr-only">选择客户</span></th>
                <th className="px-3 py-2">公司</th>
                <th className="px-3 py-2">联系人</th>
                <th className="px-3 py-2">Email</th>
                <th className="px-3 py-2">电话</th>
                <th className="px-3 py-2">国家</th>
                <th className="px-3 py-2">阶段</th>
                <th className="px-3 py-2">意图</th>
                <th className="px-3 py-2">更新</th>
                <th className="px-3 py-2">操作</th>
              </tr>
            </thead>
            <tbody>
              {paged.rows.map((c) => (
                <tr key={c.id} className="border-b border-neutral-100">
                  <td className="px-3 py-2"><input type="checkbox" className="size-4 accent-[var(--brand)]" aria-label={`选择 ${c.companyName}`} checked={selected.has(c.id)} onChange={() => toggleCustomer(c.id)} /></td>
                  <td className="px-3 py-2">
                    <button type="button" className="font-medium hover:text-teal-700" onClick={() => setDetailId(c.id)}>{c.companyName}</button>
                    {gateHeadline(c) && <p className="text-[11px] text-neutral-500" title={[c.assessmentLabel, c.assessmentAt ? new Date(c.assessmentAt).toLocaleString() : "", c.fitReason].filter(Boolean).join(" · ")}>{gateHeadline(c)}{c.fitReason ? ` · ${c.fitReason}` : ""}</p>}
                  </td>
                  <td className="px-3 py-2 text-neutral-500">{c.contactName || "—"}</td>
                  <td className="max-w-64 px-3 py-2 break-all text-neutral-600">{c.email || "—"}</td>
                  <td className="px-3 py-2 whitespace-nowrap text-neutral-600">{c.phone || "—"}</td>
                  <td className="px-3 py-2">
                    {c.country || "—"}
                    {timezoneGuessedAsUtc(c.country, c.timezone) && <p className="text-[11px] text-amber-700">时区按 UTC 估计</p>}
                  </td>
                  <td className="px-3 py-2">
                    <select aria-label="阶段" value={c.stage} onChange={(e) => move(c, e.target.value)} className="h-7 rounded border border-neutral-200 bg-surface px-1 text-xs">
                      {STAGES.map((s) => <option key={s}>{s}</option>)}
                    </select>
                  </td>
                  <td className="px-3 py-2">{c.replyIntent || "—"}</td>
                  <td className="px-3 py-2 text-xs text-neutral-400">{new Date(c.updatedAt).toLocaleString("zh-CN")}</td>
                  <td className="px-3 py-2">
                    {c.stage === "失败" ? (
                      <Button size="xs" variant="danger" icon={<Trash2 className="size-3" />}
                        onClick={() => void removeCustomer(c)}
                        disabled={savingId !== null || removingId !== null}
                        loading={removingId === c.id}
                        title="彻底删除这条客户记录（不可恢复）">
                        删除
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : null}

      {view === "board" && (
        // 0063：列加宽到 296px、横向滚动；每列固定高度、列内自己滚动，拖到哪一列都看得见
        <div className="-mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-3">
        {STAGES.map((stage) => {
          const items = paged.rows.filter((c) => c.stage === stage);
          const dragging = dragId !== null;
          const isOver = overStage === stage;
          return (
            <section
              key={stage}
              aria-label={`${stage}（本页 ${items.length}）`}
              onDragOver={(e) => {
                if (!dragging) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (overStage !== stage) setOverStage(stage);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOverStage((s) => (s === stage ? null : s));
              }}
              onDrop={(e) => onDrop(e, stage)}
              className={cx(
                "flex h-[calc(100vh-300px)] min-h-[460px] w-[296px] shrink-0 snap-start flex-col rounded-2xl border bg-neutral-100/70 transition-colors",
                isOver ? "border-teal-500 bg-teal-50/70 ring-2 ring-teal-500/20" : dragging ? "border-dashed border-neutral-300" : "border-neutral-200",
              )}
            >
              <h2 className="flex items-center gap-2 px-3.5 py-3 text-sm font-semibold text-neutral-800">
                <Dot tone={STAGE_TONE[stage] ?? "neutral"} />
                {stage}
                <span className="ml-auto rounded-full bg-surface px-2 text-xs font-medium text-neutral-500 tabular-nums shadow-xs">本页 {items.length}</span>
              </h2>
              <div className="flex-1 space-y-2 overflow-y-auto px-2 pb-2">
                {!loaded && [0, 1].map((i) => <Skeleton key={i} className="h-20 w-full rounded-lg" />)}
                {items.map((c) => (
                  <article
                    key={c.id}
                    draggable={savingId === null}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", c.id);
                      e.dataTransfer.effectAllowed = "move";
                      setDragId(c.id);
                    }}
                    onDragEnd={() => { setDragId(null); setOverStage(null); }}
                    className={cx(
                      "group cursor-grab rounded-xl border border-l-[3px] border-neutral-200 bg-surface p-3 text-xs shadow-sm transition hover:shadow-md active:cursor-grabbing",
                      STAGE_BORDER[c.stage] ?? "border-l-neutral-300",
                      dragId === c.id && "opacity-40",
                      savingId === c.id && "animate-pulse",
                    )}
                  >
                    <div className="flex items-start gap-2">
                      <input type="checkbox" className="mt-1 size-4 shrink-0 accent-[var(--brand)]" aria-label={`选择 ${c.companyName}`}
                        checked={selected.has(c.id)} onChange={() => toggleCustomer(c.id)} onPointerDown={e => e.stopPropagation()} />
                      <Avatar name={c.companyName} size="sm" />
                      <div className="min-w-0 flex-1">
                        <button type="button" onClick={() => setDetailId(c.id)} title={`${c.companyName}：查看详情 / 时间线`}
                          className="block w-full truncate text-left text-[13px] font-medium text-neutral-900 hover:text-teal-700 hover:underline">
                          {c.companyName}
                        </button>
                        <p className="truncate text-[11px] text-neutral-500">
                          {[c.country, c.contactName].filter(Boolean).join(" · ") || "—"}
                        </p>
                      </div>
                      {gateHeadline(c) && (
                        <span title={c.fitReason || "背调分数"} className="shrink-0">
                          <Badge tone={c.qualified === false ? "red" : c.qualified === true ? "green" : "neutral"}>{gateHeadline(c)}</Badge>
                        </span>
                      )}
                    </div>
                    {c.assessmentLabel && <p className="mt-1 text-[11px] text-neutral-500">{c.assessmentLabel}</p>}
                    <div className="mt-2 flex flex-wrap gap-1">
                      {c.managed && <Badge tone="teal">托管</Badge>}
                      {c.qualifiedBy === "user" && <span title="你改判为合格；重新背调也不会被判回不合格"><Badge tone="violet">你改判合格</Badge></span>}
                      {c.brand && (
                        <span title={c.brand.touched.length ? `接触过：${c.brand.touched.map((x) => `${x.name}（${new Date(x.at).toLocaleDateString("zh-CN")}）`).join("、")}` : "还没发出过信"} className="max-w-full">
                          <Badge tone="neutral">
                            <span className="inline-block max-w-[150px] truncate align-bottom">{c.brand.owner}</span>
                            {c.brand.touched.length > 1 ? ` · ${c.brand.touched.length} 个品牌` : ""}
                            {c.brand.locked ? " · 已锁定" : c.brand.cooldownLeft ? ` · 冷却 ${c.brand.cooldownLeft} 天` : ""}
                          </Badge>
                        </span>
                      )}
                      {c.replyIntent && <Badge tone={c.replyIntent === "拒绝" || c.replyIntent === "退订" ? "red" : "sky"}>{c.replyIntent}</Badge>}
                    </div>
                    {/* 联系方式一行一个，缺的不显示；公共邮箱标出来（0062） */}
                    <div className="mt-2 min-w-0 space-y-0.5 text-neutral-600">
                      {c.email && (
                        <p className="flex items-center gap-1" title={c.email}>
                          <Mail className="size-3 shrink-0 text-neutral-400" aria-hidden /><span className="truncate">{c.email}</span>
                          {c.emailIssue && c.issueAddress === c.email.trim().toLowerCase() && <span className="text-red-700">{c.emailIssue}</span>}
                          {emailKind(c.email) === "generic" && <span className="shrink-0 rounded bg-amber-50 px-1 text-[10px] text-amber-800">公共</span>}
                        </p>
                      )}
                      {c.phone && <p className="flex items-center gap-1" title={c.phone}><Phone className="size-3 shrink-0 text-neutral-400" aria-hidden /><span className="truncate">{c.phone}</span></p>}
                      {c.whatsapp && <p className="flex items-center gap-1" title={`WhatsApp ${c.whatsapp}`}><MessageCircle className="size-3 shrink-0 text-emerald-600" aria-hidden /><span className="truncate">{c.whatsapp}</span></p>}
                      {c.website && <p className="flex items-center gap-1" title={c.website}><Globe className="size-3 shrink-0 text-neutral-400" aria-hidden /><span className="truncate">{host(c.website)}</span></p>}
                      {!c.email && !c.phone && !c.whatsapp && <p className="text-[11px] text-neutral-400">暂无联系方式</p>}
                      {timezoneGuessedAsUtc(c.country, c.timezone) && <p className="text-[11px] text-amber-700">时区按 UTC 估计</p>}
                    </div>
                    {(c.fitReason || c.researchSummary) && (
                      // 评分理由和背调摘要只露两行，完整的点“详情”
                      <p className="mt-2 line-clamp-2 text-[11px] leading-relaxed text-neutral-500" title={c.fitReason || c.researchSummary || ""}>
                        {(c.fitReason || c.researchSummary || "").replace(/^合格 \d+\/100。?|^低分 \d+\/100[^。]*。?/, "")}
                      </p>
                    )}
                    <LeadBadges c={c} staleDays={staleDays} />
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      <select value={c.stage} onChange={(e) => move(c, e.target.value)} aria-label="移动到阶段"
                        disabled={savingId !== null}
                        className="h-6 min-w-0 flex-1 rounded-md border border-neutral-200 bg-surface px-1 text-[11px] text-neutral-600">
                        {STAGES.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                      {(c.researchSummary || c.notes.includes("[背调报告]")) && (
                        <Button size="xs" variant="ghost" onClick={() => setReading(c)} title="看背调报告">背调</Button>
                      )}
                      {c.qualified === false && c.qualifiedBy !== "user" ? (
                        <Button size="xs" variant="ghost" icon={<PenLine className="size-3" />} onClick={() => askOverride(c)} disabled={savingId !== null}
                          title="AI 判了不合格，但你觉得这家可以：改判合格，按同样的标准写信，留在待确认">
                          改判合格
                        </Button>
                      ) : (
                        <Button size="xs" variant="ghost" icon={<PenLine className="size-3" />} onClick={() => setDraftCustomer(c.id)} title="生成开发信">
                          写信
                        </Button>
                      )}
                      {/* 失败列才有彻底删除：推进中的客户不给一键删，避免手滑把在谈的删掉 */}
                      {c.stage === "失败" && (
                        <Button size="xs" variant="danger" icon={<Trash2 className="size-3" />}
                          onClick={() => void removeCustomer(c)}
                          disabled={savingId !== null || removingId !== null}
                          loading={removingId === c.id}
                          title="彻底删除这条客户记录（连同事件、采集证据、背调记录和任务里的这条线索），删除后无法恢复">
                          删除
                        </Button>
                      )}
                    </div>
                  </article>
                ))}
                {loaded && items.length === 0 && (
                  <p className={cx("rounded-lg border border-dashed py-6 text-center text-[11px]", isOver ? "border-teal-400 text-teal-700" : "border-neutral-200 text-neutral-400")}>
                    {isOver ? "松开放到这里" : "本页暂无客户"}
                  </p>
                )}
              </div>
            </section>
          );
        })}
        </div>
      )}

      {paged.pages > 1 && pager("底部")}

      {loaded && counts.total === 0 && (
        <Card>
          <EmptyState
            icon={<SquareKanban />}
            title="还没有客户"
            description="手动新增、在 AI 对话里让 AI 帮你找，或配置下方的数据采集器自动导入。"
            action={<Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>新增客户</Button>}
          />
        </Card>
      )}

      <Modal
        open={Boolean(overrideFor)}
        onClose={() => { if (!overrideBusy) setOverrideFor(null); }}
        dismissible={!overrideBusy}
        title={overrideResult ? (overrideResult.ok ? "改判完成" : "没有改判成功") : `改判「${overrideFor?.companyName || ""}」为合格？`}
        footer={
          overrideResult ? (
            <div className="flex justify-end gap-2">
              {overrideResult.ok && <Button onClick={() => location.assign("/emails")}>去邮件管理看草稿</Button>}
              <Button variant="primary" onClick={() => setOverrideFor(null)}>知道了</Button>
            </div>
          ) : (
            <div className="flex justify-end gap-2">
              <Button onClick={() => setOverrideFor(null)} disabled={overrideBusy}>取消</Button>
              <Button variant="primary" disabled={overrideBrands.length > 0 && !overrideBrand} loading={overrideBusy} onClick={() => void override()}>{overrideBusy ? "正在写信…" : "确认改判，写信"}</Button>
            </div>
          )
        }
      >
        {overrideResult ? (
          <Notice tone={overrideResult.ok ? "success" : "error"}>{overrideResult.text}</Notice>
        ) : overrideBusy ? (
          <p className="text-sm text-neutral-600">AI 正在按写作标准写这封信，一般 30 秒到 1 分半，请不要关闭页面。</p>
        ) : (
          <div className="space-y-2 text-sm text-neutral-600">
            {overrideBrands.length > 0 && <select aria-label="发信品牌" value={overrideBrand} onChange={(e) => setOverrideBrand(e.target.value)}>
              <option value="">请选择发信品牌</option>
              {overrideBrands.map((brand) => <option key={brand.id} value={brand.id}>{brand.name}</option>)}
            </select>}
            <p>系统原判：{overrideFor?.fitReason || "不合格"}</p>
            <p>改判后 AI 按同样的写作标准写一封信，留在待确认 / 邮件管理里，由你决定发不发。以后重新背调也不会再判回不合格，可以撤销。</p>
            <p>写成扣 10 积分；AI 没写成、地址禁止联系或重复的不扣。没有邮箱的会先去找邮箱、电话和 WhatsApp。</p>
          </div>
        )}
      </Modal>

      <Modal open={Boolean(reading)} onClose={() => setReading(null)} title={reading?.companyName || "背调全文"}>
        {reading && (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant={readTab === "report" ? "primary" : "ghost"} onClick={() => setReadTab("report")}>背调报告与备注</Button>
              <Button size="sm" variant={readTab === "profile" ? "primary" : "ghost"} onClick={() => setReadTab("profile")}>客户资料</Button>
              <Button size="sm" onClick={async () => {
                const r = await fetch("/api/customers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "research", id: reading.id, companyId: currentCompanyId }) });
                const d = await r.json();
                if (!r.ok) { setMsg(d.error || "背调失败"); return; }
                setMsg(d.qualified ? "背调完成，可以起草" : `未达合格：${(d.reasons || []).join("、") || "未写信"}`);
                void load();
              }}>AI 客户背调</Button>
              <Button size="sm" variant="primary" onClick={() => { setReading(null); setDraftCustomer(reading.id); }}>起草并去确认</Button>
            </div>
            {readTab === "report" ? (
              <p className="whitespace-pre-wrap text-sm text-neutral-700">{reading.notes || reading.researchFull || "还没有背调正文"}</p>
            ) : (
              <dl className="grid grid-cols-[5rem_1fr] gap-y-1 text-sm">
                <dt className="text-neutral-500">公司</dt><dd>{reading.companyName}</dd>
                <dt className="text-neutral-500">国家</dt><dd>{reading.country || "—"}</dd>
                <dt className="text-neutral-500">官网</dt><dd className="break-all">{reading.website || "—"}</dd>
                <dt className="text-neutral-500">邮箱</dt><dd>{reading.email || "—"}</dd>
                <dt className="text-neutral-500">电话</dt><dd>{reading.phone || "—"}</dd>
                <dt className="text-neutral-500">来源</dt><dd>{reading.sources?.map((s) => s.label).join("、") || "—"}</dd>
              </dl>
            )}
          </div>
        )}
      </Modal>

      {draftCustomer && <DraftBrandDialog customerId={draftCustomer} onClose={() => setDraftCustomer(null)} />}
      <CustomerPanel
        onDraft={(id) => { setDraftCustomer(id); }}
        customerId={detailId}
        all={list.map((x) => ({ id: x.id, companyName: x.companyName, email: x.email }))}
        onClose={closeDetail}
        onChanged={() => void load()}
      />

      <SourcingPanel onImported={() => void load()} onLimits={setStaleDays} />

      <Card>
        <button type="button" onClick={() => setCollectorsOpen((v) => !v)} aria-expanded={collectorsOpen} className="block w-full text-left">
          <CardHeader
            className={collectorsOpen ? "" : "border-b-0"}
            icon={<Database />}
            title="数据采集"
            description="固定任务采集器：保存配置不产生费用；只有点「启动采集」并确认后才会真实运行。"
            actions={
              <>
                <Badge tone={apifyOn ? "green" : "amber"} dot>{apifyOn ? "采集服务已配置" : "采集服务未配置"}</Badge>
                <Badge tone={readyCount ? "teal" : "neutral"}>{readyCount}/{collectors.length} 已启用</Badge>
                <ChevronDown className={cx("size-4 text-neutral-400 transition-transform", collectorsOpen && "rotate-180")} aria-hidden />
              </>
            }
          />
        </button>
        {collectorsOpen && (
          <div className="space-y-4 p-4">
            <div className="grid gap-3 md:grid-cols-3">
              {collectors.map((c) => <CollectorCard key={c.id} c={c} onSaved={loadCollectors} />)}
            </div>
            {runs.length > 0 && (
              <div>
                <h3 className="mb-2 text-xs font-medium text-neutral-500">最近运行</h3>
                <ul className="divide-y divide-neutral-100 rounded-lg border border-neutral-200">
                  {runs.map((r) => (
                    <li key={r.id} className="flex items-center gap-2 px-3 py-2 text-xs">
                      <Badge>{r.kind}</Badge>
                      <Badge tone={RUN_TONE[r.status] ?? "neutral"} dot>{r.status}</Badge>
                      <span className="text-neutral-500">导入 <span className="tabular-nums">{r.importedCount}</span></span>
                      <span className="ml-auto text-neutral-400 tabular-nums">{new Date(r.createdAt).toLocaleString("zh-CN")}</span>
                      <Button size="xs" variant="ghost" icon={<RefreshCw className="size-3" />} onClick={() => refreshRun(r)}>刷新结果</Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </Card>

      <Modal
        open={adding}
        onClose={() => setAdding(false)}
        title="新增客户"
        description="公司名、网站、邮箱至少填一项；邮箱或网站相同的客户会被识别为重复。"
        footer={
          <>
            <Button onClick={() => setAdding(false)}>取消</Button>
            <Button variant="primary" type="submit" form="add-customer" loading={addBusy}>添加</Button>
          </>
        }
      >
        <form id="add-customer" className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void add(new FormData(e.currentTarget)); }}>
          <Field label="公司名" className="sm:col-span-2"><Input name="companyName" placeholder="例如 Riyadh Linen Co." autoFocus /></Field>
          <Field label="联系人（选填）"><Input name="contactName" maxLength={200} placeholder="例如 Alice Chen，不知道可以留空" /></Field>
          <Field label="官网"><Input name="website" icon={<Globe />} placeholder="client023.test" /></Field>
          <Field label="邮箱"><Input name="email" type="email" icon={<Mail />} placeholder="buyer@client023.test" /></Field>
          <Field label="国家 / 地区"><Input name="country" icon={<MapPin />} placeholder="Saudi Arabia" /></Field>
          <Field label="备注" className="sm:col-span-2"><Textarea name="notes" rows={2} placeholder="来源、需求等补充资料" /></Field>
          {addErr && <Notice tone="error" className="sm:col-span-2">{addErr}</Notice>}
        </form>
      </Modal>
      {importing && <CustomerImportDialog companyId={importing.id} companyName={importing.name} onClose={() => setImporting(null)} onImported={() => void load()} />}
      {batchDraft && <BatchDraftDialog {...batchDraft} onClose={() => setBatchDraft(null)} onChanged={() => void load()} />}
      {batchResearch && <BatchResearchPanel {...batchResearch} onClose={() => setBatchResearch(null)} />}
    </div>
  );
}

function CollectorCard({ c, onSaved }: { c: Collector; onSaved: () => void }) {
  const [p, setP] = useState(c);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setP(c), [c]);

  async function post(body: Record<string, unknown>) {
    setBusy(true);
    const r = await fetch("/api/collectors", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const d = await r.json();
    setBusy(false);
    setMsg(r.ok ? "已保存" : d.error || "失败");
    if (r.ok) onSaved();
  }

  const status = !p.taskId ? { tone: "neutral" as const, label: "未配置" } : p.ready ? { tone: "green" as const, label: "已启用" } : { tone: "amber" as const, label: "未启用" };

  return (
    <div className="flex flex-col rounded-lg border border-neutral-200 bg-neutral-50/60 p-3">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-sm font-medium text-neutral-900">{p.name}</p>
        <Badge tone={status.tone} dot>{status.label}</Badge>
      </div>
      <div className="mt-3 flex-1 space-y-2">
        <Input placeholder="采集任务 ID" value={p.taskId} onChange={(e) => setP({ ...p, taskId: e.target.value })} aria-label="采集任务 ID" className="h-8 text-xs" />
        {p.kind === "maps" ? (
          <>
            <Textarea rows={2} placeholder="关键词（每行一个）" value={p.keywords} onChange={(e) => setP({ ...p, keywords: e.target.value })} className="text-xs" aria-label="关键词" />
            <Input placeholder="地区，如 Riyadh, Saudi Arabia" value={p.location} onChange={(e) => setP({ ...p, location: e.target.value })} className="h-8 text-xs" aria-label="地区" />
          </>
        ) : (
          <Textarea rows={3} placeholder="官网 URL（每行一个）" value={p.urls} onChange={(e) => setP({ ...p, urls: e.target.value })} className="text-xs" aria-label="官网 URL" />
        )}
        <div className="grid grid-cols-2 gap-2">
          <Field label={<span className="text-[11px] text-neutral-500">数量上限</span>}>
            <Input type="number" value={p.limit} min={1} max={30} onChange={(e) => setP({ ...p, limit: Number(e.target.value) })} className="h-8 text-xs tabular-nums" />
          </Field>
          <Field label={<span className="text-[11px] text-neutral-500">预算（美元，至少 0.50）</span>}>
            <Input type="number" value={p.budget} min={0.5} max={20} step={0.1} onChange={(e) => setP({ ...p, budget: Number(e.target.value) })} className="h-8 text-xs tabular-nums" />
          </Field>
        </div>
        <Switch checked={p.ready} onChange={(v) => setP({ ...p, ready: v })} label="启用" />
      </div>
      <div className="mt-3 flex gap-2">
        <Button size="sm" className="flex-1" loading={busy}
          onClick={() => post({ action: "save", id: p.id, taskId: p.taskId, ready: p.ready, keywords: p.keywords, location: p.location, urls: p.urls, limit: p.limit, budget: p.budget })}>
          保存
        </Button>
        <Button size="sm" variant="primary" className="flex-1" disabled={busy}
          onClick={() => {
            if (!confirm("真实采集会产生第三方采集费用，继续？")) return;
            void post({ action: "run", id: p.id, confirm: true });
          }}>
          启动采集
        </Button>
      </div>
      {msg && <p className={cx("mt-2 text-[11px]", toneOf(msg) === "error" ? "text-red-600" : "text-green-700")}>{msg}</p>}
    </div>
  );
}

/** 卡片上的来源徽章：可信度、标签（如 海关线索）、匹配度（推断）、是否可能过期 */
function LeadBadges({ c, staleDays }: { c: Customer; staleDays: number }) {
  const conf = c.confidence ? CONFIDENCE[c.confidence] : undefined;
  const tags = parseTags(c.tags).slice(0, 2);
  const age = daysSince(c.lastSeenAt);
  if (!conf && !tags.length) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1">
      {conf && <span title={conf.hint}><Badge tone={conf.tone}>{conf.label}</Badge></span>}
      {tags.map((t) => <Badge key={t} tone={t === "海关线索" ? "violet" : "sky"}>{t}</Badge>)}
      {age != null && age > staleDays && <span title={`${age} 天没有被再次采集命中，信息可能已过期`}><Badge tone="amber">可能过期</Badge></span>}
    </div>
  );
}
