"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Field, Modal, Notice, Select } from "../components/ui";
import {
  CUSTOMER_AUTO_MODE, CUSTOMER_RESEARCH_MODE, CUSTOMER_DIRECTORY_MODE, CUSTOMER_RESEARCH_MODE_LABEL,
  researchOutcomeLabel, type CustomerResearchMode,
} from "@/lib/customer-research-types";

type JobItem = { customerId: string; status: string; reason: string; mailId: string; researchOutcome: string };
type JobView = {
  id: string; status: string; researchMode: string; total: number; createdAt: string;
  counts: { pending: number; drafted: number; skipped: number; failed: number };
  items: JobItem[];
};

const POLL_MS = 3000;

/**
 * 批量起草（0119 起走服务端队列）。
 *
 * 这里只做三件事：建任务、看进度、点停止。推进由后台 worker 负责，
 * 所以**关掉这个窗口、切走页面、甚至关掉浏览器，任务都会继续跑**。
 * 以前是浏览器 for 循环逐家调接口，前端每家只等 16 秒就放弃，必须人工反复点「继续处理」。
 */
export default function BatchDraftDialog({ companyId, companyName, customers, onClose, onChanged }: {
  companyId: string; companyName: string; customers: { id: string; companyName: string }[];
  onClose: () => void; onChanged: () => void;
}) {
  const [researchMode, setResearchMode] = useState<CustomerResearchMode>(CUSTOMER_AUTO_MODE);
  const [job, setJob] = useState<JobView | null>(null);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const changed = useRef(false);

  const stopPolling = useCallback(() => {
    if (timer.current) { clearInterval(timer.current); timer.current = null; }
  }, []);

  const poll = useCallback(async (jobId: string) => {
    const r = await fetch(`/api/drafts/batch?jobId=${encodeURIComponent(jobId)}`, { cache: "no-store" });
    if (!r.ok) return;
    const d = await r.json() as { job: JobView | null };
    if (!d.job) return;
    setJob(d.job);
    if (d.job.status !== "running") {
      stopPolling();
      setStopping(false);
      if (!changed.current) { changed.current = true; onChanged(); }
    }
  }, [onChanged, stopPolling]);

  // 打开窗口先找回这家品牌下还没跑完的任务，避免用户以为丢了又建一次（会重复消耗）。
  useEffect(() => {
    let alive = true;
    void (async () => {
      const r = await fetch(`/api/drafts/batch?companyId=${encodeURIComponent(companyId)}`, { cache: "no-store" });
      if (!r.ok || !alive) return;
      const d = await r.json() as { job: JobView | null };
      if (alive && d.job) setJob(d.job);
    })();
    return () => { alive = false; };
  }, [companyId]);

  useEffect(() => {
    stopPolling();
    if (!job || job.status !== "running") return;
    timer.current = setInterval(() => { void poll(job.id); }, POLL_MS);
    return stopPolling;
  }, [job?.id, job?.status, poll, stopPolling]);

  async function start() {
    if (starting) return;
    setStarting(true); setError(""); setNotice("");
    try {
      const r = await fetch("/api/drafts/batch", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", companyId, customerIds: customers.map((c) => c.id), researchMode }),
      });
      const d = await r.json();
      if (!r.ok) { setError(d.error || "任务创建失败"); return; }
      if (!d.jobId) { setNotice(d.message || "这些客户都不需要起草"); return; }
      setJob(d.job as JobView);
      if (d.rejected) setNotice(`已跳过 ${d.rejected} 位：缺邮箱、已联系过、在禁止联系名单，或你标记为不是目标客户。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "网络断开，任务可能已创建，请稍后重开本窗口查看进度");
    } finally { setStarting(false); }
  }

  async function stop() {
    if (!job || stopping) return;
    setStopping(true);
    try {
      await fetch("/api/drafts/batch", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop", jobId: job.id }),
      });
      await poll(job.id);
    } finally { setStopping(false); }
  }

  const running = job?.status === "running";
  const total = job?.total ?? customers.length;
  const done = job ? job.counts.drafted + job.counts.skipped + job.counts.failed : 0;
  const nameOf = (customerId: string) =>
    customers.find((c) => c.id === customerId)?.companyName || `客户 ${customerId.slice(0, 8)}`;

  const statusText = (item: JobItem) => {
    if (item.researchOutcome) return researchOutcomeLabel(item.researchOutcome as never);
    if (item.status === "drafted") return "已起草";
    if (item.status === "skipped") return "已跳过";
    if (item.status === "failed") return "失败";
    return "等待处理";
  };

  return <Modal open size="lg" dismissible={!running} onClose={onClose} title="批量起草开发信"
    description={`发信品牌：${companyName}；已选 ${customers.length} 位客户${job ? `；本次任务共 ${total} 位` : ""}。`}
    footer={<>
      {running
        ? <Button disabled={stopping} onClick={() => void stop()}>{stopping ? "正在停止…" : "停止任务"}</Button>
        : <Button onClick={onClose}>关闭</Button>}
      {!running && <Button onClick={() => location.assign(`/emails?companyId=${encodeURIComponent(companyId)}`)}>去邮件中心</Button>}
      {!running && !job && <Button variant="primary" loading={starting} disabled={starting} onClick={() => void start()}>开始背调并起草</Button>}
      {!running && job && job.counts.pending > 0 && <Button variant="primary" loading={starting} disabled={starting} onClick={() => void start()}>继续处理剩余</Button>}
    </>}>
    <div className="space-y-4">
      <Field label="背调方式"><Select value={researchMode} disabled={running || Boolean(job)} onChange={e => setResearchMode(e.target.value as CustomerResearchMode)}>
        <option value={CUSTOMER_AUTO_MODE}>{CUSTOMER_RESEARCH_MODE_LABEL[CUSTOMER_AUTO_MODE]}</option>
        <option value={CUSTOMER_DIRECTORY_MODE}>{CUSTOMER_RESEARCH_MODE_LABEL[CUSTOMER_DIRECTORY_MODE]}</option>
        <option value={CUSTOMER_RESEARCH_MODE}>{CUSTOMER_RESEARCH_MODE_LABEL[CUSTOMER_RESEARCH_MODE]}</option>
      </Select></Field>
      {researchMode === CUSTOMER_AUTO_MODE ? <Notice tone="info">有官网的客户先读官网核对身份；没有官网的客户直接按名单资料起草，不抓官网、不调 Apify。展会、海关这类名单大多没有官网，用这个最快。</Notice>
        : researchMode === CUSTOMER_DIRECTORY_MODE ? <Notice tone="warning">不读官网、不调 Apify，直接按公司名、国家、产品起草。分数门槛降为 0，但竞争对手、禁止联系、重复、缺邮箱、邮箱无效仍会跳过。草稿只进待确认，发送前请自行核对。</Notice>
        : <Notice tone="warning">先用自建抓取器读取官网；没有官网、抓取失败或身份不明确时，用 Apify 定向补查。每家公司最多两轮搜索，平台单轮实测约 1 分钟，没有官网的客户会明显变慢。</Notice>}

      <p className="text-xs text-neutral-600">任务在服务器上推进：<strong>关掉本窗口、切走页面都不影响</strong>，回来重开这里就能接着看进度。所有信只保存为草稿，发送前仍需你确认。</p>

      <div role="status" aria-live="polite" className="space-y-2 text-sm text-neutral-700">
        <p>
          {!job ? "待开始"
            : running ? `正在处理（后台推进中），已完成 ${done} / ${total}`
            : job.status === "done" ? `本批已处理完，共 ${total} 位`
            : "已停止，可继续处理剩余客户"}
        </p>
        {job && <p>草稿 {job.counts.drafted}，跳过 {job.counts.skipped}，失败 {job.counts.failed}，处理中 {job.counts.pending}。</p>}
        {job && job.counts.pending > 0 && !running && <p className="text-xs">还有 {job.counts.pending} 位在处理中（平台搜索尚未返回），稍后重开本窗口查看，或点「继续处理剩余」。同一轮搜索不会重复付费。</p>}
      </div>

      {notice && <Notice tone="info">{notice}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}

      {job && job.items.length > 0 && <ul className="max-h-64 divide-y divide-neutral-100 overflow-y-auto text-xs">
        {job.items.map((item) => <li key={item.customerId} className="py-2">
          <span className="font-medium text-neutral-900">{nameOf(item.customerId)}</span>
          <p className="mt-1 text-neutral-600">{statusText(item)}{item.reason ? `：${item.reason}` : ""}</p>
        </li>)}
      </ul>}
    </div>
  </Modal>;
}
