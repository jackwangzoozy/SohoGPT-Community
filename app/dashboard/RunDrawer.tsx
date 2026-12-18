"use client";

import { useCallback, useEffect, useState } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { Badge, Button, Drawer, EmptyState, Notice, Skeleton, toneOf } from "../components/ui";
import { CONFIDENCE, RUN_CN, RUN_TONE, usd } from "./sourcing";

type Detail = {
  run: {
    id: string; channelLabel: string; actor: string; origin: string; status: string;
    budgetUsd: number; estimatedUsd: number; actualUsd: number | null; committedUsd: number;
    itemCount: number; importedAdded: number; importedUpdated: number; error: string; fallbackOf: string;
    createdAt: string; finishedAt: string | null; input: unknown; params: unknown; rawSample: unknown; rawTruncated: boolean;
  };
  leads: { customerId: string; companyName: string; website: string; email: string; confidence: string; sourceUrl: string }[];
};

const pretty = (v: unknown) => JSON.stringify(v ?? null, null, 2);

/** 一次采集运行的追溯：哪个数据源、什么参数、花了多少、原始返回、产出了哪些线索 */
export default function RunDrawer({ runId, onClose, onChanged }: { runId: string | null; onClose: () => void; onChanged?: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (id: string, refresh = false) => {
    setBusy(refresh);
    const r = await fetch(`/api/actors/runs/${id}`, { method: refresh ? "POST" : "GET", cache: "no-store" });
    const j = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) {
      setMsg(j.error || "加载失败");
      return;
    }
    setD(j as Detail);
    if (refresh) {
      setMsg(j.error ? j.error : "已刷新");
      onChanged?.();
    }
  }, [onChanged]);

  useEffect(() => {
    setD(null);
    setMsg("");
    if (runId) void load(runId);
  }, [runId, load]);

  const r = d?.run;
  const params = r?.params && typeof r.params === "object" && Object.keys(r.params as object).length ? r.params : null;
  const sample = Array.isArray(r?.rawSample) ? (r.rawSample as unknown[]) : [];

  return (
    <Drawer
      open={runId !== null}
      onClose={onClose}
      label="采集运行详情"
      width="max-w-2xl"
      title={r ? `${r.channelLabel} · 采集运行` : "采集运行"}
      meta={r ? <Badge tone={RUN_TONE[r.status] ?? "neutral"} dot>{RUN_CN[r.status] ?? r.status}</Badge> : undefined}
      footer={
        <>
          <Button size="sm" icon={<RefreshCw className="size-3.5" />} loading={busy} disabled={!r} onClick={() => runId && load(runId, true)}>
            刷新状态
          </Button>
          <span className="flex-1" />
          <Button size="sm" onClick={onClose}>关闭</Button>
        </>
      }
    >
      <div className="space-y-5 px-5 py-4 text-sm">
        {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}
        {!r ? (
          <div className="space-y-3"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-24 w-full" /></div>
        ) : (
          <>
            <section className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border border-neutral-200 bg-neutral-50/60 p-4 sm:grid-cols-3">
              {([
                ["数据源", r.actor],
                ["发起", r.origin === "chat" ? "AI 对话" : "手动"],
                ["运行 ID", r.id],
                ["预算上限", usd(r.budgetUsd)],
                ["预估", usd(r.estimatedUsd)],
                ["实际", r.actualUsd == null ? "运行中/未知" : usd(r.actualUsd)],
                ["原始结果", `${r.itemCount} 条`],
                ["新增 / 更新", `${r.importedAdded} / ${r.importedUpdated}`],
                ["时间", new Date(r.createdAt).toLocaleString("zh-CN")],
              ] as const).map(([k, v]) => (
                <div key={k} className="min-w-0">
                  <p className="text-[11px] text-neutral-500">{k}</p>
                  <p className="mt-0.5 truncate font-medium text-neutral-900 tabular-nums" title={v}>{v}</p>
                </div>
              ))}
            </section>
            {r.error && <Notice tone={r.status === "SUCCEEDED" ? "info" : "warning"}>{r.error}</Notice>}
            {r.fallbackOf && <p className="text-xs text-neutral-500">这是运行 <span className="font-mono">{r.fallbackOf.slice(0, 8)}</span> 失败后自动换用的备用数据源。</p>}

            {params != null && (
              <section>
                <h3 className="mb-1.5 text-xs font-semibold text-neutral-700">渠道参数</h3>
                <pre className="max-h-40 overflow-auto rounded-lg bg-neutral-50 p-3 font-mono text-xs text-neutral-700">{pretty(params)}</pre>
              </section>
            )}
            <section>
              <h3 className="mb-1.5 text-xs font-semibold text-neutral-700">提交给数据源的参数</h3>
              <pre className="max-h-56 overflow-auto rounded-lg bg-neutral-50 p-3 font-mono text-xs text-neutral-700">{pretty(r.input)}</pre>
            </section>

            <section>
              <h3 className="mb-2 text-xs font-semibold text-neutral-700">产出的线索 <span className="font-normal text-neutral-400">{d.leads.length}</span></h3>
              {d.leads.length === 0 ? (
                <p className="text-xs text-neutral-500">这次运行没有产出线索{r.itemCount ? "（结果里没有可用的公司/联系方式，或都已在客户库中且无新信息）" : ""}。</p>
              ) : (
                <ul className="divide-y divide-neutral-100 rounded-lg border border-neutral-200">
                  {d.leads.map((l) => (
                    <li key={`${l.customerId}-${l.sourceUrl}`} className="flex items-center gap-2 px-3 py-2 text-xs">
                      <Badge tone={CONFIDENCE[l.confidence]?.tone ?? "neutral"}>{CONFIDENCE[l.confidence]?.label ?? l.confidence}</Badge>
                      <span className="min-w-0 flex-1 truncate font-medium text-neutral-900">{l.companyName}</span>
                      <span className="hidden min-w-0 max-w-48 truncate text-neutral-500 sm:inline">{l.email || l.website}</span>
                      {l.sourceUrl && (
                        <a href={l.sourceUrl} target="_blank" rel="noreferrer noopener" className="text-neutral-400 hover:text-teal-700" title="打开原始来源">
                          <ExternalLink className="size-3.5" aria-label="原始来源" />
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h3 className="mb-1.5 text-xs font-semibold text-neutral-700">
                原始数据快照 <span className="font-normal text-neutral-400">{sample.length} 条{r.rawTruncated ? "（已截断，仅保留前若干条）" : ""}</span>
              </h3>
              {sample.length === 0 ? (
                <EmptyState title="没有原始数据" description="运行未结束、未返回结果，或启动失败。" className="py-6" />
              ) : (
                <details className="rounded-lg border border-neutral-200">
                  <summary className="cursor-pointer px-3 py-2 text-xs text-neutral-600">展开查看（用于复现与审计）</summary>
                  <pre className="max-h-80 overflow-auto border-t border-neutral-100 bg-neutral-50 p-3 font-mono text-[11px] text-neutral-600">{pretty(sample)}</pre>
                </details>
              )}
            </section>
          </>
        )}
      </div>
    </Drawer>
  );
}
