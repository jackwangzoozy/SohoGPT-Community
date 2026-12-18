"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Ban, ChartColumn, Coins, MailX, Radar, Send, Table2, Users } from "lucide-react";
import { Button, Card, CardHeader, Notice, PageHeader, Skeleton, cx } from "../components/ui";
import { readCache, writeCache } from "../components/client-cache";

type StatsData = {
  range: { days: number; from: string; to: string; timezone: string };
  funnel: { stage: string; count: number }[];
  totals: { customers: number; collectedLeads: number; collectorRuns: number; suppressed: number; bounced: number; sent: number; creditsSpent: number };
  sendsByDay: { day: string; sent: number; received: number }[];
  creditsByDay: { day: string; spent: number; added: number }[];
};

const RANGES = [7, 30, 90];

/** 只读运营报表（任务 10）：纯 Tailwind 绘制，不引图表库 */
export default function Stats() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<StatsData | null>(() => readCache<StatsData>("stats:30") ?? null);
  const [err, setErr] = useState("");
  const [asTable, setAsTable] = useState(false);

  useEffect(() => {
    // 先摆上这个区间上次的数字，切回统计页时不再等接口
    const cached = readCache<StatsData>(`stats:${days}`);
    if (cached) setData(cached);
    setErr("");
    fetch(`/api/stats?days=${days}`, { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) {
          setErr("加载失败");
          return;
        }
        const json = (await r.json()) as StatsData;
        setData(json);
        writeCache(`stats:${days}`, json);
      })
      .catch(() => setErr("网络异常"));
  }, [days]);

  return (
    <div className="space-y-5 p-6">
      <PageHeader
        title="数据统计"
        description={data ? <span className="tabular-nums">{data.range.from} ~ {data.range.to}（{data.range.timezone}）· 只读，按当前账号统计</span> : "只读，按当前账号统计"}
        actions={
          <>
            <div className="flex rounded-lg border border-neutral-200 bg-surface p-0.5 text-sm shadow-sm" role="group" aria-label="时间范围">
              {RANGES.map((d) => (
                <button key={d} onClick={() => setDays(d)} aria-pressed={days === d}
                  className={cx("h-7 rounded-md px-3", days === d ? "bg-foreground text-background" : "text-neutral-600 hover:bg-neutral-100")}>
                  近 {d} 天
                </button>
              ))}
            </div>
            <Button size="sm" icon={asTable ? <ChartColumn className="size-4" /> : <Table2 className="size-4" />} onClick={() => setAsTable((v) => !v)}>
              {asTable ? "图表视图" : "表格视图"}
            </Button>
          </>
        }
      />

      {err && <Notice tone="error">{err}</Notice>}
      {!data && !err && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">{[0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="h-24" />)}</div>
      )}

      {data && (
        <>
          <section className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Tile icon={<Users />} label="客户总数" value={data.totals.customers} />
            <Tile icon={<Radar />} label="采集线索" value={data.totals.collectedLeads} hint={`采集运行 ${data.totals.collectorRuns} 次`} />
            <Tile icon={<Send />} label={`近 ${days} 天发信`} value={data.totals.sent} />
            <Tile icon={<Coins />} label={`近 ${days} 天积分消耗`} value={data.totals.creditsSpent} />
            <Tile icon={<MailX />} label="退信地址" value={data.totals.bounced} />
            <Tile icon={<Ban />} label="禁止联系" value={data.totals.suppressed} />
          </section>

          <Card>
            <CardHeader title="转化漏斗" description="各阶段当前客户数；右侧百分比为相对“新线索”的占比" />
            <div className="px-4 pb-4"><Funnel rows={data.funnel} /></div>
          </Card>

          <div className="grid gap-5 xl:grid-cols-2">
            <Card className="p-4">
              <h2 className="text-sm font-semibold">每日发信量</h2>
              <p className="mt-0.5 text-xs text-neutral-500">已确认投递（sent）的邮件，按发送时间计</p>
              {asTable ? (
                <DayTable rows={data.sendsByDay.map((d) => ({ day: d.day, a: d.sent, b: d.received }))} a="发信" b="收信" />
              ) : (
                <Bars points={data.sendsByDay.map((d) => ({ day: d.day, value: d.sent, extra: `收信 ${d.received}` }))} unit="封" />
              )}
            </Card>
            <Card className="p-4">
              <h2 className="text-sm font-semibold">每日积分消耗</h2>
              <p className="mt-0.5 text-xs text-neutral-500">对话、托管、自动任务等扣费合计</p>
              {asTable ? (
                <DayTable rows={data.creditsByDay.map((d) => ({ day: d.day, a: d.spent, b: d.added }))} a="消耗" b="充值/兑换/退回" />
              ) : (
                <Bars points={data.creditsByDay.map((d) => ({ day: d.day, value: d.spent, extra: d.added ? `入账 ${d.added}` : "" }))} unit="积分" />
              )}
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

function Tile({ label, value, hint, icon }: { label: string; value: number; hint?: string; icon: ReactNode }) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-surface px-4 py-3 shadow-sm">
      <p className="flex items-center gap-1.5 text-xs text-neutral-500"><span className="text-neutral-400 [&>svg]:size-3.5">{icon}</span>{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-neutral-900">{value.toLocaleString("zh-CN")}</p>
      {hint && <p className="mt-0.5 text-[11px] text-neutral-400">{hint}</p>}
    </div>
  );
}

function Funnel({ rows }: { rows: { stage: string; count: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  const top = rows[0]?.count ?? 0;
  return (
    <ul className="mt-4 space-y-2">
      {rows.map((r) => {
        const lost = r.stage === "失败";
        const pct = (r.count / max) * 100;
        return (
          <li key={r.stage} className="grid grid-cols-[4.5rem_1fr_5.5rem] items-center gap-3 text-sm" title={`${r.stage}：${r.count}`}>
            <span className="text-neutral-600">{r.stage}</span>
            <div className="h-6 rounded bg-neutral-100">
              <div
                className={`h-6 rounded-r ${lost ? "bg-neutral-400" : "bg-teal-600"} transition-[width] duration-500`}
                style={{ width: `${r.count ? Math.max(pct, 1.5) : 0}%` }}
              />
            </div>
            <span className="text-right tabular-nums text-neutral-800">
              {r.count}
              {!lost && top > 0 && r.stage !== rows[0]?.stage && <span className="ml-1 text-xs text-neutral-400">{Math.round((r.count / top) * 100)}%</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** 单序列柱状图：圆角柱顶、2px 间隔、悬停提示；纵轴三条刻度线 */
function Bars({ points, unit }: { points: { day: string; value: number; extra?: string }[]; unit: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...points.map((p) => p.value));
  const nice = niceMax(max);
  const ticks = [nice, nice / 2, 0];
  const labelEvery = Math.ceil(points.length / 6);
  // 最后一天总显示；离上一个刻度太近时，去掉上一个刻度避免重叠
  const lastIdx = points.length - 1;
  const showLabel = (i: number) =>
    i === lastIdx || (i % labelEvery === 0 && lastIdx - i >= Math.ceil(labelEvery / 2));
  const total = points.reduce((n, p) => n + p.value, 0);
  const h = hover !== null ? points[hover] : null;

  return (
    <div className="mt-3">
      <div className="mb-1 h-5 text-xs text-neutral-600">
        {h ? (
          <span><b className="tabular-nums text-neutral-900">{h.value}</b> {unit} · {h.day}{h.extra ? ` · ${h.extra}` : ""}</span>
        ) : (
          <span className="text-neutral-400">合计 {total} {unit}，悬停柱子查看每日数值</span>
        )}
      </div>
      <div className="relative grid grid-cols-[2.5rem_1fr] gap-2">
        <div className="relative h-40 text-right text-[10px] text-neutral-400">
          {ticks.map((t, i) => (
            <span key={t} className="absolute right-0 -translate-y-1/2" style={{ top: `${(i / 2) * 100}%` }}>{fmt(t)}</span>
          ))}
        </div>
        <div className="relative h-40" onMouseLeave={() => setHover(null)}>
          {ticks.map((t, i) => (
            <div key={t} className="absolute inset-x-0 border-t border-neutral-100" style={{ top: `${(i / 2) * 100}%` }} />
          ))}
          <div className="absolute inset-0 flex items-end gap-[2px]">
            {points.map((p, i) => (
              <div
                key={p.day}
                className="flex h-full flex-1 cursor-default items-end"
                onMouseEnter={() => setHover(i)}
                role="img"
                aria-label={`${p.day} ${p.value} ${unit}`}
              >
                <div
                  className={`w-full rounded-t-[4px] ${hover === i ? "bg-teal-800" : "bg-teal-600"} ${p.value === 0 ? "bg-transparent" : ""}`}
                  style={{ height: `${(p.value / nice) * 100}%`, minHeight: p.value ? 2 : 0 }}
                />
              </div>
            ))}
          </div>
        </div>
        <div />
        <div className="flex h-4 gap-[2px] text-[10px] text-neutral-400">
          {points.map((p, i) => (
            <span key={p.day} className="relative flex-1">
              {showLabel(i) && (
                <span className="absolute left-1/2 top-0 -translate-x-1/2 whitespace-nowrap">{p.day.slice(5)}</span>
              )}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function DayTable({ rows, a, b }: { rows: { day: string; a: number; b: number }[]; a: string; b: string }) {
  return (
    <div className="mt-3 max-h-64 overflow-y-auto">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-surface text-xs text-neutral-500">
          <tr><th className="py-1 text-left font-normal">日期</th><th className="py-1 text-right font-normal">{a}</th><th className="py-1 text-right font-normal">{b}</th></tr>
        </thead>
        <tbody className="tabular-nums">
          {[...rows].reverse().map((r) => (
            <tr key={r.day} className="border-t"><td className="py-1">{r.day}</td><td className="py-1 text-right">{r.a}</td><td className="py-1 text-right text-neutral-500">{r.b}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function niceMax(v: number) {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}
const fmt = (n: number) => (n >= 10000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));
