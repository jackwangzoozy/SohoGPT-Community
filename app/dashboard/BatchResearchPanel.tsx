"use client";
/**
 * 批量背调面板（0125，前端）。
 * 合同：/api/customers/research-batch（POST action=preview|create|stop；GET ?jobId=|?companyId=）。
 * 只渲染服务端 job.summary/items；背调完成后由后端自动起草，不排期、不发送、不做前端统计。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../components/ui";
import type { ResearchItemStatus, ResearchJobStatus, ResearchSummary } from "@/lib/customer-batch-research-types";


export type ResearchItem = {
  customerId: string; companyName: string; status: ResearchItemStatus;
  reason?: string; summary?: string; evidenceSources?: string[]; cutpoint?: string; emailId?: string;
};
export type ResearchJob = { id: string; companyId: string; status: ResearchJobStatus; total: number; summary: ResearchSummary; items: ResearchItem[]; draftOptIn?: boolean };
export type ResearchPreview = {
  selected: number; eligible: number; reusable: number; skipped: number; insufficient?: number;
  items: { customerId: string; companyName: string; status: "pending" | "reused" | "insufficient" | "skipped"; reason?: string }[];
};

export const MAX_SELECTED = 50;

/** GET 查询串：companyId 必有，jobId 可选（后端契约） */
export function buildGetQuery(companyId: string, jobId?: string): string {
  const q = new URLSearchParams({ companyId });
  if (jobId) q.set("jobId", jobId);
  return q.toString();
}

/** 入口资格：只按数量/品牌判断；客户级资格以服务器 preview 为准 */
export function startBlockedReason(companyId: string, count: number): string {
  if (!companyId) return "请先选择品牌";
  if (count === 0) return "请先勾选导入的新线索";
  if (count > MAX_SELECTED) return `本批 ${count} 家超出上限，请减少到 ${MAX_SELECTED} 家以内`;
  return "";
}
/** 恢复条件：running 或 stopping 都要继续轮询；其它状态只读 */
export const resumable = (s: ResearchJobStatus) => s === "running" || s === "stopping";
/** stop 后 stopping 仍在处理，不能显示“已取消” */
export const stopBusy = (s: ResearchJobStatus) => s === "stopping";

const LABEL: Record<ResearchItemStatus, string> = {
  pending: "等待开始", running: "研究中", waiting: "等待额度", researched: "研究成功待起草", drafting: "正在写信",
  drafted: "已保存草稿", succeeded: "研究成功", reused: "复用已有缓存", insufficient: "证据不足",
  failed: "失败", held: "挂起待人工", skipped: "跳过", unknown: "结果未知", cancelled: "已取消",
};
const TONE: Record<ResearchItemStatus, string> = {
  pending: "text-neutral-500", running: "text-sky-700", waiting: "text-amber-700", researched: "text-sky-800",
  drafting: "text-sky-700", drafted: "text-emerald-700", succeeded: "text-emerald-700", reused: "text-emerald-700",
  insufficient: "text-neutral-600", failed: "text-red-700", held: "text-amber-800", skipped: "text-neutral-500",
  unknown: "text-amber-800", cancelled: "text-neutral-500",
};
export const labelOf = (k: ResearchItemStatus, autoDraft = true) => (k === "researched" && !autoDraft ? "研究成功" : LABEL[k]);
const toneOfStatus = (k: ResearchItemStatus) => TONE[k];


export default function BatchResearchPanel(props: {
  companyId: string;
  companyName: string;
  customers: { id: string; companyName: string }[];
  onClose: () => void;
}) {
  const [job, setJob] = useState<ResearchJob | null>(null);
  const [preview, setPreview] = useState<ResearchPreview | null>(null);
  const [busy, setBusy] = useState<"" | "preview" | "create" | "stop">("");
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const alive = useRef(true);
  const generation = useRef(0);
  const selectionKey = props.customers.map((c) => c.id).join(",");

  const ids = props.customers.map((c) => c.id);
  const blocked = startBlockedReason(props.companyId, ids.length);

  const stopPolling = useCallback(() => { if (timer.current) { clearInterval(timer.current); timer.current = null; } }, []);
  useEffect(() => { alive.current = true; return () => { alive.current = false; stopPolling(); }; }, [stopPolling]);

  const get = useCallback(async (jobId?: string) => {
    // 后端 GET 始终要求 companyId；jobId 可选
    const gen = generation.current;
    const r = await fetch(`/api/customers/research-batch?${buildGetQuery(props.companyId, jobId)}`, { cache: "no-store" });
    if (!r.ok) throw new Error("读取任务失败");
    const data = (await r.json()) as { job: ResearchJob | null };
    if (!alive.current || gen !== generation.current) return null;
    if (data.job) setJob(data.job);
    if (data.job && !resumable(data.job.status)) stopPolling();
    return data.job;
  }, [props.companyId, stopPolling]);

  const poll = useCallback((id: string) => {
    const gen = generation.current;
    stopPolling();
    timer.current = setInterval(() => {
      get(id).catch(() => { if (alive.current && generation.current === gen) setError("任务可能仍在后台进行，可点「重新读取进度」"); });
    }, 3000);
  }, [get, stopPolling]);

  // 品牌变化：作废旧任务视图（不同品牌的任务不能混显）
  useEffect(() => {
    generation.current += 1;
    stopPolling();
    setJob(null); setPreview(null); setError(""); setBusy(""); setOpen(null);
  }, [props.companyId, stopPolling]);

  // 选择变化：只作废 preview 与该批的临时状态；已启动的任务仍归后台，继续监视但不冒充本次选择
  useEffect(() => {
    generation.current += 1;
    setPreview(null); setError(""); setBusy(""); setOpen(null);
  }, [selectionKey]);

  // 选择变化后若仍有进行中的任务，继续轮询（不重新发起任何请求）
  useEffect(() => {
    if (job && resumable(job.status)) poll(job.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionKey]);

  useEffect(() => {
    if (!props.companyId) return;
    let cancelled = false;
    (async () => {
      try {
        const found = await get();
        if (!cancelled && found && resumable(found.status)) poll(found.id);
      } catch { if (!cancelled) setError("暂时无法读取历史任务，可稍后重试"); }
    })();
    return () => { cancelled = true; };
  }, [props.companyId, get, poll]);



  const post = async (body: Record<string, unknown>) => {
    const r = await fetch("/api/customers/research-batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await r.json().catch(() => ({}))) as { job?: ResearchJob | null; preview?: ResearchPreview; error?: string };
    if (!r.ok) throw new Error(data.error || "服务暂时不可用，请稍后重试");
    return data;
  };

  const runPreview = async () => {
    if (blocked || busy) return;
    setBusy("preview"); setError("");
    const gen = generation.current;
    try {
      const data = await post({ action: "preview", companyId: props.companyId, customerIds: ids, draftOptIn: true });
      if (alive.current && gen === generation.current) setPreview(data.preview ?? null);
    } catch (e) { if (alive.current && gen === generation.current) setError((e as Error).message); }
    finally { if (alive.current && gen === generation.current) setBusy(""); }
  };

  const start = async () => {
    if (blocked || busy || !preview || preview.eligible + preview.reusable === 0) return;
    setBusy("create"); setError("");
    const gen = generation.current;
    try {
      const data = await post({ action: "create", companyId: props.companyId, customerIds: ids, draftOptIn: true });
      if (data.job && alive.current && gen === generation.current) { setJob(data.job); if (resumable(data.job.status)) poll(data.job.id); }
    } catch (e) { if (alive.current && gen === generation.current) setError((e as Error).message); }
    finally { if (alive.current && gen === generation.current) setBusy(""); }
  };

  const stop = async () => {
    if (!job || busy !== "" || job.status !== "running") return;
    setBusy("stop");
    const gen = generation.current;
    try {
      const data = await post({ action: "stop", companyId: props.companyId, jobId: job.id });
      if (data.job && alive.current && gen === generation.current) { setJob(data.job); if (resumable(data.job.status)) poll(data.job.id); else stopPolling(); }
    } catch (e) { if (alive.current && gen === generation.current) setError((e as Error).message); }
    finally { if (alive.current && gen === generation.current) setBusy(""); }
  };

  const refresh = async () => {
    setError("");
    const gen = generation.current;
    try {
      const j = await get(job?.id);
      if (j && gen === generation.current && resumable(j.status)) poll(j.id);
    } catch { if (generation.current === gen) setError("重新读取失败，任务可能仍在后台进行，可稍后再试"); }
  };

  return (
    <section aria-label="批量背调" className="mt-2 rounded-lg border border-neutral-200 bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-medium">批量背调 · {props.companyName || "未选择品牌"}</div>
          <p className="mt-1 text-xs text-neutral-600">
            已选 {ids.length} 家（本批上限 {MAX_SELECTED}）· 仅所选客户；背调完成后自动生成草稿，不排期、不发送
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={props.onClose}>关闭</Button>
      </div>

      {blocked && <p className="mt-2 text-xs text-amber-700">{blocked}</p>}

      {!job && (
        <div className="mt-3 space-y-3">
          <p className="text-xs text-neutral-600">
            先预览会显示可执行、可复用缓存和被跳过的客户及原因；预览不调用 Tavily、不写库。确认后再点「开始背调」，仅对所选客户研究并自动生成草稿。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={runPreview} disabled={Boolean(blocked) || busy !== ""} loading={busy === "preview"}>预览范围</Button>
            <Button size="sm" variant="primary" onClick={start} disabled={Boolean(blocked) || busy !== "" || !preview || preview.eligible + preview.reusable === 0} loading={busy === "create"}>开始背调</Button>
          </div>
          {preview && (
            <div className="rounded-md bg-neutral-50 p-2 text-xs">
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                <span>所选 {preview.selected}</span>
                <span className="text-emerald-700">可执行 {preview.eligible}</span>
                <span className="text-emerald-700">复用缓存 {preview.reusable}</span>
                <span className="text-neutral-600">跳过 {preview.skipped}</span>
                <span className="text-neutral-600">不足缓存 {preview.insufficient ?? 0}</span>
              </div>
              <ul className="mt-1 space-y-1">
                {preview.items.filter((i) => i.status !== "pending").map((i) => (
                  <li key={i.customerId} className={i.status === "skipped" ? "text-neutral-500" : i.status === "insufficient" ? "text-neutral-600" : i.status === "reused" ? "text-emerald-700" : "text-sky-700"}>
                    {i.companyName}：{i.status === "skipped" ? "跳过" : i.status === "reused" ? "复用缓存" : i.status === "insufficient" ? "证据不足" : "待研究"}
                    {i.reason ? `（${i.reason}）` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="mt-2 text-xs text-red-700" role="alert">
          {error}
          <button type="button" className="ml-2 underline" onClick={refresh}>重新读取进度</button>
        </div>
      )}

      {job && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-neutral-700">{job.draftOptIn === false ? "仅研究（历史任务）" : "背调 + 自动草稿"}</span>
            <span className="font-medium">
              任务状态：{job.status === "running" ? "进行中" : job.status === "stopping" ? "正在停止（在途请求可能仍在处理）" : job.status === "done" ? "已结束" : "已停止"}
            </span>
            <Button size="sm" variant="ghost" onClick={stop} disabled={job.status !== "running" || busy !== ""} loading={busy === "stop"}>停止</Button>
            {!resumable(job.status) && (
              <>
                <Button size="sm" variant="ghost" onClick={refresh}>刷新</Button>
                <Button size="sm" variant="secondary" onClick={() => { setJob(null); setPreview(null); setError(""); }}>为所选客户开始新背调</Button>
              </>
            )}
            {!resumable(job.status) && <Button size="sm" variant="ghost" onClick={refresh}>刷新</Button>}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {(Object.keys(job.summary) as ResearchItemStatus[]).filter((k) => !["total", "completed", "runnable"].includes(k) && job.summary[k] > 0).map((k) => <span key={k} className={toneOfStatus(k)}>{labelOf(k, job.draftOptIn !== false)} {job.summary[k]}</span>)}
            <span className="text-neutral-500">共 {job.summary.total}</span>
          </div>
          <ul className="mt-2 max-h-80 divide-y divide-neutral-100 overflow-y-auto">
            {job.items.map((it) => (
              <li key={it.customerId} className="py-2">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="min-w-0 break-words font-medium">{it.companyName}</span>
                  <span className={`text-xs ${toneOfStatus(it.status)}`}>{labelOf(it.status, job.draftOptIn !== false)}</span>
                  {it.reason && <span className="text-xs text-neutral-600">{it.reason}</span>}
                  {it.emailId && (
                    <a href={`/emails?companyId=${encodeURIComponent(job.companyId)}&emailId=${encodeURIComponent(it.emailId)}`}
                      className="text-xs text-sky-700 underline">查看草稿</a>
                  )}
                  {(it.summary || it.evidenceSources?.length) && (
                    <button type="button" className="text-xs text-sky-700 underline"
                      aria-expanded={open === it.customerId} onClick={() => setOpen(open === it.customerId ? null : it.customerId)}>
                      {open === it.customerId ? "收起" : "摘要与来源"}
                    </button>
                  )}
                </div>
                {open === it.customerId && (
                  <div className="mt-1 space-y-1 text-xs text-neutral-700">
                    {it.summary && <p className="break-words">{it.summary}</p>}
                    {it.cutpoint && <p>切入点：{it.cutpoint}</p>}
                    {it.evidenceSources?.map((u) => (
                      <a key={u} href={u} target="_blank" rel="noreferrer noopener" className="block truncate text-sky-700 underline">{u}</a>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
          {resumable(job.status) && job.summary.pending + job.summary.running > 0 && (
            <p className="mt-2 text-xs text-neutral-600">处理中不代表完成；有客户等待额度时可稍后继续，关闭面板不会丢任务。</p>
          )}
        </div>
      )}
    </section>
  );
}
