"use client";

/**
 * API管理中心（管理员）。
 *
 * 七个模块共用一份数据口径：这里的每个数字都来自 `/api/admin/api-center?section=...`，
 * 而那个接口全部走 `lib/api-center/console.ts` —— 页面不自己算，避免「总览说 42%、监控说 39%」。
 *
 * 三件事在界面上必须看得见，否则管理员会做错决定：
 * 1. 密钥只显示末四位（连自己都看不到原文，避免顺手截图泄露）；
 * 2. 单一价未经官方核实的，标「待核实」，不冒充账单；
 * 3. 分母为 0 的获客成本显示「暂无有效数据」，不显示 0 或 ∞。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, AlertTriangle, BadgeDollarSign, Coins, KeyRound, Layers, Plus, RefreshCw, Route, Trash2, Zap } from "lucide-react";
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, Field, Input, Modal, Notice, PageHeader, Progress, Select, Skeleton, Tabs, toneOf, cx } from "../../components/ui";
import { readCache, writeCache } from "../../components/client-cache";

const CACHE_KEY = "api-center-v1";

async function j<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as { error?: string }).error || `请求失败 ${r.status}`);
  return d as T;
}

const usd = (n: number | null | undefined) => (n == null ? "—" : `$${(Math.round(n * 100) / 100).toFixed(2)}`);
const usd4 = (n: number | null | undefined) => (n == null ? "暂无有效数据" : `$${n.toFixed(4)}`);
const pct = (n: number | null | undefined) => (n == null ? "—" : `${n.toFixed(1)}%`);
const when = (s: string | null | undefined) => (s ? new Date(s).toLocaleString("zh-CN", { hour12: false }) : "—");
const num = (n: number) => n.toLocaleString("zh-CN", { maximumFractionDigits: 2 });

type Tab = "overview" | "providers" | "scheduling" | "quota" | "monitor" | "cost" | "alerts";

type Overview = {
  providers: {
    providerId: string;
    label: string;
    status: string;
    text: string;
    level?: number;
    accounts: number;
    active: number;
    todayUnits: number;
    unit: string;
    todayUsd: number;
    successRate: number | null;
    avgMs: number | null;
  }[];
  totals: { todayUsd: number; todayCalls: number; successRate: number | null; avgMs: number | null; alertsOpen: number; alertsSevere: number; configuredProviders: number; totalProviders: number };
  generatedAt: string;
};

type Account = {
  id: string;
  name: string;
  ownerScope: string;
  tenantId: string;
  externalAccountId: string;
  quotaGroup: string;
  unitCostUsd: number | null;
  allowedOperations: string;
  unknownRequests: { id: string; operation: string; amount: number; unit: string; usd: number }[];
  blockedOperations: string[];
  keyHint: string;
  hasKey: boolean;
  priority: number;
  status: string;
  health: string;
  plan: string;
  monthlyBudgetUsd: number | null;
  dailyBudgetUsd: number | null;
  quotaTotal: number | null;
  quotaUsed: number;
  quotaUnit: string;
  quotaSource: string;
  maxConcurrency: number;
  memoryMb: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string;
  cooldownUntil: string | null;
  notes: string;
};

type ProviderGroup = {
  providerId: string;
  label: string;
  needsKey: boolean;
  unit: string;
  unitPriceUsd: number;
  priceVerified: boolean;
  capabilities: string[];
  note: string;
  fields: { key: string; label: string; required?: boolean; hint?: string }[];
  status: string;
  statusText: string;
  health: { total: number; active: number; unverified: number; bad: number };
  accounts: Account[];
};

type Scheduling = {
  policies: { id: string; scope: string; scopeKey: string; primaryProvider: string; fallbackProvider: string; policy: string; note: string; updatedAt: string | null }[];
  providers: { providerId: string; label: string; accounts: number; active: number; status: string; text: string; level?: number }[];
  steps: { key: string; env: string; text: string }[];
};

type Quota = {
  today: { providerId: string; unit: string; units: number; usd: number; calls: number }[];
  month: { providerId: string; unit: string; units: number; usd: number; calls: number }[];
  accounts: {
    id: string;
    providerId: string;
    name: string;
    status: string;
    quotaTotal: number | null;
    quotaUsed: number;
    quotaUnit: string;
    quotaSource: string;
    quotaResetAt: string | null;
    dailyBudgetUsd: number | null;
    monthlyBudgetUsd: number | null;
    dayUsd: number;
    monthUsd: number;
  }[];
};

type Monitor = {
  hours: number;
  success: { total: number; ok: number; empty: number; failed: number; successRate: number | null; avgMs: number | null; p95Ms: number | null };
  byProvider: { providerId: string; total: number; failed: number; successRate: number | null; avgMs: number | null }[];
  byStatus: { status: string; n: number }[];
  timeline: { hour: string; calls: number; failed: number; avgMs: number }[];
  perMinute: { providerId: string; calls: number }[];
  recentFailures: { id: string; providerId: string; accountId: string; stepId: string; campaignId: string; status: string; errorKind: string; httpStatus: number; ms: number; createdAt: string }[];
};

type Cost = {
  window: { from: string; to: string; days: number; campaignId: string; country: string };
  spendUsd: number;
  metrics: {
    cpqc: { label: string; count: number; costPer: number | null };
    cpce: { label: string; count: number; costPer: number | null };
    cpdm: { label: string; count: number; costPer: number | null };
  };
  note: string;
  totalCustomers: number;
};

type Alerts = {
  alerts: {
    id: string;
    dedupeKey: string;
    level: number;
    levelText: string;
    code: string;
    title: string;
    detail: string;
    providerId: string;
    providerLabel: string;
    accountId: string;
    campaignId: string;
    status: string;
    occurrences: number;
    firstSeenAt: string | null;
    lastSeenAt: string | null;
    resolvedAt: string | null;
  }[];
  open: number;
  severe: number;
};

type Logs = {
  logs: {
    id: string;
    providerId: string;
    providerLabel: string;
    accountId: string;
    tenantId: string;
    campaignId: string;
    stepId: string;
    status: string;
    errorKind: string;
    httpStatus: number;
    units: number;
    costUsd: number;
    resultCount: number;
    ms: number;
    createdAt: string;
  }[];
};

const STATUS_TONE: Record<string, "green" | "amber" | "red" | "neutral"> = {
  active: "green",
  cooldown: "amber",
  unverified: "amber",
  paused: "neutral",
  quota_exhausted: "red",
  insufficient_balance: "red",
  auth_failed: "red",
};

const STATUS_TEXT: Record<string, string> = {
  active: "可用",
  cooldown: "冷却中",
  unverified: "待验证",
  paused: "已暂停",
  quota_exhausted: "额度用尽",
  insufficient_balance: "余额不足",
  auth_failed: "密钥失效",
};

const LEVEL_TONE: Record<number, "neutral" | "amber" | "red"> = { 1: "neutral", 2: "amber", 3: "amber", 4: "red", 5: "red" };

/**
 * 供应商级的徽章配色。
 * 「待验证」不算故障：这些供应商没有免费的余额查询接口，刚加的 Key 只能等第一次
 * 真实调用确认，调度时照样会用。所以不能和「全部账户不可用」共用红色。
 */
const PROVIDER_TONE: Record<string, "green" | "amber" | "red" | "neutral"> = {
  healthy: "green",
  unverified: "amber",
  quota_low: "amber",
  down: "red",
  exhausted: "red",
  unconfigured: "neutral",
};

export default function ApiCenter() {
  const cached = readCache<Record<string, unknown>>(CACHE_KEY);
  const [tab, setTab] = useState<Tab>("overview");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const [overview, setOverview] = useState<Overview | null>((cached?.overview as Overview) ?? null);
  const [providers, setProviders] = useState<ProviderGroup[] | null>((cached?.providers as ProviderGroup[]) ?? null);
  const [scheduling, setScheduling] = useState<Scheduling | null>((cached?.scheduling as Scheduling) ?? null);
  const [quota, setQuota] = useState<Quota | null>((cached?.quota as Quota) ?? null);
  const [monitor, setMonitor] = useState<Monitor | null>(null);
  const [cost, setCost] = useState<Cost | null>(null);
  const [alerts, setAlerts] = useState<Alerts | null>(null);
  const [logs, setLogs] = useState<Logs | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [addProvider, setAddProvider] = useState("exa");

  const loadOverview = useCallback(async () => {
    const d = await j<Overview>("/api/admin/api-center?section=overview");
    setOverview(d);
    writeCache(CACHE_KEY, { ...(readCache<Record<string, unknown>>(CACHE_KEY) ?? {}), overview: d });
  }, []);

  const loadProviders = useCallback(async () => {
    const d = await j<{ providers: ProviderGroup[] }>("/api/admin/api-center?section=providers");
    setProviders(d.providers);
    writeCache(CACHE_KEY, { ...(readCache<Record<string, unknown>>(CACHE_KEY) ?? {}), providers: d.providers });
  }, []);

  /**
   * 打开「API 凭据」时后端会自动校验待验证 / 额度周期已重置的账户（只打免费接口）。
   * 校验是异步的，这里补拉一次把结果亮出来 —— 只补拉一次，避免反复请求。
   */
  const autoRetried = useRef(false);
  useEffect(() => {
    if (tab !== "providers" || !providers || autoRetried.current) return;
    const waiting = providers.some((p) => (p.accounts ?? []).some((a) => a.status === "unverified" || a.status === "quota_exhausted"));
    if (!waiting) return;
    autoRetried.current = true;
    const timer = setTimeout(() => void loadProviders().catch(() => {}), 3500);
    return () => clearTimeout(timer);
  }, [tab, providers, loadProviders]);

  const loadScheduling = useCallback(async () => {
    const d = await j<Scheduling>("/api/admin/api-center?section=scheduling");
    setScheduling(d);
    writeCache(CACHE_KEY, { ...(readCache<Record<string, unknown>>(CACHE_KEY) ?? {}), scheduling: d });
  }, []);

  const loadQuota = useCallback(async () => {
    const d = await j<Quota>("/api/admin/api-center?section=quota");
    setQuota(d);
    writeCache(CACHE_KEY, { ...(readCache<Record<string, unknown>>(CACHE_KEY) ?? {}), quota: d });
  }, []);

  useEffect(() => {
    loadOverview().catch((e: Error) => setMsg(e.message));
  }, [loadOverview]);

  // 切换到哪一页才拉哪一页的数据：七个模块一起拉会让首屏慢一倍，而且多数时候只看总览
  useEffect(() => {
    const run = async () => {
      try {
        if (tab === "providers" && !providers) await loadProviders();
        if (tab === "scheduling" && !scheduling) await loadScheduling();
        if (tab === "quota" && !quota) await loadQuota();
        if (tab === "monitor" && !monitor) setMonitor(await j<Monitor>("/api/admin/api-center?section=monitor&hours=24"));
        if (tab === "cost" && !cost) setCost(await j<Cost>("/api/admin/api-center?section=cost&days=30"));
        if (tab === "alerts" && !alerts) setAlerts(await j<Alerts>("/api/admin/api-center?section=alerts&status=open"));
        if (tab === "alerts" && !logs) setLogs(await j<Logs>("/api/admin/api-center?section=logs&limit=80"));
      } catch (e) {
        setMsg((e as Error).message);
      }
    };
    void run();
  }, [tab, providers, scheduling, quota, monitor, cost, alerts, logs, loadProviders, loadScheduling, loadQuota]);

  const act = async (body: Record<string, unknown>, okText = "已保存") => {
    setBusy(true);
    setMsg("");
    try {
      const res = await j<{ verify?: { ok?: boolean; confirmed?: boolean; detail?: string } }>("/api/admin/api-center", {
        method: "POST",
        body: JSON.stringify(body),
      });
      // 验证类动作必须把结果说出来：以前不管成败都弹「已验证」，
      // 而「待验证」（供应商没有免费校验接口）和「验证失败」看起来一模一样 —— 用户会以为按钮没反应。
      const v = res?.verify;
      if (v) {
        const head = v.ok === false ? "验证未通过" : v.confirmed === false ? "已保存（供应商无免费校验接口，仍为待验证）" : "验证通过";
        setMsg(`${head}：${v.detail || ""}`);
      } else {
        setMsg(okText);
      }
      await Promise.all([loadOverview(), loadProviders(), loadQuota()]);
      setScheduling(null);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const refreshAll = async () => {
    setBusy(true);
    try {
      await Promise.all([loadOverview(), loadProviders(), loadQuota()]);
      setScheduling(null);
      setMonitor(null);
      setCost(null);
      setAlerts(null);
      setLogs(null);
      setMsg("已刷新");
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl px-4 py-6">
      <PageHeader
        title="API管理中心"
        description="六个外部供应商 + 自建爬虫的凭据、调度、额度、监控、成本与告警都在这里。后台加 Key 立即生效，不用改 .env、不用重启。"
        actions={
          <Button icon={<RefreshCw className="size-4" />} onClick={refreshAll} loading={busy}>
            刷新
          </Button>
        }
      />

      {msg && (
        <Notice tone={toneOf(msg)} className="mt-3" onClose={() => setMsg("")}>
          {msg}
        </Notice>
      )}

      <Tabs<Tab>
        className="mt-5"
        value={tab}
        onChange={setTab}
        items={[
          { id: "overview", label: "总览仪表盘" },
          { id: "providers", label: "API 凭据" },
          { id: "scheduling", label: "智能调度" },
          { id: "quota", label: "额度与预算" },
          { id: "monitor", label: "运行监控" },
          { id: "cost", label: "获客成本" },
          { id: "alerts", label: "告警与日志", count: overview?.totals.alertsSevere || undefined },
        ]}
      />

      <div className="mt-5">
        {tab === "overview" && <OverviewView data={overview} onAdd={(p) => { setAddProvider(p); setAddOpen(true); }} />}
        {tab === "providers" && (
          <ProvidersView data={providers} busy={busy} act={act} onAdd={(p) => { setAddProvider(p); setAddOpen(true); }} />
        )}
        {tab === "scheduling" && <SchedulingView data={scheduling} act={act} busy={busy} />}
        {tab === "quota" && <QuotaView data={quota} act={act} busy={busy} />}
        {tab === "monitor" && <MonitorView data={monitor} />}
        {tab === "cost" && <CostView data={cost} onQuery={async (qs) => setCost(await j<Cost>(`/api/admin/api-center?section=cost&${qs}`))} />}
        {tab === "alerts" && <AlertsView data={alerts} logs={logs} act={act} busy={busy} onReload={async (status) => setAlerts(await j<Alerts>(`/api/admin/api-center?section=alerts&status=${status}`))} />}
      </div>

      <AddAccountModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        providers={providers ?? []}
        defaultProvider={addProvider}
        onSubmit={async (body) => {
          await act({ action: "account.create", ...body }, "账户已添加，已立即参与调度");
          setAddOpen(false);
        }}
        busy={busy}
        onNeedProviders={loadProviders}
      />
    </div>
  );
}

/* ───────────────────────── 1. 总览 ───────────────────────── */

function OverviewView({ data, onAdd }: { data: Overview | null; onAdd: (providerId: string) => void }) {
  if (!data) return <Skeleton className="h-64 w-full" />;
  const t = data.totals;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="今日 API 花费" value={usd(t.todayUsd)} hint={`${t.todayCalls} 次调用`} icon={<BadgeDollarSign className="size-4" />} />
        <Stat label="成功率（今日）" value={pct(t.successRate)} hint={`平均 ${t.avgMs ?? "—"} ms`} icon={<Activity className="size-4" />} />
        <Stat label="可用供应商" value={`${t.configuredProviders} / ${t.totalProviders}`} hint="至少有一个可用账户" icon={<Layers className="size-4" />} />
        <Stat label="未处理告警" value={String(t.alertsOpen)} hint={`其中严重及以上 ${t.alertsSevere}`} icon={<AlertTriangle className="size-4" />} tone={t.alertsSevere > 0 ? "red" : "neutral"} />
      </div>

      <Card>
        <CardHeader title="供应商状态" description="每个供应商的账户数、今日用量与成功率。用量按各家自己的单位，不同单位不相加。" />
        <CardBody className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-sm">
              <thead className="text-left text-xs text-neutral-500">
                <tr className="border-b border-neutral-100">
                  <th className="px-4 py-2 font-medium">供应商</th>
                  <th className="px-3 py-2 font-medium">状态</th>
                  <th className="px-3 py-2 text-right font-medium">账户</th>
                  <th className="px-3 py-2 text-right font-medium">今日用量</th>
                  <th className="px-3 py-2 text-right font-medium">今日花费</th>
                  <th className="px-3 py-2 text-right font-medium">成功率</th>
                  <th className="px-3 py-2 text-right font-medium">平均耗时</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {data.providers.map((p) => (
                  <tr key={p.providerId} className="border-b border-neutral-50 last:border-0">
                    <td className="px-4 py-2.5 font-medium text-neutral-900">{p.label}</td>
                    <td className="px-3 py-2.5">
                      <Badge tone={PROVIDER_TONE[p.status] ?? "amber"} dot>
                        {p.text}
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {p.active}/{p.accounts}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {num(p.todayUnits)} <span className="text-xs text-neutral-400">{p.unit}</span>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{usd(p.todayUsd)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{pct(p.successRate)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{p.avgMs == null ? "—" : `${p.avgMs} ms`}</td>
                    <td className="px-4 py-2.5 text-right">
                      {p.providerId !== "self_crawl" && (
                        <Button size="xs" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => onAdd(p.providerId)}>
                          加 Key
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CardBody>
      </Card>
      <p className="text-xs text-neutral-400">数据更新时间：{when(data.generatedAt)}</p>
    </div>
  );
}

function Stat({ label, value, hint, icon, tone = "neutral" }: { label: string; value: string; hint?: string; icon?: React.ReactNode; tone?: "neutral" | "red" }) {
  return (
    <Card className={cx("px-4 py-3", tone === "red" && "border-red-200")}>
      <div className="flex items-center gap-2 text-xs text-neutral-500">
        <span className={cx("text-neutral-400", tone === "red" && "text-red-500")}>{icon}</span>
        {label}
      </div>
      <div className="mt-1.5 text-xl font-semibold tabular-nums text-neutral-900">{value}</div>
      {hint && <div className="mt-0.5 text-xs text-neutral-500">{hint}</div>}
    </Card>
  );
}

/* ───────────────────────── 2. 凭据 ───────────────────────── */

function ProvidersView({
  data,
  busy,
  act,
  onAdd,
}: {
  data: ProviderGroup[] | null;
  busy: boolean;
  act: (body: Record<string, unknown>, okText?: string) => Promise<void>;
  onAdd: (providerId: string) => void;
}) {
  const [edit, setEdit] = useState<Account | null>(null);
  const [rotate, setRotate] = useState<Account | null>(null);
  const [newKey, setNewKey] = useState("");
  if (!data) return <Skeleton className="h-64 w-full" />;

  return (
    <div className="space-y-4">
      {/* 把「会自动校验」写清楚：以前待验证的账户得手动点一次，用户容易以为按钮没反应 */}
      <Notice tone="info">
        「待验证」和额度周期已过的账户，系统会自动校验：打开这一页立刻验一次，后台每 30 分钟再扫一遍。
        校验只打供应商的免费接口（不消耗 credit、不产生费用），同一账户不会反复验。
      </Notice>
      {data.map((g) => (
        <Card key={g.providerId}>
          <CardHeader
            title={
              <span className="flex items-center gap-2">
                {g.label}
                {!g.priceVerified && g.unitPriceUsd > 0 && (
                  <Badge tone="amber" dot>
                    单价待核实
                  </Badge>
                )}
                <Badge tone={PROVIDER_TONE[g.status] ?? (g.health.total > 0 ? "amber" : "neutral")}>
                  {/* 卡片标题只放短词，完整说法在总览表里 */}
                  {g.status === "unverified" ? "待验证" : g.statusText || "未配置"}
                </Badge>
              </span>
            }
            description={g.note}
            actions={
              g.needsKey ? (
                <Button size="sm" icon={<KeyRound className="size-4" />} onClick={() => onAdd(g.providerId)}>
                  添加 API Key
                </Button>
              ) : null
            }
          />
          <CardBody className="p-0">
            {g.accounts.length === 0 ? (
              <EmptyState
                icon={<KeyRound />}
                title={g.needsKey ? "还没有配置账户" : "不需要密钥"}
                description={g.needsKey ? "添加第一个 API Key 后立即参与调度；同一供应商可以加多个独立账户，额度耗尽自动切换。" : "自建爬虫不消耗第三方 credit，费用只计入服务器带宽。"}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[900px] text-sm">
                  <thead className="text-left text-xs text-neutral-500">
                    <tr className="border-b border-neutral-100">
                      <th className="px-4 py-2 font-medium">账户</th>
                      <th className="px-3 py-2 font-medium">密钥</th>
                      <th className="px-3 py-2 text-right font-medium">优先级</th>
                      <th className="px-3 py-2 text-right font-medium">额度</th>
                      <th className="px-3 py-2 text-right font-medium">日/月预算</th>
                      <th className="px-3 py-2 font-medium">最近成功</th>
                      <th className="px-4 py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {g.accounts.map((a) => (
                      <tr key={a.id} className="border-b border-neutral-50 last:border-0 align-top">
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-neutral-900">{a.name}</div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs">
                            <Badge tone={STATUS_TONE[a.status] ?? "neutral"} dot>
                              {STATUS_TEXT[a.status] ?? a.status}
                            </Badge>
                            <span className="text-neutral-400">{a.ownerScope === "tenant" ? "租户私有" : "平台共享"}</span>
                            {a.externalAccountId && <span className="text-neutral-400">· {a.externalAccountId}</span>}
                          </div>
                          {a.lastError && <div className="mt-1 max-w-xs truncate text-xs text-red-600" title={a.lastError}>{a.lastError}</div>}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-xs text-neutral-600">{a.keyHint || (a.hasKey ? "已加密保存" : "无")}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums">{a.priority}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {a.quotaTotal ? (
                            <>
                              {num(a.quotaUsed)} / {num(a.quotaTotal)} <span className="text-xs text-neutral-400">{a.quotaUnit}</span>
                            </>
                          ) : (
                            <span className="text-neutral-400">未设置</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-xs">
                          {a.dailyBudgetUsd == null ? "不限" : `$${a.dailyBudgetUsd}/日`}
                          <br />
                          {a.monthlyBudgetUsd == null ? "不限" : `$${a.monthlyBudgetUsd}/月`}
                        </td>
                        <td className="px-3 py-2.5 text-xs text-neutral-500">{when(a.lastSuccessAt)}</td>
                        <td className="px-4 py-2.5 text-right whitespace-nowrap">
                          <div className="flex justify-end gap-1">
                            <Button size="xs" variant="ghost" onClick={() => act({ action: "account.verify", id: a.id }, "已验证")} disabled={busy}>
                              验证
                            </Button>
                            <Button size="xs" variant="ghost" onClick={() => setRotate(a)}>
                              换 Key
                            </Button>
                            {a.status === "paused" ? (
                              <Button size="xs" variant="ghost" onClick={() => act({ action: "account.resume", id: a.id }, "已恢复")} disabled={busy}>
                                恢复
                              </Button>
                            ) : (
                              <Button size="xs" variant="ghost" onClick={() => act({ action: "account.pause", id: a.id }, "已暂停")} disabled={busy}>
                                暂停
                              </Button>
                            )}
                            <Button size="xs" variant="ghost" icon={<Trash2 className="size-3.5" />} onClick={() => setEdit(a)}>
                              设置
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>
      ))}

      <EditAccountModal
        onResolveUsage={async (body) => { await act({ action: "account.resolve-usage", ...body }, "实际用量已核对，预占已结算"); setEdit(null); }}
        account={edit}
        onClose={() => setEdit(null)}
        busy={busy}
        onSave={async (patch) => {
          await act({ action: "account.update", id: edit!.id, ...patch }, "账户设置已保存");
          setEdit(null);
        }}
        onDelete={async () => {
          await act({ action: "account.delete", id: edit!.id }, "账户已删除（账本记录保留）");
          setEdit(null);
        }}
      />

      <Modal open={!!rotate} onClose={() => setRotate(null)} title="更换 API Key" description="旧 Key 立即停止参与调度；新 Key 会重新验指纹与验证。">
        <div className="space-y-3 px-5 py-4">
          <Field label="新的 API Key" hint="只保存加密后的密文，页面上只看得到末四位">
            <Input value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="粘贴新 Key" autoFocus />
          </Field>
        </div>
        <div className="flex justify-end gap-2 border-t border-neutral-100 px-5 py-3">
          <Button variant="ghost" onClick={() => setRotate(null)}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={async () => {
              await act({ action: "account.rotate", id: rotate!.id, apiKey: newKey }, "Key 已更换");
              setNewKey("");
              setRotate(null);
            }}
          >
            保存
          </Button>
        </div>
      </Modal>
    </div>
  );
}

function AddAccountModal({
  open,
  onClose,
  providers,
  defaultProvider,
  onSubmit,
  busy,
  onNeedProviders,
}: {
  open: boolean;
  onClose: () => void;
  providers: ProviderGroup[];
  defaultProvider: string;
  onSubmit: (body: Record<string, unknown>) => Promise<void>;
  busy: boolean;
  onNeedProviders: () => Promise<void>;
}) {
  const [providerId, setProviderId] = useState(defaultProvider);
  const [name, setName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [external, setExternal] = useState("");
  const [priority, setPriority] = useState("100");
  const [monthly, setMonthly] = useState("");
  const [daily, setDaily] = useState("");
  const [quotaTotal, setQuotaTotal] = useState("");

  useEffect(() => {
    if (open) {
      setProviderId(defaultProvider);
      setName("");
      setApiKey("");
      setExternal("");
      setPriority("100");
      setMonthly("");
      setDaily("");
      setQuotaTotal("");
      if (!providers.length) void onNeedProviders();
    }
  }, [open, defaultProvider, providers.length, onNeedProviders]);

  const group = providers.find((p) => p.providerId === providerId);
  const fields = group?.fields ?? [];

  return (
    <Modal open={open} onClose={onClose} title="添加 API Key" description="一个 Key = 一个独立账户。同一供应商可以加多个账户，前一个额度耗尽会自动切到下一个。">
      <div className="space-y-3 px-5 py-4">
        <Field label="供应商">
          <Select value={providerId} onChange={(e) => setProviderId(e.target.value)}>
            {(providers.length ? providers : [{ providerId: "exa", label: "Exa", needsKey: true } as ProviderGroup]).map((p) => (
              <option key={p.providerId} value={p.providerId}>
                {p.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="账户名称" hint="同一个供应商有多个账户时，用它区分（例如「主账号」「备用-2026」）">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="主账号" />
        </Field>
        <Field label="API Key" hint="加密保存，页面上只显示末四位">
          <Input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="粘贴供应商控制台里的 Key" autoFocus />
        </Field>
        {fields.map((f) => (
          <Field key={f.key} label={f.label} hint={f.hint} error={f.required && !external && apiKey ? "这一项必填" : undefined}>
            <Input value={external} onChange={(e) => setExternal(e.target.value)} />
          </Field>
        ))}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="优先级" hint="数字小的先用">
            <Input value={priority} onChange={(e) => setPriority(e.target.value)} inputMode="numeric" />
          </Field>
          <Field label="日预算（$)）" hint="留空不限">
            <Input value={daily} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
          </Field>
          <Field label="月预算（$）" hint="留空不限">
            <Input value={monthly} onChange={(e) => setMonthly(e.target.value)} inputMode="decimal" />
          </Field>
        </div>
        <Field label="总额度（按供应商单位）" hint="例如 Tavily 的月 credit 数、Apify 的月度美金额度；留空表示由系统按账本累计">
          <Input value={quotaTotal} onChange={(e) => setQuotaTotal(e.target.value)} inputMode="decimal" />
        </Field>
      </div>
      <div className="flex justify-end gap-2 border-t border-neutral-100 px-5 py-3">
        <Button variant="ghost" onClick={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          loading={busy}
          disabled={!name.trim() || apiKey.trim().length < 4}
          onClick={() =>
            onSubmit({
              providerId,
              name: name.trim(),
              apiKey: apiKey.trim(),
              externalAccountId: external.trim() || undefined,
              priority: Number(priority) || 100,
              dailyBudgetUsd: daily.trim() ? Number(daily) : null,
              monthlyBudgetUsd: monthly.trim() ? Number(monthly) : null,
              quotaTotal: quotaTotal.trim() ? Number(quotaTotal) : null,
            })
          }
        >
          添加并启用
        </Button>
      </div>
    </Modal>
  );
}

function EditAccountModal({
  account,
  onClose,
  onSave,
  onDelete,
  onResolveUsage,
  busy,
}: {
  account: Account | null;
  onClose: () => void;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
  onDelete: () => Promise<void>;
  onResolveUsage: (body: Record<string, unknown>) => Promise<void>;
  busy: boolean;
}) {
  const [form, setForm] = useState({ name: "", priority: "100", daily: "", monthly: "", quotaTotal: "", maxConcurrency: "0", quotaGroup: "", unitCostUsd: "", allowedOperations: "", notes: "" });
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    if (!account) return;
    setForm({
      name: account.name,
      priority: String(account.priority),
      daily: account.dailyBudgetUsd == null ? "" : String(account.dailyBudgetUsd),
      monthly: account.monthlyBudgetUsd == null ? "" : String(account.monthlyBudgetUsd),
      quotaTotal: account.quotaTotal == null ? "" : String(account.quotaTotal),
      maxConcurrency: String(account.maxConcurrency),
      quotaGroup: account.quotaGroup || "",
      unitCostUsd: account.unitCostUsd == null ? "" : String(account.unitCostUsd),
      allowedOperations: (JSON.parse(account.allowedOperations || "[]") as string[]).join("\n"),
      notes: account.notes,
    });
    setConfirmDelete(false);
  }, [account]);
  return (
    <Modal open={!!account} onClose={onClose} title={`账户设置 · ${account?.name ?? ""}`} description="预算与额度改完立即生效；已发生的账本记录不追改。">
      <div className="space-y-3 px-5 py-4">
        <Field label="账户名称">
          <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="优先级" hint="数字小的先用">
            <Input value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} inputMode="numeric" />
          </Field>
          <Field label="并发上限" hint="0 = 用供应商默认">
            <Input value={form.maxConcurrency} onChange={(e) => setForm({ ...form, maxConcurrency: e.target.value })} inputMode="numeric" />
          </Field>
          <Field label="日预算（$）" hint="留空不限">
            <Input value={form.daily} onChange={(e) => setForm({ ...form, daily: e.target.value })} inputMode="decimal" />
          </Field>
          <Field label="月预算（$）" hint="留空不限">
            <Input value={form.monthly} onChange={(e) => setForm({ ...form, monthly: e.target.value })} inputMode="decimal" />
          </Field>
        </div>
        <Field label="共享额度组" hint="同一供应商下共用余额的多个 Key 填相同名称；独立账号留空">
          <Input value={form.quotaGroup} onChange={(e) => setForm({ ...form, quotaGroup: e.target.value })} />
        </Field>
        <Field label="每单位成本（$）" hint="按该供应商计费单位填写；未知留空，免费填 0。用于成本优先策略">
          <Input value={form.unitCostUsd} onChange={(e) => setForm({ ...form, unitCostUsd: e.target.value })} inputMode="decimal" />
        </Field>
        <Field label="允许的接口操作" hint="留空允许全部；每行一个操作标识，详见 0110 使用说明">
          <textarea className="w-full rounded-lg border border-neutral-200 p-2 text-sm" value={form.allowedOperations} onChange={(e) => setForm({ ...form, allowedOperations: e.target.value })} rows={2} />
        </Field>
        <Field label="总额度" hint="按供应商单位；留空 = 不按总额度限制，只看账本">
          <Input value={form.quotaTotal} onChange={(e) => setForm({ ...form, quotaTotal: e.target.value })} inputMode="decimal" />
        </Field>
        <Field label="备注">
          <Input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="例如：2026-11 更换的新 Key" />
        </Field>
        {!!account?.blockedOperations?.length && <p className="text-xs text-amber-700">受限操作：{account.blockedOperations.join("、")}。权限补齐后先暂停再恢复账户，或更换 Key，清除旧限制。</p>}
        {!!account?.unknownRequests?.length && <div className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
          以下请求结果未知，仍保留预占。请先到供应商核对实际运行及账单，再填写结果。提交核对不会重发请求。
          {account.unknownRequests.map((r) => <UnknownUsageReview key={r.id} request={r} busy={busy} onResolve={onResolveUsage} />)}
        </div>}
        {account && (
          <div className="rounded-lg bg-neutral-50 px-3 py-2 text-xs text-neutral-600">
            最近成功：{when(account.lastSuccessAt)} · 最近失败：{when(account.lastFailureAt)} · 额度来源：{account.quotaSource || "默认"}
            {account.cooldownUntil ? ` · 冷却到 ${when(account.cooldownUntil)}` : ""}
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-neutral-100 px-5 py-3">
        <Button
          variant="danger"
          icon={<Trash2 className="size-4" />}
          onClick={() => (confirmDelete ? void onDelete() : setConfirmDelete(true))}
          disabled={busy}
        >
          {confirmDelete ? "确认删除？" : "删除账户"}
        </Button>
        <div className="flex gap-2">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() =>
              onSave({
                name: form.name.trim(),
                priority: Number(form.priority) || 100,
                dailyBudgetUsd: form.daily.trim() ? Number(form.daily) : null,
                monthlyBudgetUsd: form.monthly.trim() ? Number(form.monthly) : null,
                quotaTotal: form.quotaTotal.trim() ? Number(form.quotaTotal) : null,
                maxConcurrency: Number(form.maxConcurrency) || 0,
                quotaGroup: form.quotaGroup.trim(),
                unitCostUsd: form.unitCostUsd.trim() ? Number(form.unitCostUsd) : null,
                allowedOperations: form.allowedOperations.split(/\n/).map((v) => v.trim()).filter(Boolean),
                notes: form.notes,
              })
            }
          >
            保存
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/* ───────────────────────── 3. 调度 ───────────────────────── */

function SchedulingView({ data, act, busy }: { data: Scheduling | null; act: (b: Record<string, unknown>, t?: string) => Promise<void>; busy: boolean }) {
  const [policy, setPolicy] = useState<Record<string, string>>({});
  if (!data) return <Skeleton className="h-64 w-full" />;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="业务步骤的主 / 备供应商" description="这两行来自环境变量，是业务原有路由。后台暂不覆盖，避免两套配置打架；切换请改 .env 后重启。" />
        <CardBody className="p-0">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-neutral-500">
              <tr className="border-b border-neutral-100">
                <th className="px-4 py-2 font-medium">步骤</th>
                <th className="px-3 py-2 font-medium">当前路由</th>
                <th className="px-4 py-2 font-medium">配置项</th>
              </tr>
            </thead>
            <tbody>
              {data.steps.map((s) => (
                <tr key={s.key} className="border-b border-neutral-50 last:border-0">
                  <td className="px-4 py-2.5 font-medium">{s.key}</td>
                  <td className="px-3 py-2.5 text-neutral-600">{s.text}</td>
                  <td className="px-4 py-2.5 font-mono text-xs text-neutral-500">{s.env}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="同供应商内部的账户调度策略" description="额度耗尽时永远先换同供应商的其它账户，全部不可用才走跨平台兜底。策略只决定「先试哪个账户」。" />
        <CardBody className="space-y-3">
          {data.providers.map((p) => {
            const cur = policy[p.providerId] ?? data.policies.find((x) => x.scope === "provider" && x.scopeKey === p.providerId)?.policy ?? "priority";
            return (
              <div key={p.providerId} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-100 px-3 py-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-sm font-medium text-neutral-900">
                    {p.label}
                    <Badge tone={p.active > 0 ? "green" : p.accounts > 0 ? "red" : "neutral"} dot>
                      {p.text}
                    </Badge>
                  </div>
                  <div className="text-xs text-neutral-500">可用账户 {p.active} / 共 {p.accounts}</div>
                </div>
                <div className="flex items-center gap-2">
                  <Select className="w-40" value={cur} onChange={(e) => setPolicy({ ...policy, [p.providerId]: e.target.value })}>
                    <option value="priority">优先级（默认）</option>
                    <option value="round_robin">轮询</option>
                    <option value="quota_first">额度优先</option>
                    <option value="cost_first">成本优先</option>
                    <option value="rotate">轮换</option>
                    <option value="manual">手动指定</option>
                  </Select>
                  <Button size="sm" loading={busy} onClick={() => act({ action: "policy.save", scope: "provider", scopeKey: p.providerId, policy: cur }, "调度策略已保存")}>
                    保存
                  </Button>
                </div>
              </div>
            );
          })}
        </CardBody>
      </Card>
      <p className="text-xs text-neutral-400">
        <Route className="mr-1 inline size-3.5" />
        降级规则：某家额度确认耗尽后，补邮箱会临时把另一家提到第一顺位（30 分钟后自动试探恢复），不会每轮重复打已耗尽的那家。
      </p>
    </div>
  );
}

/* ───────────────────────── 4. 额度与预算 ───────────────────────── */

function QuotaView({ data, act, busy }: { data: Quota | null; act: (b: Record<string, unknown>, t?: string) => Promise<void>; busy: boolean }) {
  if (!data) return <Skeleton className="h-64 w-full" />;
  const monthUsd = data.month.reduce((a, b) => a + b.usd, 0);
  const tavilyToday = data.today.find((r) => r.providerId === "tavily");
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="本月 API 花费" value={usd(monthUsd)} hint="账本累计（含 Apify 实际花费）" icon={<Coins className="size-4" />} />
        <Stat label="今日 Tavily credit" value={num(tavilyToday?.units ?? 0)} hint={usd(tavilyToday?.usd ?? 0)} icon={<Zap className="size-4" />} />
        <Stat label="今日调用次数" value={num(data.today.reduce((a, b) => a + b.calls, 0))} hint="所有供应商合计" icon={<Activity className="size-4" />} />
      </div>

      <Card>
        <CardHeader title="按供应商（今日 / 本月）" description="不同供应商的计量单位不同，横向不比较；美元可比。" />
        <CardBody className="p-0">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="text-left text-xs text-neutral-500">
              <tr className="border-b border-neutral-100">
                <th className="px-4 py-2 font-medium">供应商</th>
                <th className="px-3 py-2 text-right font-medium">今日用量</th>
                <th className="px-3 py-2 text-right font-medium">今日花费</th>
                <th className="px-3 py-2 text-right font-medium">本月用量</th>
                <th className="px-4 py-2 text-right font-medium">本月花费</th>
              </tr>
            </thead>
            <tbody>
              {[...new Set([...data.month, ...data.today].map((x) => x.providerId))].map((pid) => {
                const d = data.today.find((x) => x.providerId === pid);
                const m = data.month.find((x) => x.providerId === pid);
                return (
                  <tr key={pid} className="border-b border-neutral-50 last:border-0">
                    <td className="px-4 py-2.5 font-medium">{pid}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {num(d?.units ?? 0)} <span className="text-xs text-neutral-400">{d?.unit ?? m?.unit ?? ""}</span>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{usd(d?.usd ?? 0)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{num(m?.units ?? 0)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{usd(m?.usd ?? 0)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="账户级预算" description="日预算按自然日、月预算按自然月；超了该账户就不再被派活，但同供应商的其它账户照常。" />
        <CardBody className="p-0">
          {data.accounts.length === 0 ? (
            <EmptyState icon={<Coins />} title="还没有账户" description="先在「API 凭据」里添加 Key，才能设置账户级预算。" />
          ) : (
            <table className="w-full min-w-[760px] text-sm">
              <thead className="text-left text-xs text-neutral-500">
                <tr className="border-b border-neutral-100">
                  <th className="px-4 py-2 font-medium">账户</th>
                  <th className="px-3 py-2 font-medium">额度</th>
                  <th className="px-3 py-2 text-right font-medium">今日 / 日预算</th>
                  <th className="px-3 py-2 text-right font-medium">本月 / 月预算</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {data.accounts.map((a) => (
                  <tr key={a.id} className="border-b border-neutral-50 last:border-0">
                    <td className="px-4 py-2.5">
                      <div className="font-medium">{a.name}</div>
                      <div className="text-xs text-neutral-500">{a.providerId}</div>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-neutral-600">
                      {a.quotaTotal ? (
                        <>
                          {num(a.quotaUsed)} / {num(a.quotaTotal)} {a.quotaUnit}
                          <div className="mt-1 w-24">
                            <Progress value={Math.min(100, (a.quotaUsed / a.quotaTotal) * 100)} tone={a.quotaUsed / a.quotaTotal > 0.9 ? "red" : a.quotaUsed / a.quotaTotal > 0.8 ? "amber" : "teal"} />
                          </div>
                        </>
                      ) : (
                        "未设置"
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {usd(a.dayUsd)} / {a.dailyBudgetUsd == null ? "不限" : usd(a.dailyBudgetUsd)}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {usd(a.monthUsd)} / {a.monthlyBudgetUsd == null ? "不限" : usd(a.monthlyBudgetUsd)}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <Button size="xs" variant="ghost" loading={busy} onClick={() => act({ action: "account.resume", id: a.id }, "已恢复为可用")} disabled={a.status === "active"}>
                        {a.status === "active" ? "正常" : "恢复"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardBody>
      </Card>
    </div>
  );
}

/* ───────────────────────── 5. 监控 ───────────────────────── */

function MonitorView({ data }: { data: Monitor | null }) {
  if (!data) return <Skeleton className="h-64 w-full" />;
  const max = Math.max(1, ...data.timeline.map((t) => t.calls));
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={`近 ${data.hours} 小时调用`} value={num(data.success.total)} hint={`成功 ${data.success.ok} · 无结果 ${data.success.empty} · 失败 ${data.success.failed}`} icon={<Activity className="size-4" />} />
        <Stat label="成功率" value={pct(data.success.successRate)} hint="success / ok / empty 都算成功" icon={<Activity className="size-4" />} />
        <Stat label="平均响应" value={data.success.avgMs == null ? "—" : `${data.success.avgMs} ms`} hint={`P95 ${data.success.p95Ms ?? "—"} ms`} icon={<Activity className="size-4" />} />
        <Stat
          label="最近一分钟请求"
          value={String(data.perMinute.reduce((a, b) => a + b.calls, 0))}
          hint={data.perMinute.map((p) => `${p.providerId} ${p.calls}`).join(" · ") || "无"}
          icon={<Zap className="size-4" />}
        />
      </div>

      <Card>
        <CardHeader title="每小时调用量" description="柱高 = 调用次数，红色部分 = 失败。连续几个红柱通常是额度耗尽或密钥失效。" />
        <CardBody>
          {data.timeline.length === 0 ? (
            <EmptyState icon={<Activity />} title="这段时间没有调用" />
          ) : (
            <div className="flex h-32 items-end gap-1">
              {data.timeline.map((t) => (
                <div key={t.hour} className="group relative flex-1" title={`${t.hour}｜${t.calls} 次，失败 ${t.failed} 次，平均 ${t.avgMs}ms`}>
                  <div className="w-full rounded-t bg-teal-500/70" style={{ height: `${Math.max(2, (t.calls / max) * 100)}%` }}>
                    <div className="w-full rounded-t bg-red-500" style={{ height: `${(t.failed / Math.max(1, t.calls)) * 100}%` }} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="按供应商" />
          <CardBody className="p-0">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-neutral-500">
                <tr className="border-b border-neutral-100">
                  <th className="px-4 py-2 font-medium">供应商</th>
                  <th className="px-3 py-2 text-right font-medium">调用</th>
                  <th className="px-3 py-2 text-right font-medium">失败</th>
                  <th className="px-3 py-2 text-right font-medium">成功率</th>
                  <th className="px-4 py-2 text-right font-medium">平均耗时</th>
                </tr>
              </thead>
              <tbody>
                {data.byProvider.map((p) => (
                  <tr key={p.providerId} className="border-b border-neutral-50 last:border-0">
                    <td className="px-4 py-2 font-medium">{p.providerId}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.total}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-red-600">{p.failed || ""}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{pct(p.successRate)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{p.avgMs == null ? "—" : `${p.avgMs} ms`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="最近失败" description="错误分类决定处置：quota 要充值/等周期，rate_limit 稍后自愈，invalid_input 要改参数。" />
          <CardBody className="p-0">
            {data.recentFailures.length === 0 ? (
              <EmptyState icon={<AlertTriangle />} title="没有失败记录" />
            ) : (
              <ul className="divide-y divide-neutral-50">
                {data.recentFailures.map((f) => (
                  <li key={f.id} className="px-4 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-neutral-900">
                        {f.providerId} · {f.errorKind || f.status}
                      </span>
                      <span className="text-neutral-400">{when(f.createdAt)}</span>
                    </div>
                    <div className="mt-0.5 text-neutral-500">
                      {f.stepId || "—"} · HTTP {f.httpStatus || "—"} · {f.ms}ms
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}

/* ───────────────────────── 6. 获客成本 ───────────────────────── */

function CostView({ data, onQuery }: { data: Cost | null; onQuery: (qs: string) => Promise<void> }) {
  const [days, setDays] = useState("30");
  const [busy, setBusy] = useState(false);
  if (!data) return <Skeleton className="h-64 w-full" />;
  const items: { key: string; label: string; count: number; costPer: number | null; hint: string }[] = [
    { key: "cpqc", label: "CPQC 合格不重复 B2B 客户", count: data.metrics.cpqc.count, costPer: data.metrics.cpqc.costPer, hint: "背调判定合格、且同域名只算一次" },
    { key: "cpce", label: "CPCE 可联系邮箱", count: data.metrics.cpce.count, costPer: data.metrics.cpce.costPer, hint: "有邮箱且没有投递问题，按邮箱去重" },
    { key: "cpdm", label: "CPDM 有效决策人", count: data.metrics.cpdm.count, costPer: data.metrics.cpdm.costPer, hint: "有姓名 + 有可联系邮箱" },
  ];
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title="获客成本"
          description={`窗口 ${data.window.from.slice(0, 10)} ~ ${data.window.to.slice(0, 10)}（${data.window.days} 天）｜窗口内外部 API 花费 ${usd(data.spendUsd)}`}
          actions={
            <div className="flex items-center gap-2">
              <Select className="w-28" value={days} onChange={(e) => setDays(e.target.value)}>
                <option value="7">近 7 天</option>
                <option value="30">近 30 天</option>
                <option value="90">近 90 天</option>
              </Select>
              <Button
                size="sm"
                loading={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onQuery(`days=${days}`);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                查询
              </Button>
            </div>
          }
        />
        <CardBody>
          {data.note && (
            <Notice tone="warning" className="mb-3">
              {data.note}
            </Notice>
          )}
          <div className="grid gap-3 sm:grid-cols-3">
            {items.map((m) => (
              <div key={m.key} className="rounded-lg border border-neutral-100 px-4 py-3">
                <div className="text-xs font-medium text-neutral-500">{m.label}</div>
                <div className="mt-1.5 text-xl font-semibold tabular-nums text-neutral-900">{usd4(m.costPer)}</div>
                <div className="mt-1 text-xs text-neutral-500">
                  产出 {m.count} 个 · {m.hint}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-neutral-500">
            口径：分子是窗口内账本里的美元花费（Tavily credit 无官方单价时不计美元，只记 credit 数）；分母按「客户进入系统的时间」取窗口内的记录，同域名去重。
            分母为 0 时显示「暂无有效数据」，不显示 0 或无穷大。
          </p>
        </CardBody>
      </Card>
    </div>
  );
}

/* ───────────────────────── 7. 告警与日志 ───────────────────────── */

function AlertsView({
  data,
  logs,
  act,
  busy,
  onReload,
}: {
  data: Alerts | null;
  logs: Logs | null;
  act: (b: Record<string, unknown>, t?: string) => Promise<void>;
  busy: boolean;
  onReload: (status: string) => Promise<void>;
}) {
  const [sub, setSub] = useState<"alerts" | "logs">("alerts");
  if (!data) return <Skeleton className="h-64 w-full" />;
  return (
    <div className="space-y-4">
      <Tabs<"alerts" | "logs">
        value={sub}
        onChange={setSub}
        items={[
          { id: "alerts", label: "告警", count: data.open },
          { id: "logs", label: "调用日志" },
        ]}
      />
      {sub === "alerts" ? (
        <Card>
          <CardHeader
            title="未处理告警"
            description="同一问题只保留一条，重复发生累加次数；级别只升不降。新增可用账户后，该供应商的告警会自动解除。"
            actions={
              <div className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={() => void onReload("resolved")}>
                  看已处理
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void onReload("open")}>
                  看未处理
                </Button>
              </div>
            }
          />
          <CardBody className="p-0">
            {data.alerts.length === 0 ? (
              <EmptyState icon={<AlertTriangle />} title="没有告警" description="一切正常。额度、鉴权、并发、预算出问题时，会在这里出现并计入左侧导航角标。" />
            ) : (
              <ul className="divide-y divide-neutral-50">
                {data.alerts.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Badge tone={LEVEL_TONE[a.level] ?? "neutral"} dot>
                          {a.levelText}
                        </Badge>
                        <span className="text-sm font-medium text-neutral-900">{a.title}</span>
                        {a.occurrences > 1 && <span className="text-xs text-neutral-400">×{a.occurrences}</span>}
                      </div>
                      {a.detail && <p className="mt-1 max-w-2xl text-xs text-neutral-600">{a.detail}</p>}
                      <p className="mt-1 text-xs text-neutral-400">
                        {a.providerLabel || "全局"} · 首次 {when(a.firstSeenAt)} · 最近 {when(a.lastSeenAt)}
                        {a.status === "resolved" ? ` · 已处理 ${when(a.resolvedAt)}` : ""}
                      </p>
                    </div>
                    {a.status === "open" && (
                      <Button size="xs" variant="ghost" loading={busy} onClick={() => act({ action: "alert.resolve", dedupeKey: a.dedupeKey }, "告警已标记处理")}>
                        标记已处理
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      ) : (
        <Card>
          <CardHeader title="调用日志" description="每次外部请求一行，绝不包含密钥。status=empty 表示请求成功但对方没结果，不算故障。" />
          <CardBody className="p-0">
            {!logs || logs.logs.length === 0 ? (
              <EmptyState icon={<Activity />} title="还没有调用记录" description="托管跑起来之后，这里会记录每一次外部请求。" />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[900px] text-sm">
                  <thead className="text-left text-xs text-neutral-500">
                    <tr className="border-b border-neutral-100">
                      <th className="px-4 py-2 font-medium">时间</th>
                      <th className="px-3 py-2 font-medium">供应商</th>
                      <th className="px-3 py-2 font-medium">步骤</th>
                      <th className="px-3 py-2 font-medium">状态</th>
                      <th className="px-3 py-2 text-right font-medium">用量</th>
                      <th className="px-3 py-2 text-right font-medium">结果</th>
                      <th className="px-4 py-2 text-right font-medium">耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.logs.map((l) => (
                      <tr key={l.id} className="border-b border-neutral-50 last:border-0">
                        <td className="px-4 py-2 text-xs text-neutral-500">{when(l.createdAt)}</td>
                        <td className="px-3 py-2">{l.providerLabel}</td>
                        <td className="px-3 py-2 text-xs text-neutral-600">{l.stepId || "—"}</td>
                        <td className="px-3 py-2">
                          <Badge tone={l.status === "ok" ? "green" : l.status === "empty" ? "neutral" : l.errorKind === "quota" ? "red" : "amber"}>
                            {l.status === "ok" ? "成功" : l.status === "empty" ? "无结果" : `${l.status}${l.errorKind ? ` · ${l.errorKind}` : ""}`}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">{num(l.units)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{l.resultCount}</td>
                        <td className="px-4 py-2 text-right tabular-nums">{l.ms} ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>
      )}
    </div>
  );
}

function UnknownUsageReview({ request, busy, onResolve }: { request: Account["unknownRequests"][number]; busy: boolean; onResolve: (body: Record<string, unknown>) => Promise<void> }) {
  const [amount, setAmount] = useState("");
  const [usd, setUsd] = useState("");
  const [basis, setBasis] = useState("");
  return <div className="mt-3 space-y-2 border-t border-amber-200 pt-2">
    <p className="break-all">{request.operation} · 请求 {request.id} · 预占 {request.amount} {request.unit} / ${request.usd}</p>
    <Input value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={`实际用量（${request.unit}）；确认未扣费填 0`} inputMode="decimal" />
    <Input value={usd} onChange={(e) => setUsd(e.target.value)} placeholder="实际美元花费；确认无美元花费填 0" inputMode="decimal" />
    <Input value={basis} onChange={(e) => setBasis(e.target.value)} placeholder="核对依据：账单或运行记录及核对时间（至少8字）" />
    <Button disabled={busy || !amount.trim() || !usd.trim() || Number(amount) < 0 || Number(usd) < 0 || !Number.isFinite(Number(amount)) || !Number.isFinite(Number(usd)) || basis.trim().length < 8} onClick={() => void onResolve({ id: request.id, amount: Number(amount), usd: Number(usd), basis: basis.trim() })}>按核对结果结算</Button>
  </div>;
}
