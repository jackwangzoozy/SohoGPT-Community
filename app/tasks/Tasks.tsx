"use client";

import { useCallback, useEffect, useState } from "react";
import { CalendarClock, Clock, Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { COUNTRY_HOURS_LABEL } from "@/lib/schedule";
import { readCache, writeCache } from "../components/client-cache";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  RUN_STATUS,
  Select,
  Skeleton,
  TASK_STATUS,
  Textarea,
  statusOf,
  toneOf,
} from "../components/ui";

type Task = {
  id: string;
  preset: string;
  title: string;
  description: string;
  prompt: string;
  scheduleLabel: string;
  scheduledTime: string;
  timezone: string;
  status: string;
  runAt: string;
  createdAt: string;
  scoreThreshold?: number;
};

type Run = {
  id: string;
  taskId: string;
  slot: string;
  status: string;
  attempt: number;
  startedAt: string;
  finishedAt: string | null;
  error: string;
  summary: string;
};

type Preset = {
  id: string;
  title: string;
  description: string;
  prompt: string;
  scheduleLabel: string;
  scheduledTime: string;
  timezone: string;
};

const LABELS = ["每天", "工作日", "每周一", "每周二", "每周三", "每周四", "每周五", "每周六", "每周日", "每周", "一次"];
const ZONES = ["Asia/Shanghai", "Asia/Tokyo", "Asia/Singapore", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Australia/Sydney"];

function scheduleLine(p: { scheduleLabel: string; scheduledTime: string; timezone: string }) {
  if (p.scheduleLabel === COUNTRY_HOURS_LABEL) return "按各目标国家当地工作时间";
  return `${p.scheduleLabel} ${p.scheduledTime} · ${p.timezone}`;
}

const emptyForm = {
  preset: "",
  title: "",
  description: "",
  prompt: "",
  scheduleLabel: "每天",
  scheduledTime: "09:00",
  timezone: "Asia/Shanghai",
  scoreThreshold: 70,
};

export default function Tasks() {
  // 切回自动任务页时先用上次的数据渲染（见 components/client-cache.ts）
  const cachedTasks = readCache<{ tasks: Task[]; runs: Run[]; presets: Preset[] }>("tasks");
  const [tasks, setTasks] = useState<Task[]>(cachedTasks?.tasks ?? []);
  const [runs, setRuns] = useState<Run[]>(cachedTasks?.runs ?? []);
  const [presets, setPresets] = useState<Preset[]>(cachedTasks?.presets ?? []);
  const [loaded, setLoaded] = useState(Boolean(cachedTasks));
  const [msg, setMsg] = useState("");
  const [form, setForm] = useState(emptyForm);
  const [editing, setEditing] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [formErr, setFormErr] = useState("");
  const [userZone, setUserZone] = useState("Asia/Shanghai");
  const [manualClock, setManualClock] = useState(true);

  const load = useCallback(async () => {
    const r = await fetch("/api/scheduled-tasks", { cache: "no-store" });
    if (r.ok) {
      const d = await r.json();
      const payload = {
        tasks: (d.tasks ?? []) as Task[],
        runs: (d.runs ?? []) as Run[],
        presets: (d.presets ?? []) as Preset[],
      };
      setTasks(payload.tasks);
      setRuns(payload.runs);
      setPresets(payload.presets);
      writeCache("tasks", payload);
    }
    setLoaded(true);
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    fetch("/api/settings", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { if (typeof d.timezone === "string" && d.timezone) setUserZone(d.timezone); })
      .catch(() => {});
  }, []);

  function openCreate(preset?: Preset) {
    setFormErr("");
    setEditing(null);
    const countryHours = preset?.scheduleLabel === COUNTRY_HOURS_LABEL;
    setManualClock(!countryHours);
    setForm(preset
      ? {
          ...emptyForm,
          ...preset,
          preset: preset.id,
          scheduledTime: countryHours ? "" : preset.scheduledTime,
          timezone: countryHours ? preset.timezone : (userZone || preset.timezone),
        }
      : { ...emptyForm, timezone: userZone });
    setOpen(true);
  }

  function openEdit(t: Task) {
    setFormErr("");
    setEditing(t.id);
    const countryHours = t.scheduleLabel === COUNTRY_HOURS_LABEL;
    setManualClock(!countryHours);
    setForm({
      preset: t.preset,
      title: t.title,
      description: t.description,
      prompt: t.prompt,
      scheduleLabel: t.scheduleLabel,
      scheduledTime: countryHours ? "" : t.scheduledTime,
      timezone: t.timezone,
      scoreThreshold: t.scoreThreshold ?? 70,
    });
    setOpen(true);
  }

  function toggleManualClock(on: boolean) {
    setManualClock(on);
    setForm((f) => on
      ? {
          ...f,
          scheduleLabel: f.scheduleLabel === COUNTRY_HOURS_LABEL ? "每天" : f.scheduleLabel,
          scheduledTime: f.scheduledTime || "09:00",
          timezone: f.timezone || userZone,
        }
      : { ...f, scheduleLabel: COUNTRY_HOURS_LABEL, scheduledTime: "" });
  }

  async function post(body: Record<string, unknown>, key = String(body.action)): Promise<{ ok: boolean; error?: string }> {
    setBusy(key);
    const r = await fetch("/api/scheduled-tasks", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const d = await r.json();
    setBusy(null);
    if (r.ok) load();
    return { ok: r.ok, error: d.error };
  }

  async function save() {
    setFormErr("");
    const countryHours = (form.preset === "auto-outreach" || form.scheduleLabel === COUNTRY_HOURS_LABEL) && !manualClock;
    const payload = {
      preset: form.preset,
      title: form.title,
      description: form.description,
      prompt: form.prompt,
      scheduleLabel: countryHours ? COUNTRY_HOURS_LABEL : form.scheduleLabel,
      scheduledTime: countryHours ? "" : form.scheduledTime,
      timezone: form.timezone,
      scoreThreshold: Number.isFinite(Number(form.scoreThreshold)) ? Math.round(Number(form.scoreThreshold)) : 70,
    };
    const r = await post(editing ? { action: "update", id: editing, ...payload } : { action: "create-custom", ...payload }, editing ? `e-${editing}` : "create");
    if (!r.ok) {
      setFormErr(r.error || "保存失败");
      return;
    }
    setOpen(false);
    setMsg(editing ? "已更新任务" : "已创建任务");
  }

  async function rowAction(body: Record<string, unknown>, key: string, okMsg: string) {
    const r = await post(body, key);
    setMsg(r.ok ? okMsg : r.error || "操作失败");
  }

  const titleOf = (id: string) => tasks.find((t) => t.id === id)?.title || id.slice(0, 8);

  return (
    <div className="space-y-5 p-6">
      <PageHeader
        title="自动任务"
        description="自动客户开发按每个目标国家的当地时段扫描（约 08:00–16:30，周末照发），在对方上班前或上班时完成找线索、背调和写信，让信落在对方当地上午。同一国家同一天只跑一次。其他任务仍按你设定的时区和钟点执行，关掉网页也会跑。"
        actions={<Button variant="primary" icon={<Plus className="size-4" />} onClick={() => openCreate()}>新建任务</Button>}
      />

      {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

      {/* 加载中先占住预设卡片的位置：之前这块是不渲染的，预设一到就把下面整块推下去 110px */}
      {!loaded ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-[112px] rounded-xl" />)}
        </div>
      ) : presets.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {presets.map((p) => (
            <button key={p.id} type="button" onClick={() => openCreate(p)} className="rounded-xl border border-neutral-200 bg-white p-4 text-left hover:border-teal-300">
              <p className="text-sm font-medium text-neutral-900">{p.title}</p>
              <p className="mt-1 line-clamp-2 text-xs text-neutral-500">{p.description}</p>
              <p className="mt-2 text-[11px] text-neutral-400">{scheduleLine(p)}</p>
            </button>
          ))}
        </div>
      )}

      <Card className="overflow-hidden">
        {!loaded ? (
          /* 高度按真实表格（表头 + 3 行）对齐：原来 3 个 h-10 只有 176px，
             真实表格 226px，数据到了下面整块往下跳 50px */
          <div className="space-y-2.5 p-3">
            <Skeleton className="h-3 w-1/3" />
            {[0, 1, 2].map((i) => <Skeleton key={i} className="h-[52px] w-full" />)}
          </div>
        ) : tasks.length === 0 ? (
          <EmptyState
            icon={<CalendarClock />}
            title="暂无任务"
            description="例如每天 09:00（上海时间）让 AI 为新线索写开发信草稿。"
            action={<Button variant="primary" icon={<Plus className="size-4" />} onClick={() => openCreate()}>新建任务</Button>}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-neutral-200 bg-neutral-50 text-left text-xs text-neutral-500">
                <tr>
                  <th className="px-4 py-2.5 font-medium">任务</th>
                  <th className="px-4 py-2.5 font-medium whitespace-nowrap">计划</th>
                  <th className="px-4 py-2.5 font-medium">状态</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {tasks.map((t) => {
                  const st = statusOf(TASK_STATUS, t.status);
                  return (
                    <tr key={t.id} className="hover:bg-neutral-50/70">
                      <td className="max-w-md px-4 py-3">
                        <p className="font-medium text-neutral-900">{t.title}</p>
                        {t.description && <p className="mt-0.5 text-xs text-neutral-500">{t.description}</p>}
                        {t.prompt && <p className="mt-0.5 truncate text-xs text-neutral-400" title={t.prompt}>{t.prompt}</p>}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {t.scheduleLabel === COUNTRY_HOURS_LABEL ? (
                          <>
                            <span className="inline-flex items-center gap-1.5 text-neutral-700">
                              <Clock className="size-3.5 text-neutral-400" aria-hidden />
                              按对方工作时间
                            </span>
                            <p className="text-[11px] text-neutral-400">各目标国家当地时段（周末也扫）</p>
                            <p className="text-[11px] text-neutral-400">下次扫描 {new Date(t.runAt).toLocaleString("zh-CN")}</p>
                          </>
                        ) : (
                          <>
                            <span className="inline-flex items-center gap-1.5 text-neutral-700 tabular-nums">
                              <Clock className="size-3.5 text-neutral-400" aria-hidden />
                              {t.scheduleLabel} {t.scheduledTime}
                            </span>
                            <p className="text-[11px] text-neutral-400">{t.timezone}</p>
                            <p className="text-[11px] text-neutral-400">下次 {new Date(t.runAt).toLocaleString("zh-CN")}</p>
                          </>
                        )}
                      </td>
                      <td className="px-4 py-3"><Badge tone={st.tone} dot>{st.label}</Badge></td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-1">
                          <Button size="xs" variant="ghost" icon={<Pencil className="size-3" />} onClick={() => openEdit(t)}>编辑</Button>
                          {t.status === "active" && (
                            <Button size="xs" variant="ghost" icon={<Pause className="size-3" />} loading={busy === `p-${t.id}`}
                              onClick={() => rowAction({ action: "set-status", id: t.id, status: "paused" }, `p-${t.id}`, "已暂停")}>暂停</Button>
                          )}
                          {t.status === "paused" && (
                            <Button size="xs" variant="ghost" className="text-teal-700" icon={<Play className="size-3" />} loading={busy === `r-${t.id}`}
                              onClick={() => rowAction({ action: "set-status", id: t.id, status: "active" }, `r-${t.id}`, "已恢复")}>恢复</Button>
                          )}
                          <Button size="xs" variant="ghost" className="text-red-600 hover:bg-red-50" icon={<Trash2 className="size-3" />} loading={busy === `d-${t.id}`}
                            onClick={() => { if (confirm(`删除任务「${t.title}」？`)) void rowAction({ action: "delete", id: t.id }, `d-${t.id}`, "已删除"); }}>删除</Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="overflow-hidden">
        <div className="border-b border-neutral-200 px-4 py-3 text-sm font-medium text-neutral-800">最近执行</div>
        {runs.length === 0 ? (
          <p className="px-4 py-6 text-sm text-neutral-500">还没有执行记录。到点后会出现在这里，失败会自动重试，同一时间槽不会跑第二次。</p>
        ) : (
          <ul className="divide-y divide-neutral-100">
            {runs.slice(0, 20).map((r) => {
              const st = statusOf(RUN_STATUS, r.status);
              return (
                <li key={r.id} className="px-4 py-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <p className="font-medium text-neutral-800">{titleOf(r.taskId)}</p>
                    <Badge tone={st.tone} dot>{st.label}</Badge>
                  </div>
                  <p className="mt-0.5 text-xs text-neutral-400">{r.slot} · 第 {r.attempt} 次 · {new Date(r.startedAt).toLocaleString("zh-CN")}</p>
                  {r.summary && <p className="mt-1 whitespace-pre-wrap text-xs text-neutral-600">{r.summary}</p>}
                  {r.error && <p className="mt-1 text-xs text-red-600">{r.error}</p>}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={editing ? "编辑自动任务" : "新建自动任务"}
        description={
          (form.preset === "auto-outreach" || form.scheduleLabel === COUNTRY_HOURS_LABEL) && !manualClock
            ? "默认不指定固定钟点。服务端按每个目标国家的当地时段（约 08:00–16:30，周末照发）跑一次：同一国家同一天只跑一次。"
            : "按下面的时区和钟点执行。关掉网页也会跑，同一时间槽只会执行一次。"
        }
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={busy === "create" || busy === `e-${editing}`} onClick={save}>{editing ? "保存" : "创建"}</Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="任务名称"><Input placeholder="例如：每天早上处理新线索" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} autoFocus /></Field>
          <Field label="说明"><Input placeholder="给自己看的简短说明" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          {(form.preset === "auto-outreach" || form.scheduleLabel === COUNTRY_HOURS_LABEL) && (
            <label className="flex items-center gap-2 text-xs text-neutral-600">
              <input type="checkbox" checked={manualClock} onChange={(e) => toggleManualClock(e.target.checked)} />
              手动指定时间
            </label>
          )}
          {(form.preset === "auto-outreach" || form.scheduleLabel === COUNTRY_HOURS_LABEL) && !manualClock ? (
            <p className="text-xs text-neutral-500">不勾选时按每个目标国家的当地时段执行（周末也跑），不使用固定钟点。勾选「手动指定时间」后可以选择重复、钟点和时区。</p>
          ) : (
            <div className="grid grid-cols-3 gap-3">
              <Field label="重复">
                <Select value={form.scheduleLabel} onChange={(e) => setForm({ ...form, scheduleLabel: e.target.value })}>
                  {LABELS.map((l) => <option key={l}>{l}</option>)}
                </Select>
              </Field>
              <Field label="时间"><Input type="time" value={form.scheduledTime} onChange={(e) => setForm({ ...form, scheduledTime: e.target.value })} /></Field>
              <Field label="时区">
                <Select value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })}>
                  {ZONES.map((z) => <option key={z}>{z}</option>)}
                </Select>
              </Field>
            </div>
          )}
          <Field label="合格线" hint="自动客户开发使用。背调后低于此分标为不合格/低分，不写信、不发送。默认 80。">
            <Input type="number" min={0} max={100} value={form.scoreThreshold} onChange={(e) => setForm({ ...form, scoreThreshold: Number(e.target.value) })} />
          </Field>
          <Field label="给 AI 的任务指令" hint="自动任务模式可以查线索、写草稿，并在指令要求时排队发信。">
            <Textarea rows={6} value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} />
          </Field>
          {formErr && <Notice tone="error">{formErr}</Notice>}
        </div>
      </Modal>
    </div>
  );
}
