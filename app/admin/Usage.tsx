"use client";

import { useCallback, useEffect, useState } from "react";
import { Activity, CalendarDays, Coins, Gauge, ListOrdered, RefreshCw, Table2, Wallet } from "lucide-react";
import type { UsageJobDetail, UsageReport } from "@/lib/usage-types";
import { readCache, writeCache } from "../components/client-cache";
import { Badge, Button, Card, CardHeader, EmptyState, Notice, Progress, Skeleton, cx } from "../components/ui";

/**
 * 管理后台「用量与状态」。
 *
 * 一比一复刻 sohogpt 的同名页面（dist/pages/usage.js → usageV2），区块顺序与文案都对齐：
 *   积分账户 → 今日额度 → 近 N 天合计 → 按通道 → 按天 → 按动作 → 任务消耗 Top 10 → 账单状态。
 *
 * 三条约束照抄参考实现：
 *  1. 只显示服务端算出来的数——前端不乘单价、不求和；
 *  2. 读不到就说读不到，不摆一排 0（「0」会被当成「这个月没花钱」）；
 *  3. 上限为 null 表示不限，进度条不画满格，「不限」和「已用尽」必须长得不一样。
 */

const num = (n: number) => (Number(n) || 0).toLocaleString("zh-CN");
/** 与参考实现一致：4 位小数，末尾 0 不显示 */
/** 负数要写成 -$0.02，不能写成 $-0.02（退回行会出现负数）。 */
const usd = (n: number) => {
  const v = Number(n) || 0;
  const s = Math.abs(v).toFixed(4).replace(/0+$/, "").replace(/\.$/, ".00");
  return `${v < 0 ? "-" : ""}$${s}`;
};
const yuan = (cents: number) => `¥${((Number(cents) || 0) / 100).toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;
const stamp = (s: string) => (s ? String(s).replace("T", " ").slice(0, 19) : "—");

async function j<T>(url: string): Promise<T> {
  const r = await fetch(url, { cache: "no-store" });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as { error?: string }).error || `请求失败 ${r.status}`);
  return d as T;
}

export default function Usage() {
  const [days, setDays] = useState(7);
  const [data, setData] = useState<UsageReport | null>(() => readCache<UsageReport>("admin-usage:7") ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [openJob, setOpenJob] = useState<string | null>(null);
  const [job, setJob] = useState<UsageJobDetail | null>(null);
  const [jobError, setJobError] = useState("");
  const [jobBusy, setJobBusy] = useState("");

  const load = useCallback(async (d: number, force = false) => {
    // 先用上次的数据上屏，再后台刷新：切页签不会先闪成骨架屏
    if (!force) {
      const hit = readCache<UsageReport>(`admin-usage:${d}`);
      if (hit) setData(hit);
    }
    setLoading(true);
    setError("");
    try {
      const fresh = await j<UsageReport>(`/api/admin/usage?days=${d}`);
      writeCache(`admin-usage:${d}`, fresh);
      setData(fresh);
    } catch (e) {
      setData(null);
      setError((e as Error).message || "用量加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  async function openDetail(jobId: string) {
    if (openJob === jobId) {
      setOpenJob(null);
      return;
    }
    setOpenJob(jobId);
    setJobBusy(jobId);
    setJobError("");
    setJob(null);
    try {
      setJob(await j<UsageJobDetail>(`/api/admin/usage/${jobId}`));
    } catch (e) {
      setJobError((e as Error).message || "任务明细加载失败");
    } finally {
      setJobBusy("");
    }
  }

  const head = (
    <div className="flex flex-wrap items-end gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-[11px] font-medium tracking-[0.08em] text-neutral-400">OPERATIONS</p>
        <h2 className="mt-0.5 text-xl font-semibold text-neutral-900">用量与状态</h2>
        <p className="mt-1 text-sm text-neutral-500">
          只显示服务端记录的真实内部用量。费用按积分账本折算（1 美元 = 100 积分），不在页面里乘单价。
        </p>
      </div>
      <div className="flex gap-2">
        <Button icon={<RefreshCw />} onClick={() => void load(days, true)} loading={loading}>刷新</Button>
        <Button icon={<CalendarDays />} onClick={() => setDays(days === 7 ? 30 : 7)}>
          {days === 7 ? "看 30 天" : "看 7 天"}
        </Button>
      </div>
    </div>
  );

  if (error) {
    return (
      <div className="space-y-4">
        {head}
        <Card className="p-4">
          <Notice tone="error">{error}</Notice>
          <p className="mt-2 text-sm text-neutral-500">读不到用量时不显示数字——「0」会被当成「这个月没花钱」。</p>
        </Card>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="space-y-4">
        {head}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24" />)}
        </div>
        <Skeleton className="h-64" />
      </div>
    );
  }

  const credit = data.creditAccount;
  const hasUsage = data.total.units > 0 || data.total.usd > 0 || data.total.tokens > 0;

  return (
    <div className="space-y-5">
      {head}

      {/* ① 积分账户 */}
      <Card>
        <CardHeader
          icon={<Coins />}
          title="积分账户"
          description="全站余额与累计发放、累计消耗，都来自积分账本"
          actions={<Badge tone={credit && credit.balance > 0 ? "teal" : "neutral"}>账本已接入</Badge>}
        />
        <div className="grid grid-cols-2 gap-3 p-4 md:grid-cols-3">
          {[
            { label: "可用积分", value: credit ? `${num(credit.balance)} 积分` : "—", sub: "全部用户余额合计" },
            { label: "累计获得", value: credit ? `${num(credit.granted)} 积分` : "—", sub: "充值、兑换、赠送、管理员调整" },
            {
              label: "累计消耗",
              value: credit ? `${num(credit.used)} 积分` : "—",
              sub: `净消耗（扣费 − 退回），1 美元 = ${credit?.creditsPerUsd ?? 100} 积分`,
            },
          ].map((m) => (
            <div key={m.label} className="rounded-xl border border-[var(--border)] p-3">
              <p className="text-xs text-neutral-500">{m.label}</p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-neutral-900">{m.value}</p>
              <p className="mt-0.5 text-[11px] text-neutral-400">{m.sub}</p>
            </div>
          ))}
        </div>
        <div className="px-4 pb-4">
          <p className="text-xs text-neutral-500">
            每一笔扣分都记在 <b className="text-neutral-700">用户详情 → 积分明细</b> 里，这里只做全站汇总。
          </p>
        </div>
      </Card>

      {/* ② 今日额度 */}
      <Card>
        <CardHeader
          icon={<Gauge />}
          title="今日额度"
          description={`统计到 ${data.range.to}`}
          actions={<Badge>内部闸门</Badge>}
        />
        <div className="grid grid-cols-2 gap-3 p-4 md:grid-cols-4">
          {data.quota.map((q) => (
            <div
              key={q.channel}
              className={cx(
                "rounded-xl border p-3",
                q.exceeded ? "border-red-200 bg-red-50/60" : "border-[var(--border)]",
              )}
            >
              <div className="flex items-center gap-1.5">
                <p className="flex-1 truncate text-xs text-neutral-500">{q.label}</p>
                {q.exceeded && <Badge tone="red">已用尽</Badge>}
              </div>
              <p className="mt-1 text-lg font-semibold tabular-nums text-neutral-900">
                {num(q.used)}
                {q.limit === null ? "" : ` / ${num(q.limit)}`}
              </p>
              {q.pct === null ? (
                <p className="mt-1 text-[11px] text-neutral-400">不限额度</p>
              ) : (
                <>
                  <Progress value={q.pct} tone={q.exceeded ? "red" : q.pct >= 80 ? "amber" : "teal"} className="mt-1.5" />
                  <p className="mt-1 text-[11px] text-neutral-400 tabular-nums">
                    剩余 {num(q.remaining ?? 0)} {q.unitShort}
                    {q.usedUsd ? ` · ${usd(q.usedUsd)}` : ""}
                  </p>
                </>
              )}
            </div>
          ))}
        </div>
        <div className="px-4 pb-4">
          <p className="text-xs text-neutral-500">
            额度是「内部闸门」，不是账单：超了会被拦，不会自动扣钱。发信额度取全站未停用邮箱的日上限合计。
          </p>
        </div>
      </Card>

      {/* ③ 近 N 天合计 */}
      {hasUsage ? (
        <Card>
          <CardHeader icon={<Activity />} title={`近 ${num(data.range.days)} 天合计`} description={`${data.range.from} 至 ${data.range.to}`} />
          <div className="grid grid-cols-2 gap-3 p-4 md:grid-cols-4">
            {[
              { label: "总次数", value: num(data.total.units), sub: "含四个通道" },
              { label: "总费用", value: usd(data.total.usd), sub: "按积分账本折算" },
              { label: "总 token", value: num(data.total.tokens), sub: "来自模型实际返回" },
              { label: "今日", value: `${num(data.today.units)} 次`, sub: usd(data.today.usd) },
            ].map((m) => (
              <div key={m.label} className="rounded-xl border border-[var(--border)] p-3">
                <p className="text-xs text-neutral-500">{m.label}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-neutral-900">{m.value}</p>
                <p className="mt-0.5 text-[11px] text-neutral-400">{m.sub}</p>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      {/* ④ 按通道 */}
      <Card>
        <CardHeader
          icon={<Table2 />}
          title="按通道"
          description="AI / 采集 / 图片 / 发信，口径分开算，混在一起会让「采集还剩多少」算错"
        />
        <div className="overflow-x-auto [scrollbar-gutter:stable]">
          <table className="w-full min-w-[520px] table-fixed text-sm">
            {/* 列宽写死：下面「按天」用的是同一套宽度，两张表的用量/费用/token 才能竖直对齐 */}
            <colgroup>
              <col />
              <col className="w-[100px]" />
              <col className="w-[110px]" />
              <col className="w-[110px]" />
            </colgroup>
            <thead className="text-left text-xs text-neutral-500">
              <tr className="border-b border-neutral-100">
                <th className="px-4 py-2 font-medium">通道</th>
                <th className="px-3 py-2 text-right font-medium">用量</th>
                <th className="px-3 py-2 text-right font-medium">费用</th>
                <th className="px-4 py-2 text-right font-medium">token</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {data.channels.map((c) => (
                <tr key={c.channel}>
                  <td className="px-4 py-2.5 text-neutral-900">{c.label}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-neutral-700">
                    {num(c.units)} {c.unit}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-neutral-700">{usd(c.usd)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-neutral-500">{c.tokens ? num(c.tokens) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data.channels.every((c) => c.units === 0) && (
          <p className="px-4 py-3 text-xs text-neutral-500">近 {num(data.range.days)} 天没有用量记录。</p>
        )}
        <p className="px-4 pb-4 text-xs text-neutral-400">
          图片生成当前不计费、也未单独计量，所以恒为 0 次；发信只记封数，不计费用。
        </p>
      </Card>

      {/* ⑤ 按天 */}
      <Card>
        <CardHeader icon={<CalendarDays />} title="按天" description="没有记录的那天是 0，不是缺一行" />
        <div className="max-h-80 overflow-auto [scrollbar-gutter:stable]">
          <table className="w-full min-w-[520px] table-fixed text-sm">
            {/* 与「按通道」完全相同的列宽，两表上下叠放时列能对齐 */}
            <colgroup>
              <col />
              <col className="w-[100px]" />
              <col className="w-[110px]" />
              <col className="w-[110px]" />
            </colgroup>
            <thead className="sticky top-0 bg-surface text-left text-xs text-neutral-500">
              <tr className="border-b border-neutral-100">
                <th className="px-4 py-2 font-medium">日期</th>
                <th className="px-3 py-2 text-right font-medium">次数</th>
                <th className="px-3 py-2 text-right font-medium">费用</th>
                <th className="px-4 py-2 text-right font-medium">token</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {[...data.days].reverse().map((d) => (
                <tr key={d.day} className={cx(d.day === data.range.to && "bg-neutral-50/60")}>
                  <td className="px-4 py-2 tabular-nums text-neutral-700">{d.day}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-700">{num(d.units)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-700">{usd(d.usd)}</td>
                  <td className="px-4 py-2 text-right tabular-nums text-neutral-500">{d.tokens ? num(d.tokens) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {/* ⑥ 按动作 */}
      <Card>
        <CardHeader icon={<ListOrdered />} title="按动作" description="动作名来自积分流水的归类（lib/credit-actions.ts → creditAction）" />
        {data.kinds.length === 0 ? (
          <p className="px-4 pb-4 text-sm text-neutral-500">近 {num(data.range.days)} 天没有消耗记录。</p>
        ) : (
          <ul className="divide-y divide-neutral-100">
            {data.kinds.slice(0, 12).map((k) => (
              <li key={k.kind} className="flex items-center gap-2 px-4 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate text-neutral-800">{k.kind}</span>
                <Badge tone="neutral">{k.channel}</Badge>
                <span className="shrink-0 tabular-nums text-xs text-neutral-500">
                  {num(k.count)} 笔 · {usd(k.usd)}
                  {k.tokens ? ` · ${num(k.tokens)} token` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="px-4 pb-4 text-xs text-neutral-400">
          这里的「笔」是扣分流水条数，不是调用次数：本项目把「次数」记在消息/采集/发信表、「钱」记在积分流水表，
          两张表不一一对应（采集预扣后按实际结算，会有一笔退回），所以这一栏不能和上面「按通道」「按天」的次数相加。
        </p>
      </Card>

      {/* ⑦ 任务消耗 Top 10 */}
      <Card>
        <CardHeader
          icon={<Wallet />}
          title="任务消耗 Top 10"
          description={`近 ${num(data.range.days)} 天创建的托管任务，按消耗的积分排序`}
        />
        {data.topJobs.length === 0 ? (
          <p className="px-4 pb-4 text-sm text-neutral-500">近 {num(data.range.days)} 天没有带任务归属的消耗。</p>
        ) : (
          <ul className="divide-y divide-neutral-100">
            {data.topJobs.map((jb) => {
              const busy = jobBusy === jb.jobId;
              return (
                <li key={jb.jobId} className="px-4 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-neutral-900">{jb.label}</span>
                      <span className="block truncate text-[11px] text-neutral-400 tabular-nums">
                        {jb.jobId} · {stamp(jb.lastAt)} · {jb.status}
                      </span>
                    </span>
                    <span className="shrink-0 text-right text-xs text-neutral-600 tabular-nums">
                      {num(jb.units)} 封 · {usd(jb.usd)}
                    </span>
                    <Button size="xs" variant="ghost" onClick={() => void openDetail(jb.jobId)} disabled={busy}>
                      {busy ? "读取中…" : openJob === jb.jobId ? "收起" : "明细"}
                    </Button>
                  </div>
                  {openJob === jb.jobId && (
                    <div className="mt-2 rounded-lg border border-neutral-100 bg-neutral-50/60 p-2">
                      {jobError ? (
                        <Notice tone="error">{jobError}</Notice>
                      ) : !job ? (
                        <Skeleton className="h-16" />
                      ) : !job.exists ? (
                        <p className="text-xs text-neutral-500">任务已清理，只剩账本记录。</p>
                      ) : job.items.length === 0 ? (
                        <p className="text-xs text-neutral-500">这次任务没有留下用量记录（可能还没真正调用外部服务）。</p>
                      ) : (
                        <>
                          <table className="w-full text-xs">
                            <thead className="text-left text-neutral-500">
                              <tr>
                                <th className="py-1 font-medium">通道</th>
                                <th className="py-1 font-medium">动作</th>
                                <th className="py-1 text-right font-medium">次数</th>
                                <th className="py-1 text-right font-medium">费用</th>
                                <th className="py-1 text-right font-medium">token</th>
                              </tr>
                            </thead>
                            <tbody>
                              {job.items.map((it) => (
                                <tr key={it.kind}>
                                  <td className="py-1 text-neutral-700">{it.label}</td>
                                  <td className="py-1 text-neutral-500">{it.kind}</td>
                                  <td className="py-1 text-right tabular-nums">{num(it.units)}</td>
                                  <td className="py-1 text-right tabular-nums">{usd(it.usd)}</td>
                                  <td className="py-1 text-right tabular-nums text-neutral-500">{it.tokens ? num(it.tokens) : "—"}</td>
                                </tr>
                              ))}
                              <tr className="border-t border-neutral-200 font-medium">
                                <td className="py-1" colSpan={2}>合计</td>
                                <td className="py-1 text-right tabular-nums">{num(job.total.units)}</td>
                                <td className="py-1 text-right tabular-nums">{usd(job.total.usd)}</td>
                                <td className="py-1 text-right tabular-nums">{num(job.total.tokens)}</td>
                              </tr>
                            </tbody>
                          </table>
                          <p className="mt-1 text-[11px] text-neutral-400">
                            任务状态：{job.job?.state || "—"} · 创建于 {stamp(job.job?.createdAt || "")}
                          </p>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {/* ⑧ 账单状态 */}
      <Card>
        <CardHeader
          icon={<Coins />}
          title="账单状态"
          actions={<Badge tone={data.billing.paidOrders > 0 ? "green" : "neutral"}>{data.billing.paidOrders > 0 ? "有已支付订单" : "暂无已支付订单"}</Badge>}
        />
        <div className="space-y-2 p-4">
          <div className="grid grid-cols-3 gap-3">
            {[
              { label: "已支付订单", value: `${num(data.billing.paidOrders)} 笔` },
              { label: "充值收入", value: yuan(data.billing.revenueCents) },
              { label: "充值码已用", value: `${num(data.billing.redeemUsed)} 个` },
            ].map((m) => (
              <div key={m.label} className="rounded-xl border border-[var(--border)] p-3">
                <p className="text-xs text-neutral-500">{m.label}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-neutral-900">{m.value}</p>
              </div>
            ))}
          </div>
          <p className="text-xs text-neutral-500">{data.billing.note}</p>
          <ul className="space-y-1 text-xs text-neutral-500">
            <li>· 积分是内部计量单位：1 美元成本折 100 积分，1 积分对外约 ¥0.07</li>
            <li>· 额度是内部闸门：超了会被拒绝，不会产生欠款</li>
            <li>· 费用按账本累计，可与订单、充值码逐笔对账</li>
          </ul>
        </div>
      </Card>

      {data.total.units === 0 && data.total.usd === 0 && (
        <EmptyState
          icon={<Activity />}
          title={`近 ${num(data.range.days)} 天还没有用量`}
          description="发起对话、跑一次采集或托管任务后，这里就会出现真实记录。"
        />
      )}
    </div>
  );
}
