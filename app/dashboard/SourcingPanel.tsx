"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Compass, Layers, Plus, Trash2, Wallet } from "lucide-react";
import { Badge, Button, Card, CardHeader, EmptyState, Field, Input, Notice, Progress, Select, Tabs, Textarea, cx, toneOf } from "../components/ui";
import RunDrawer from "./RunDrawer";
import { CONFIDENCE, RUN_CN, RUN_TONE, usd } from "./sourcing";

type Channel = {
  id: string; label: string; description: string; scenarios: string[]; needs: string[]; baseConfidence: string;
  tags: string[]; mode: string; sources: number; hasFallback: boolean; unitUsd: number | null; dynamic: boolean; optional: boolean;
};
type RunRow = {
  id: string; channel: string; channelLabel: string; actor: string; status: string; budgetUsd: number; estimatedUsd: number;
  actualUsd: number | null; committedUsd: number; itemCount: number; importedAdded: number; importedUpdated: number; error: string; createdAt: string; fallbackOf: string;
};
type MyActor = { id: string; actor: string; channel: string; channelLabel: string; label: string; note: string; unitUsd: number };
type Dash = {
  configured: boolean;
  limits: { perCallUsd: number; perDayUsd: number; maxConcurrent: number; creditsPerUsd: number; staleDays: number; minUsd?: number };
  usage: {
    used24h: number; running: number; last30dUsd: number; last30dEstimatedUsd: number; runs30d: number;
    byChannel: { channel: string; label: string; runs: number; usd: number; estimatedUsd: number; leads: number }[];
    daily: { day: string; usd: number }[];
  };
  channels: Channel[];
  userActors: MyActor[];
  runs: RunRow[];
};

const NEEDS_CN: Record<string, string> = { keywords: "关键词", location: "地区", urls: "官网", handles: "账号名", limit: "数量", country: "国家" };

/**
 * 线索渠道与成本（任务包 #5）：渠道目录、我的数据源、成本看板、运行记录（点开可追溯参数与原始数据）。
 * 采集本身由 AI 对话里的 run_channel / call_actor 发起。
 */
export default function SourcingPanel({ onImported, onLimits }: { onImported?: () => void; onLimits?: (staleDays: number) => void }) {
  const [d, setD] = useState<Dash | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"cost" | "catalog" | "runs">("cost");
  const [runId, setRunId] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [form, setForm] = useState({ actorId: "", channel: "custom", label: "", note: "", template: "" });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await fetch("/api/actors", { cache: "no-store" });
    if (!r.ok) return;
    const j = (await r.json()) as Dash;
    setD(j);
    onLimits?.(j.limits.staleDays);
  }, [onLimits]);
  useEffect(() => { void load(); }, [load]);

  async function addActor() {
    let inputTemplate: Record<string, unknown> | undefined;
    if (form.template.trim()) {
      try {
        inputTemplate = JSON.parse(form.template) as Record<string, unknown>;
      } catch {
        setMsg("输入模板不是合法 JSON");
        return;
      }
    }
    setBusy(true);
    const r = await fetch("/api/actors", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "add_actor", actorId: form.actorId.trim(), channel: form.channel, label: form.label || undefined, note: form.note || undefined, inputTemplate }),
    });
    const j = await r.json().catch(() => ({}));
    setBusy(false);
    setMsg(r.ok ? "已加入目录，AI 对话里可以直接使用" : j.error || "添加失败");
    if (r.ok) {
      setForm({ actorId: "", channel: "custom", label: "", note: "", template: "" });
      void load();
    }
  }

  async function removeActor(id: string) {
    if (!confirm("从目录移除这个数据源？历史运行记录会保留。")) return;
    const r = await fetch("/api/actors", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "remove_actor", id }) });
    if (r.ok) void load();
  }

  const u = d?.usage;
  const l = d?.limits;
  const pct = u && l ? (u.used24h / Math.max(0.01, l.perDayUsd)) * 100 : 0;
  const maxDay = Math.max(0.01, ...(u?.daily.map((x) => x.usd) ?? [0]));

  return (
    <Card>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="block w-full text-left">
        <CardHeader
          className={open ? "" : "border-b-0"}
          icon={<Compass />}
          title="线索渠道与成本"
          description="AI 对话里按渠道找客户的花费与记录；每次付费采集受单次 / 每日预算限制。"
          actions={
            <>
              {d && <Badge tone={d.configured ? "green" : "amber"} dot>{d.configured ? "采集服务已配置" : "采集服务未配置"}</Badge>}
              {u && l && <Badge tone={pct >= 90 ? "red" : pct >= 60 ? "amber" : "teal"}>24h {usd(u.used24h)} / {usd(l.perDayUsd)}</Badge>}
              <ChevronDown className={cx("size-4 text-neutral-400 transition-transform", open && "rotate-180")} aria-hidden />
            </>
          }
        />
      </button>
      {open && d && u && l && (
        <div className="space-y-4 p-4">
          <Tabs
            value={tab}
            onChange={setTab}
            items={[
              { id: "cost", label: "成本看板" },
              { id: "catalog", label: "渠道目录", count: d.channels.length + d.userActors.length },
              { id: "runs", label: "运行记录", count: d.runs.length },
            ]}
          />
          {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

          {tab === "cost" && (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-4">
                <Stat label="近 24 小时占用" value={usd(u.used24h)} hint={`上限 ${usd(l.perDayUsd)} · 运行中按预算上限计`}>
                  <Progress value={pct} tone={pct >= 90 ? "red" : pct >= 60 ? "amber" : "teal"} className="mt-2" />
                </Stat>
                <Stat label="近 30 天花费" value={usd(u.last30dUsd)} hint={`预估合计 ${usd(u.last30dEstimatedUsd)}`} />
                <Stat label="近 30 天运行" value={String(u.runs30d)} hint={`运行中 ${u.running} / 并发上限 ${l.maxConcurrent}`} />
                <Stat label="单次上限" value={usd(l.perCallUsd)} hint={`平台单次至少 ${usd(l.minUsd ?? 0.5)}，更低会自动提高到这个数。${l.creditsPerUsd ? `按 1 美元 = ${l.creditsPerUsd} 积分预扣` : "不额外扣积分"}`} />
              </div>
              {u.daily.length > 0 && (
                <div>
                  <h3 className="mb-2 text-xs font-medium text-neutral-500">每日花费（近 14 天有运行的日子）</h3>
                  <div className="flex h-24 items-end gap-1.5 rounded-lg border border-neutral-200 p-2">
                    {u.daily.map((x) => (
                      <div key={x.day} className="flex min-w-0 flex-1 flex-col items-center gap-1" title={`${x.day} · ${usd(x.usd)}`}>
                        <div className="w-full max-w-8 rounded-t bg-teal-500/80" style={{ height: `${Math.max(4, (x.usd / maxDay) * 64)}px` }} />
                        <span className="text-[10px] text-neutral-400 tabular-nums">{x.day.slice(5)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {u.byChannel.length > 0 ? (
                <table className="w-full text-xs">
                  <thead className="text-left text-neutral-500">
                    <tr><th className="py-1.5 font-medium">渠道</th><th className="font-medium">运行</th><th className="font-medium">花费</th><th className="font-medium">预估</th><th className="font-medium">新增线索</th><th className="font-medium">单条线索成本</th></tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 tabular-nums">
                    {u.byChannel.map((c) => (
                      <tr key={c.channel}>
                        <td className="py-1.5 font-medium text-neutral-800">{c.label}</td>
                        <td>{c.runs}</td>
                        <td>{usd(c.usd)}</td>
                        <td className="text-neutral-500">{usd(c.estimatedUsd)}</td>
                        <td>{c.leads}</td>
                        <td>{c.leads ? usd(c.usd / c.leads) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <EmptyState icon={<Wallet />} title="还没有采集花费" description="在 AI 对话里开启深度模式，让 AI 帮你按渠道找客户。" className="py-6" />
              )}
            </div>
          )}

          {tab === "catalog" && (
            <div className="space-y-4">
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {d.channels.map((c) => (
                  <div key={c.id} className="rounded-lg border border-neutral-200 bg-neutral-50/60 p-3 text-xs">
                    <div className="flex items-center gap-2">
                      <p className="min-w-0 flex-1 truncate text-sm font-medium text-neutral-900">{c.label}</p>
                      {c.optional && <Badge>可选</Badge>}
                      {c.dynamic ? <Badge tone="violet">动态发现</Badge> : <Badge tone="teal">{c.hasFallback ? "默认 + 备用" : "默认"}</Badge>}
                    </div>
                    <p className="mt-1 text-neutral-600">{c.description}</p>
                    <p className="mt-2 text-neutral-500">适用：{c.scenarios.join("；")}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {c.needs.map((n) => <Badge key={n}>{NEEDS_CN[n] ?? n}</Badge>)}
                      <Badge tone={CONFIDENCE[c.baseConfidence]?.tone ?? "neutral"}>基础{CONFIDENCE[c.baseConfidence]?.label ?? ""}</Badge>
                      {c.tags.map((t) => <Badge key={t} tone="sky">{t}</Badge>)}
                      <span className="ml-auto text-neutral-500 tabular-nums">{c.unitUsd != null ? `约 ${usd(c.unitUsd)}/条` : "单价以数据源为准"}</span>
                    </div>
                    {c.mode === "evidence" && <p className="mt-1 text-[11px] text-neutral-400">只给已有客户补充证据，不新建客户</p>}
                  </div>
                ))}
              </div>

              <div className="rounded-lg border border-neutral-200 p-3">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold text-neutral-700"><Layers className="size-3.5" aria-hidden />我的数据源</h3>
                {d.userActors.length > 0 ? (
                  <ul className="mt-2 divide-y divide-neutral-100">
                    {d.userActors.map((a) => (
                      <li key={a.id} className="flex items-center gap-2 py-2 text-xs">
                        <Badge tone="violet">{a.channelLabel}</Badge>
                        <span className="min-w-0 flex-1 truncate"><span className="font-medium text-neutral-900">{a.label}</span> <span className="font-mono text-neutral-500">{a.actor}</span></span>
                        <Button size="xs" variant="ghost" iconOnly icon={<Trash2 className="size-3.5" />} aria-label="移除" onClick={() => removeActor(a.id)} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1 text-xs text-neutral-500">填入你验证过的数据源 id（形如 作者/名称），AI 找客户时会优先考虑。</p>
                )}
                <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_9rem_1fr]">
                  <Input value={form.actorId} onChange={(e) => setForm({ ...form, actorId: e.target.value })} placeholder="作者/名称" aria-label="数据源 id" className="h-8 font-mono text-xs" />
                  <Select value={form.channel} onChange={(e) => setForm({ ...form, channel: e.target.value })} aria-label="归属渠道" className="h-8 text-xs">
                    <option value="custom">自选数据源</option>
                    {d.channels.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                  </Select>
                  <Input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="备注名（可选）" aria-label="备注名" className="h-8 text-xs" />
                </div>
                <Field label={<span className="text-[11px] text-neutral-500">默认输入模板（JSON，可选）：AI 调用时作为默认值</span>} className="mt-2">
                  <Textarea rows={2} value={form.template} onChange={(e) => setForm({ ...form, template: e.target.value })} placeholder='{"maxItems": 20}' className="font-mono text-xs" />
                </Field>
                <div className="mt-2 flex justify-end">
                  <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} loading={busy} disabled={!form.actorId.trim()} onClick={addActor}>加入目录</Button>
                </div>
              </div>
            </div>
          )}

          {tab === "runs" && (
            d.runs.length === 0 ? (
              <EmptyState icon={<Compass />} title="还没有采集运行" description="AI 发起的每次采集都会记录在这里：参数、花费、原始数据和产出的线索。" className="py-6" />
            ) : (
              <ul className="divide-y divide-neutral-100 rounded-lg border border-neutral-200">
                {d.runs.map((r) => (
                  <li key={r.id}>
                    <button type="button" onClick={() => setRunId(r.id)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-neutral-50">
                      <Badge>{r.channelLabel}</Badge>
                      <Badge tone={RUN_TONE[r.status] ?? "neutral"} dot>{RUN_CN[r.status] ?? r.status}</Badge>
                      <span className="hidden min-w-0 max-w-56 truncate font-mono text-neutral-500 md:inline">{r.actor}</span>
                      <span className="text-neutral-500 tabular-nums">新增 {r.importedAdded} · 更新 {r.importedUpdated}</span>
                      <span className="ml-auto text-neutral-500 tabular-nums" title={`预估 ${usd(r.estimatedUsd)} · 上限 ${usd(r.budgetUsd)}`}>{r.actualUsd == null ? `≤ ${usd(r.budgetUsd)}` : usd(r.actualUsd)}</span>
                      <span className="hidden text-neutral-400 tabular-nums sm:inline">{new Date(r.createdAt).toLocaleString("zh-CN")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )
          )}
        </div>
      )}
      <RunDrawer runId={runId} onClose={() => setRunId(null)} onChanged={() => { void load(); onImported?.(); }} />
    </Card>
  );
}

function Stat({ label, value, hint, children }: { label: string; value: string; hint?: string; children?: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-neutral-200 p-3">
      <p className="text-[11px] text-neutral-500">{label}</p>
      <p className="mt-0.5 text-lg font-semibold text-neutral-900 tabular-nums">{value}</p>
      {hint && <p className="text-[11px] text-neutral-400">{hint}</p>}
      {children}
    </div>
  );
}
