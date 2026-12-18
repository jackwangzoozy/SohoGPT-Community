"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, Building2, Copy, Eye, Gift, Mail, Package, ReceiptText, Search, ShieldCheck, Users } from "lucide-react";
import { Badge, Button, Card, CardHeader, Drawer, EmptyState, Field, Input, Modal, Notice, PageHeader, Skeleton, Switch, cx, toneOf } from "../components/ui";
import { readCache, writeCache } from "../components/client-cache";
import Usage from "./Usage";

type UserRow = {
  id: string;
  email: string;
  name: string;
  company: string;
  credits: number;
  tokensUsed: number;
  createdAt: string;
  admin: boolean;
  creditsSpent: number;
  emailsSent: number;
  paidCents: number;
  brands: string[];
  mailboxes: string[];
};
type UserDetail = {
  user: { email: string; name: string; company: string; position: string; credits: number; createdAt: string };
  companies: { id: string; name: string; product: string; description: string; advantage: string; website: string; signature: string; tone: string }[];
  mailboxes: { id: string; email: string; host: string; dailyLimit: number; paused: boolean; pauseReason: string; configured: boolean; brands: string[] }[];
  campaigns: { id: string; status: string; brand: string; countries: string[]; buyerTypes: string[]; creditsSpent: number; createdAt: string }[];
  stats: { sent: number; sent7d: number; bounced: number; bounceThresholdPercent: number; bounceRate: number | null; replies: number; drafts: number };
  recent: { id: string; to: string; subject: string; text: string; status: string; error: string; origin: string; brand: string; from: string; createdAt: string; sendingAt: string | null; qualityScore: number | null }[];
};
type Overview = { users: number; newThisWeek: number; creditsOutstanding: number; creditsSpent: number; emailsSent: number; revenueCents: number };
type Tx = { id: string; kind: string; delta: number; balanceAfter: number; note: string; createdAt: string };
type Code = { id: string; code: string; credits: number; usedBy: string; usedAt: string | null; createdAt: string };
type Pkg = { id: string; name: string; credits: number; priceCents: number; active: boolean };

const num = (n: number) => n.toLocaleString("zh-CN");
const yuan = (cents: number) => `¥${(cents / 100).toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;
const day = (s: string) => new Date(s).toLocaleDateString("zh-CN");

async function j<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as { error?: string }).error || `请求失败 ${r.status}`);
  return d as T;
}

export default function Admin() {
  /**
   * 先用上次的数据立即渲染，再后台刷新（跟其它页面一致）。
   * 不加这层的话，每次点进管理后台都要等三个接口回来才出内容，
   * 期间是 9 个骨架块，用户看到的就是「闪一下」。
   */
  const cached = readCache<{ overview: Overview; users: UserRow[]; codes: Code[]; packages: Pkg[] }>("admin-console");
  const [overview, setOverview] = useState<Overview | null>(cached?.overview ?? null);
  const [users, setUsers] = useState<UserRow[] | null>(cached?.users ?? null);
  const [codes, setCodes] = useState<Code[]>(cached?.codes ?? []);
  const [pkgs, setPkgs] = useState<Pkg[]>(cached?.packages ?? []);
  const [denied, setDenied] = useState("");
  const [msg, setMsg] = useState("");
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [viewing, setViewing] = useState<UserRow | null>(null);
  /** 页内页签：总览（默认）/ 用量与状态。地址不变，入口是顶部那张卡片。 */
  const [tab, setTab] = useState<"overview" | "usage">("overview");

  const load = useCallback(async () => {
    try {
      const [u, c, p] = await Promise.all([
        j<{ overview: Overview; users: UserRow[] }>("/api/admin/users"),
        j<{ codes: Code[] }>("/api/admin/redeem-codes"),
        j<{ packages: Pkg[] }>("/api/admin/packages"),
      ]);
      setOverview(u.overview);
      setUsers(u.users);
      setCodes(c.codes);
      setPkgs(p.packages);
      writeCache("admin-console", { overview: u.overview, users: u.users, codes: c.codes, packages: p.packages });
    } catch (e) {
      setDenied((e as Error).message);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => {
    const k = q.trim().toLowerCase();
    if (!users || !k) return users ?? [];
    return users.filter((u) => `${u.email} ${u.name} ${u.company} ${u.brands.join(" ")} ${u.mailboxes.join(" ")}`.toLowerCase().includes(k));
  }, [users, q]);

  if (denied) {
    return (
      <div className="mx-auto max-w-6xl space-y-5 p-4 md:p-6">
        <PageHeader title="管理后台" />
        <Card><EmptyState icon={<ShieldCheck />} title="无法进入管理后台" description={`${denied}。管理员账号在服务器环境变量 ADMIN_EMAILS 里配置。`} /></Card>
      </div>
    );
  }

  const stats = overview
    ? [
        { label: "用户", value: num(overview.users), sub: `本周新增 ${overview.newThisWeek}` },
        { label: "用户余额合计", value: num(overview.creditsOutstanding), sub: "积分" },
        { label: "累计消耗", value: num(overview.creditsSpent), sub: "积分" },
        { label: "已发出邮件", value: num(overview.emailsSent), sub: "封" },
        { label: "充值收入", value: yuan(overview.revenueCents), sub: "已支付订单" },
      ]
    : [];

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4 md:p-6">
      <PageHeader
        title="管理后台"
        description="用户、积分、充值码与套餐。所有积分变动都会记进该用户的积分明细。"
        actions={
          <div className="flex rounded-lg bg-neutral-100 p-0.5" role="tablist" aria-label="管理后台视图">
            {([["overview", "总览"], ["usage", "用量与状态"]] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
                className={cx(
                  "h-8 rounded-md px-3 text-[13px] transition-colors",
                  tab === id ? "bg-surface font-medium text-neutral-900 shadow-[0_1px_2px_rgba(10,15,28,0.08)]" : "text-neutral-500 hover:text-neutral-800",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        }
      />
      {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

      {tab === "usage" ? (
        <Usage />
      ) : (
        <>
      {/* 六张卡：前五张是总览数字，第六张是「用量与状态」入口（充值收入右边） */}
      <div className="grid grid-cols-2 gap-2.5 md:grid-cols-6">
        {overview
          ? stats.map((s) => (
              <Card key={s.label} className="p-3">
                <p className="truncate text-[11px] text-neutral-500">{s.label}</p>
                <p className="mt-1 truncate text-lg font-semibold tabular-nums text-neutral-900">{s.value}</p>
                <p className="mt-0.5 truncate text-[10px] text-neutral-400">{s.sub}</p>
              </Card>
            ))
          : [0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-[76px]" />)}
        <button
          type="button"
          onClick={() => setTab("usage")}
          className="group rounded-[14px] border border-[var(--border)] bg-surface p-3 text-left transition-colors hover:border-teal-400"
        >
          <p className="flex items-center gap-1 truncate text-[11px] text-neutral-500">
            <Activity className="size-3 shrink-0" aria-hidden />
            用量与状态
          </p>
          <p className="mt-1 text-lg font-semibold text-teal-700">查看 →</p>
          <p className="mt-0.5 truncate text-[10px] text-neutral-400">额度、通道、按天、任务消耗</p>
        </button>
      </div>

      <Card>
        <CardHeader
          icon={<Users />}
          title="用户"
          description="点「调积分」可以加或扣积分"
          actions={<Input icon={<Search />} className="w-48" placeholder="搜邮箱、姓名、公司" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索用户" />}
        />
        {!users ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-3.5 w-1/2" />
            {[0, 1].map((i) => <Skeleton key={i} className="h-9 w-full" />)}
          </div>
        ) : shown.length === 0 ? (
          <EmptyState icon={<Users />} title="没有用户" className="py-8" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-sm">
              <thead className="text-left text-xs text-neutral-500">
                <tr className="border-b border-neutral-100">
                  <th className="px-4 py-2 font-medium">用户</th>
                  <th className="px-3 py-2 font-medium">公司 / 品牌</th>
                  <th className="px-3 py-2 text-right font-medium">余额</th>
                  <th className="px-3 py-2 text-right font-medium">已消耗</th>
                  <th className="px-3 py-2 text-right font-medium">已发信</th>
                  <th className="px-3 py-2 text-right font-medium">充值</th>
                  <th className="px-3 py-2 font-medium">注册</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {shown.map((u) => (
                  <tr key={u.id}>
                    <td className="px-4 py-2.5">
                      <p className="flex items-center gap-1.5 text-neutral-900">{u.email}{u.admin && <Badge tone="teal">管理员</Badge>}</p>
                      <p className="text-xs text-neutral-500">{[u.name, u.company].filter(Boolean).join(" · ") || "—"}</p>
                    </td>
                    <td className="max-w-[220px] px-3 py-2.5">
                      <p className="truncate text-neutral-800">{u.brands.join("、") || <span className="text-neutral-400">还没填公司资料</span>}</p>
                      <p className="truncate text-xs text-neutral-500">{u.mailboxes.length ? `发信邮箱 ${u.mailboxes.length} 个` : "未绑定发信邮箱"}</p>
                    </td>
                    <td className="px-3 py-2.5 text-right font-medium tabular-nums">{num(u.credits)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-neutral-600">{num(u.creditsSpent)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-neutral-600">{num(u.emailsSent)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-neutral-600">{u.paidCents ? yuan(u.paidCents) : "—"}</td>
                    <td className="px-3 py-2.5 text-neutral-500 tabular-nums">{day(u.createdAt)}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      <Button size="xs" variant="ghost" icon={<Eye className="size-3.5" />} onClick={() => setViewing(u)}>详情</Button>
                      <Button size="xs" onClick={() => setEditing(u)}>调积分</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid items-start gap-5 lg:grid-cols-2">
        <Codes codes={codes} onDone={(m) => { setMsg(m); load(); }} />
        <Packages pkgs={pkgs} onDone={(m) => { setMsg(m); load(); }} />
      </div>
        </>
      )}

      {viewing && <UserDrawer user={viewing} onClose={() => setViewing(null)} />}
      {editing && <AdjustModal user={editing} onClose={() => setEditing(null)} onDone={(m) => { setEditing(null); setMsg(m); load(); }} />}
    </div>
  );
}

function AdjustModal({ user, onClose, onDone }: { user: UserRow; onClose: () => void; onDone: (msg: string) => void }) {
  const [delta, setDelta] = useState("");
  const [note, setNote] = useState("");
  const [txs, setTxs] = useState<Tx[] | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    j<{ transactions: Tx[] }>(`/api/admin/users/${user.id}/credits`).then((d) => setTxs(d.transactions)).catch((e) => setErr((e as Error).message));
  }, [user.id]);
  const n = Number(delta);
  const valid = Number.isInteger(n) && n !== 0;
  async function save() {
    setBusy(true);
    setErr("");
    try {
      const d = await j<{ balance: number; applied: number }>(`/api/admin/users/${user.id}/credits`, { method: "POST", body: JSON.stringify({ delta: n, note }) });
      onDone(`已为 ${user.email} ${d.applied >= 0 ? "加" : "扣"} ${Math.abs(d.applied)} 积分，余额 ${num(d.balance)}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={`调积分 · ${user.email}`}
      description={`当前余额 ${num(user.credits)} 积分。正数为加，负数为扣（最多扣到 0）。`}
      footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" disabled={!valid || busy} onClick={save}>确认</Button></>}
    >
      <div className="space-y-3">
        <div className="grid grid-cols-[140px_1fr] gap-3">
          <Field label="积分"><Input type="number" placeholder="如 1000 或 -200" value={delta} onChange={(e) => setDelta(e.target.value)} /></Field>
          <Field label="备注（用户能在明细里看到）"><Input placeholder="如 内测赠送" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} /></Field>
        </div>
        {err && <Notice tone="error">{err}</Notice>}
        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-neutral-700"><ReceiptText className="size-3.5" aria-hidden />最近积分明细</p>
          {!txs ? (
            <Skeleton className="h-24" />
          ) : txs.length === 0 ? (
            <p className="text-xs text-neutral-500">暂无记录</p>
          ) : (
            <ul className="max-h-56 divide-y divide-neutral-100 overflow-y-auto rounded-lg border border-neutral-100 text-xs">
              {txs.map((t) => (
                <li key={t.id} className="flex items-center gap-2 px-3 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-neutral-700">{t.note || t.kind}</span>
                  <span className={cx("tabular-nums font-medium", t.delta >= 0 ? "text-green-600" : "text-neutral-900")}>{t.delta >= 0 ? "+" : ""}{t.delta}</span>
                  <span className="w-20 text-right tabular-nums text-neutral-400">{new Date(t.createdAt).toLocaleDateString("zh-CN")}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  );
}

function Codes({ codes, onDone }: { codes: Code[]; onDone: (msg: string) => void }) {
  const [credits, setCredits] = useState("1000");
  const [count, setCount] = useState("1");
  const [fresh, setFresh] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  async function make() {
    setBusy(true);
    try {
      const d = await j<{ codes: string[]; credits: number }>("/api/admin/redeem-codes", { method: "POST", body: JSON.stringify({ credits: Number(credits), count: Number(count) }) });
      setFresh(d.codes);
      onDone(`已生成 ${d.codes.length} 个充值码，每个 ${num(d.credits)} 积分`);
    } catch (e) {
      onDone((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <CardHeader icon={<Gift />} title="充值码" description="生成后发给用户，在「个人中心 → 兑换充值码」使用，每个码只能用一次" />
      <div className="space-y-3 p-4">
        <div className="flex items-end gap-2">
          <Field label="每个码积分" className="flex-1"><Input type="number" min={1} value={credits} onChange={(e) => setCredits(e.target.value)} /></Field>
          <Field label="数量" className="w-20"><Input type="number" min={1} max={50} value={count} onChange={(e) => setCount(e.target.value)} /></Field>
          <Button variant="primary" disabled={busy || !(Number(credits) >= 1) || !(Number(count) >= 1)} onClick={make}>生成</Button>
        </div>
        {fresh.length > 0 && (
          <div className="rounded-lg border border-teal-200 bg-teal-50 p-3">
            <div className="mb-1.5 flex items-center justify-between text-xs text-teal-800">
              <span>新生成的码</span>
              <Button size="xs" onClick={() => navigator.clipboard?.writeText(fresh.join("\n")).catch(() => {})}><Copy className="size-3.5" aria-hidden />复制全部</Button>
            </div>
            <p className="whitespace-pre-wrap break-all font-mono text-sm text-neutral-900">{fresh.join("\n")}</p>
          </div>
        )}
        {codes.length > 0 && (
          <ul className="max-h-64 divide-y divide-neutral-100 overflow-y-auto rounded-lg border border-neutral-100 text-xs">
            {codes.map((c) => (
              <li key={c.id} className="flex items-center gap-2 px-3 py-1.5">
                <span className="flex-1 font-mono text-neutral-800">{c.code}</span>
                <span className="tabular-nums text-neutral-600">{num(c.credits)}</span>
                <Badge tone={c.usedBy ? "neutral" : "teal"}>{c.usedBy ? "已使用" : "未使用"}</Badge>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

function Packages({ pkgs, onDone }: { pkgs: Pkg[]; onDone: (msg: string) => void }) {
  const [rows, setRows] = useState<Pkg[]>(pkgs);
  useEffect(() => setRows(pkgs), [pkgs]);
  const set = (id: string, patch: Partial<Pkg>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  async function save(p: Pkg) {
    try {
      await j("/api/admin/packages", { method: "PATCH", body: JSON.stringify(p) });
      onDone(`已保存「${p.name}」`);
    } catch (e) {
      onDone((e as Error).message);
    }
  }
  return (
    <Card>
      <CardHeader icon={<Package />} title="充值套餐" description="sohobot 参考价约 ¥0.07/积分。下架后用户看不到也买不了" />
      <ul className="divide-y divide-neutral-100">
        {rows.map((p) => {
          const orig = pkgs.find((x) => x.id === p.id);
          const dirty = JSON.stringify(orig) !== JSON.stringify(p);
          return (
            <li key={p.id} className="grid grid-cols-[1fr_96px_96px_auto_auto] items-end gap-2 px-4 py-3">
              <Field label="名称"><Input value={p.name} onChange={(e) => set(p.id, { name: e.target.value })} /></Field>
              <Field label="积分"><Input type="number" value={p.credits} onChange={(e) => set(p.id, { credits: Math.floor(Number(e.target.value) || 0) })} /></Field>
              <Field label="价格（元）"><Input type="number" step="0.01" value={p.priceCents / 100} onChange={(e) => set(p.id, { priceCents: Math.round((Number(e.target.value) || 0) * 100) })} /></Field>
              <div className="flex h-9 items-center"><Switch checked={p.active} onChange={(v: boolean) => set(p.id, { active: v })} label="上架" /></div>
              <Button size="sm" variant={dirty ? "primary" : "secondary"} disabled={!dirty} onClick={() => save(p)}>保存</Button>
              <p className="col-span-5 -mt-1 text-[11px] text-neutral-400 tabular-nums">约 ¥{p.credits ? (p.priceCents / 100 / p.credits).toFixed(3) : "—"}/积分</p>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

const STATUS_LABEL: Record<string, string> = { draft: "草稿", queued: "排队中", sending: "发送中", sent: "已发送", unknown: "结果未知", blocked: "已拦截", cancelled: "已取消", rejected: "已退回" };

function UserDrawer({ user, onClose }: { user: UserRow; onClose: () => void }) {
  const [d, setD] = useState<UserDetail | null>(null);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    j<UserDetail>(`/api/admin/users/${user.id}`).then(setD).catch((e) => setErr((e as Error).message));
  }, [user.id]);
  return (
    <Drawer open onClose={onClose} label="用户详情" width="max-w-2xl" title={user.email} meta={[user.name, user.company].filter(Boolean).join(" · ") || undefined}>
      <div className="px-5 py-4">
      {err && <Notice tone="error">{err}</Notice>}
      {!d ? (
        <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16" />)}</div>
      ) : (
        <div className="space-y-5 text-sm">
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
            {[
              ["已发", d.stats.sent],
              ["近 7 天", d.stats.sent7d],
              ["退信", d.stats.bounced],
              ["退信率", d.stats.bounceRate == null ? "—" : `${d.stats.bounceRate}%`],
              ["客户回复", d.stats.replies],
              ["待确认草稿", d.stats.drafts],
            ].map(([k, v]) => (
              <div key={String(k)} className={cx("rounded-lg border p-2", k === "退信率" && (d.stats.bounceRate ?? 0) >= d.stats.bounceThresholdPercent ? "border-red-200 bg-red-50" : "border-neutral-200")}>
                <p className="text-[11px] text-neutral-500">{k}</p>
                <p className="font-semibold tabular-nums text-neutral-900">{v}</p>
              </div>
            ))}
          </div>
          {(d.stats.bounceRate ?? 0) >= d.stats.bounceThresholdPercent && <Notice tone="error">该用户整体退信率已达到 {d.stats.bounceThresholdPercent}%，请查看各发件邮箱的退信和停用原因。</Notice>}

          <section>
            <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-neutral-700"><Building2 className="size-3.5" aria-hidden />公司 / 品牌（{d.companies.length}）</h3>
            {d.companies.length === 0 ? <p className="text-xs text-neutral-500">还没填公司资料</p> : (
              <ul className="space-y-2">
                {d.companies.map((c) => (
                  <li key={c.id} className="rounded-lg border border-neutral-200 p-3">
                    <p className="font-medium text-neutral-900">{c.name}{c.website && <span className="ml-2 text-xs font-normal text-teal-700">{c.website}</span>}</p>
                    <p className="mt-1 text-xs text-neutral-600"><b>产品：</b>{c.product || "—"}</p>
                    {c.description && <p className="mt-1 text-xs text-neutral-600"><b>介绍：</b>{c.description}</p>}
                    {c.advantage && <p className="mt-1 text-xs text-neutral-600"><b>优势（会写进信里）：</b>{c.advantage}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-neutral-700"><Mail className="size-3.5" aria-hidden />发信邮箱（{d.mailboxes.length}）<span className="font-normal text-neutral-400">授权码加密保存，这里不显示</span></h3>
            <ul className="divide-y divide-neutral-100 rounded-lg border border-neutral-200">
              {d.mailboxes.map((b) => (
                <li key={b.id} className="flex items-center gap-2 px-3 py-2 text-xs">
                  <span className="flex-1 truncate text-neutral-800">{b.email}<span className="text-neutral-400"> · {b.brands.join("、") || "未绑定品牌"} · 日上限 {b.dailyLimit}</span></span>
                  <Badge tone={b.paused ? "red" : b.configured ? "green" : "amber"} dot>{b.paused ? b.pauseReason || "已停用" : b.configured ? "已配置" : "缺授权码"}</Badge>
                </li>
              ))}
              {d.mailboxes.length === 0 && <li className="px-3 py-2 text-xs text-neutral-500">还没有</li>}
            </ul>
          </section>

          <section>
            <h3 className="mb-2 text-xs font-semibold text-neutral-700">托管任务（{d.campaigns.length}）</h3>
            <ul className="space-y-1 text-xs">
              {d.campaigns.map((c) => (
                <li key={c.id} className="flex gap-2 rounded border border-neutral-100 px-2 py-1.5">
                  <Badge tone={c.status === "running" ? "green" : "neutral"}>{c.status}</Badge>
                  <span className="flex-1 truncate">{c.brand || "—"} · {c.countries.join("、")} · {c.buyerTypes.join("、")}</span>
                  <span className="tabular-nums text-neutral-500">{c.creditsSpent} 积分</span>
                </li>
              ))}
              {d.campaigns.length === 0 && <li className="text-neutral-500">还没有</li>}
            </ul>
          </section>

          <section>
            <h3 className="mb-2 text-xs font-semibold text-neutral-700">最近 30 封邮件（点开看正文）</h3>
            <ul className="divide-y divide-neutral-100 rounded-lg border border-neutral-200">
              {d.recent.map((m) => (
                <li key={m.id} className="px-3 py-2 text-xs">
                  <button type="button" className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(open === m.id ? null : m.id)}>
                    <Badge tone={m.status === "sent" ? "green" : m.status === "blocked" ? "red" : "neutral"}>{STATUS_LABEL[m.status] || m.status}</Badge>
                    <span className="min-w-0 flex-1 truncate"><b className="text-neutral-800">{m.subject || "(无主题)"}</b> → {m.to}</span>
                    <span className="shrink-0 tabular-nums text-neutral-400">{new Date(m.sendingAt ?? m.createdAt).toLocaleDateString("zh-CN")}</span>
                  </button>
                  {open === m.id && (
                    <div className="mt-2 rounded bg-neutral-50 p-2">
                      <p className="text-neutral-500">发件：{m.from || "—"} · 品牌：{m.brand || "—"} · 来源：{m.origin || "手动"}{m.qualityScore != null ? ` · 质量分 ${m.qualityScore}` : ""}</p>
                      {m.error && <p className="mt-1 text-amber-700">{m.error}</p>}
                      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap font-sans text-neutral-800">{m.text}</pre>
                    </div>
                  )}
                </li>
              ))}
              {d.recent.length === 0 && <li className="px-3 py-2 text-xs text-neutral-500">还没有邮件</li>}
            </ul>
          </section>
        </div>
      )}
      </div>
    </Drawer>
  );
}
