"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { ArrowDownLeft, ArrowUpRight, ChartNoAxesColumn, Coins, CreditCard, Gift, LoaderCircle, LogOut, MessageSquareText, Pencil, ReceiptText, Sparkles } from "lucide-react";
import { Button, Card, CardHeader, EmptyState, Input, Notice, PageHeader, Skeleton, cx, toneOf } from "../components/ui";
import { readCache, writeCache } from "../components/client-cache";

type Pkg = { id: string; name: string; credits: number; priceCents: number; active: boolean };
type ProfileData = { email: string; name: string; company: string; position: string };
type Metrics = { remainingCredits: number; consumedCredits: number; tokenTotal: number; conversationCount: number };
type Tx = { id: string; kind: string; delta: number; balanceAfter: number; note: string; label: string; detail: string; createdAt: string };
type ProfileCache = { profile: ProfileData; metrics: Metrics; packages: Pkg[]; transactions: Tx[] };

const EMPTY_PROFILE: ProfileData = { email: "", name: "", company: "", position: "" };
const EMPTY_METRICS: Metrics = { remainingCredits: 0, consumedCredits: 0, tokenTotal: 0, conversationCount: 0 };

export default function Profile() {
  const cached = readCache<ProfileCache>("profile-center");
  const [profile, setProfile] = useState(cached?.profile ?? EMPTY_PROFILE);
  const [metrics, setMetrics] = useState(cached?.metrics ?? EMPTY_METRICS);
  const [pkgs, setPkgs] = useState<Pkg[]>(cached?.packages ?? []);
  const [txs, setTxs] = useState<Tx[]>(cached?.transactions ?? []);
  const [code, setCode] = useState("");
  const [msg, setMsg] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState({ name: profile.name, company: profile.company, position: profile.position });
  const [paying, setPaying] = useState<{ orderId: string; qr: string; amountCents: number } | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => {
    if (pollRef.current) clearInterval(pollRef.current);
  }, []);

  const load = useCallback(async () => {
    const [packagesPayload, profilePayload] = await Promise.all([
      fetch("/api/billing/packages", { cache: "no-store" }).then((r) => r.json()),
      fetch("/api/profile", { cache: "no-store" }).then((r) => r.json()),
    ]);
    const payload: ProfileCache = {
      profile: profilePayload.profile ?? EMPTY_PROFILE,
      metrics: profilePayload.metrics ?? EMPTY_METRICS,
      packages: packagesPayload.packages ?? [],
      transactions: profilePayload.transactions ?? [],
    };
    setProfile(payload.profile);
    setMetrics(payload.metrics);
    setPkgs(payload.packages);
    setTxs(payload.transactions);
    setDraft({ name: payload.profile.name, company: payload.profile.company, position: payload.profile.position });
    writeCache("profile-center", payload);
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function buy(pkg: Pkg) {
    const r = await fetch("/api/billing/orders", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packageId: pkg.id, method: "wechat" }),
    });
    const d = await r.json();
    if (!r.ok) { setMsg(d.error || "下单失败"); return; }

    if (d.mode === "live" && d.codeUrl) {
      const qr = await QRCode.toDataURL(d.codeUrl, { width: 220, margin: 1 });
      setPaying({ orderId: d.orderId, qr, amountCents: d.amountCents });
      setMsg("");
      if (pollRef.current) clearInterval(pollRef.current);
      const started = Date.now();
      pollRef.current = setInterval(async () => {
        const s = await fetch(`/api/billing/orders/${d.orderId}`, { cache: "no-store" }).then((x) => x.json()).catch(() => null);
        const expired = Date.now() - started > 10 * 60_000;
        if (s?.status === "paid" || s?.status === "review" || expired) {
          if (pollRef.current) clearInterval(pollRef.current);
          setPaying(null);
          setMsg(s?.status === "paid" ? `已到账 +${s.credits} 积分` : s?.status === "review" ? "支付已收到，订单正在人工复核" : "二维码已过期，请重新下单");
          void load();
        }
      }, 2000);
      return;
    }

    const pay = await fetch(`/api/billing/orders/${d.orderId}`, { method: "POST" });
    const paid = await pay.json();
    if (!pay.ok) { setMsg(paid.error || "支付失败"); return; }
    setMsg(`已到账 +${paid.added} 积分（模拟支付，正式支付接入后替换）`);
    void load();
  }

  async function redeem() {
    const r = await fetch("/api/billing/redeem", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }),
    });
    const d = await r.json();
    setMsg(r.ok ? `兑换成功 +${d.added} 积分` : d.error || "兑换失败");
    if (r.ok) setCode("");
    void load();
  }

  async function saveProfile() {
    setSaving(true);
    const r = await fetch("/api/profile", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) });
    const d = await r.json();
    setSaving(false);
    if (!r.ok) { setMsg(d.error || "资料保存失败"); return; }
    setMsg("个人资料已保存");
    setEditing(false);
    await load();
    window.dispatchEvent(new Event("profile-updated"));
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    location.assign("/login");
  }

  const best = pkgs.reduce<Pkg | null>((b, p) => (!b || p.credits / p.priceCents > b.credits / b.priceCents ? p : b), null);
  const displayName = profile.name || profile.email.split("@")[0] || "系统管理员";
  const avatarText = displayName.trim().charAt(0).toUpperCase() || "A";
  const metricCards = [
    { label: "剩余积分", value: metrics.remainingCredits, hint: "企业积分账户可用额度", icon: Coins, featured: true },
    { label: "已消耗", value: metrics.consumedCredits, hint: "按实际扣分流水累计", icon: ChartNoAxesColumn, featured: false },
    { label: "Token 总量", value: metrics.tokenTotal, hint: "当前账户累计模型用量", icon: Sparkles, featured: false },
    { label: "对话次数", value: metrics.conversationCount, hint: "当前账户已记录的对话", icon: MessageSquareText, featured: false },
  ];

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <PageHeader
        title="个人中心"
        description="管理个人资料、充值积分，并查看每一笔真实消耗。"
        actions={<Button variant="secondary" size="sm" onClick={logout}><LogOut className="size-3.5" />退出登录</Button>}
      />

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center">
          <span className="flex size-14 shrink-0 items-center justify-center rounded-full bg-[#e5c08f] text-xl font-semibold text-[#182331]">{avatarText}</span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-lg font-semibold tracking-[-0.02em] text-neutral-900">{displayName}</h2>
            <p className="mt-0.5 truncate text-sm text-neutral-600">{profile.company || "尚未填写公司"} · {profile.position || "尚未填写职位"}</p>
            <p className="mt-1 truncate text-xs text-neutral-400">{profile.email}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onClick={() => setEditing((value) => !value)}><Pencil className="size-3.5" />编辑资料</Button>
          </div>
        </div>
        {editing ? (
          <form className="grid gap-3 border-t border-neutral-100 bg-neutral-50/60 p-5 sm:grid-cols-3" onSubmit={(event) => { event.preventDefault(); void saveProfile(); }}>
            <label className="space-y-1.5 text-xs font-medium text-neutral-700">显示昵称<Input value={draft.name} maxLength={60} onChange={(event) => setDraft((value) => ({ ...value, name: event.target.value }))} placeholder="例如 Jordan Chen" /></label>
            <label className="space-y-1.5 text-xs font-medium text-neutral-700">公司名称<Input value={draft.company} maxLength={160} onChange={(event) => setDraft((value) => ({ ...value, company: event.target.value }))} placeholder="例如 DEMOFEED" /></label>
            <label className="space-y-1.5 text-xs font-medium text-neutral-700">职位<Input value={draft.position} maxLength={90} onChange={(event) => setDraft((value) => ({ ...value, position: event.target.value }))} placeholder="例如 外贸经理" /></label>
            <div className="flex gap-2 sm:col-span-3 sm:justify-end"><Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>取消</Button><Button type="submit" size="sm" loading={saving}>保存资料</Button></div>
          </form>
        ) : null}
      </Card>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="账户用量概览">
        {metricCards.map((item) => {
          const Icon = item.icon;
          return (
            <div key={item.label} className={cx("min-h-[122px] rounded-[14px] border p-4", item.featured ? "border-[var(--navy)] bg-[var(--navy)] text-white" : "border-neutral-200 bg-surface text-neutral-900")}>
              <p className={cx("flex items-center gap-2 text-xs", item.featured ? "text-white/75" : "text-neutral-500")}><Icon className="size-3.5" />{item.label}</p>
              <p className="mt-3 text-[clamp(1.5rem,2.2vw,2rem)] font-semibold leading-none tracking-[-0.03em] tabular-nums">{item.value.toLocaleString("zh-CN")}</p>
              <p className={cx("mt-3 text-[11px]", item.featured ? "text-white/70" : "text-neutral-400")}>{item.hint}</p>
            </div>
          );
        })}
      </section>

      {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

      <Card>
        <CardHeader icon={<Gift />} title="兑换充值码" description="每个充值码只能使用一次，兑换成功后积分立即到账。" />
        <div className="flex flex-col gap-2 p-4 sm:flex-row">
          <Input className="font-mono uppercase sm:max-w-md" placeholder="输入充值码" value={code} onChange={(event) => setCode(event.target.value)} aria-label="充值码" />
          <Button variant="primary" onClick={redeem} disabled={!code.trim()}>兑换</Button>
        </div>
      </Card>

      <Card>
        <CardHeader icon={<CreditCard />} title="充值套餐" description="已配置微信支付时扫码支付，到账以支付平台回调为准；本地开发为模拟支付。" />
        <div className="p-4">
          {paying && (
            <div className="mb-4 flex flex-wrap items-center gap-4 rounded-xl border border-teal-200 bg-teal-50 p-4 animate-fade-in">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={paying.qr} alt="微信支付二维码" width={140} height={140} className="rounded-lg bg-surface p-1.5 shadow-sm" />
              <div className="text-sm">
                <p className="font-medium text-neutral-900">请用微信扫码支付 <span className="tabular-nums">¥{(paying.amountCents / 100).toFixed(2)}</span></p>
                <p className="mt-1 flex items-center gap-1.5 text-xs text-neutral-500"><LoaderCircle className="size-3.5 animate-spin" aria-hidden />等待支付结果，到账后自动刷新</p>
                <Button size="xs" className="mt-3" onClick={() => { if (pollRef.current) clearInterval(pollRef.current); setPaying(null); }}>关闭</Button>
              </div>
            </div>
          )}
          {pkgs.length === 0 ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-36" />)}</div>
          ) : (
            <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {pkgs.map((pkg) => {
                const isBest = best?.id === pkg.id && pkgs.length > 1;
                return (
                  <li key={pkg.id} className={cx("relative flex flex-col rounded-xl border p-4 transition hover:shadow-md", isBest ? "border-teal-500 ring-2 ring-teal-500/15" : "border-neutral-200")}>
                    {isBest && <span className="absolute -top-2.5 right-3 rounded-md bg-foreground px-1.5 py-0.5 text-[11px] font-semibold text-teal-400 shadow-sm">最划算</span>}
                    <p className="text-sm font-medium text-neutral-700">{pkg.name}</p>
                    <p className="mt-2 text-2xl font-semibold text-neutral-900 tabular-nums">{pkg.credits.toLocaleString("zh-CN")} <span className="text-sm font-normal text-neutral-500">积分</span></p>
                    <p className="mt-0.5 text-xs text-neutral-500 tabular-nums">¥{(pkg.priceCents / 100).toFixed(2)} · 约 ¥{(pkg.priceCents / 100 / pkg.credits * 100).toFixed(2)}/百积分</p>
                    <Button variant={isBest ? "primary" : "secondary"} size="sm" className="mt-4" onClick={() => buy(pkg)}>购买</Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader icon={<ReceiptText />} title="积分明细" />
        {txs.length === 0 ? (
          <EmptyState icon={<ReceiptText />} title="暂无记录" className="py-8" />
        ) : (
          <ul className="max-h-[480px] divide-y divide-neutral-100 overflow-y-auto">
            {txs.map((transaction) => (
              <li key={transaction.id} className="flex items-start gap-3 px-4 py-3 text-sm">
                <span className={cx("mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full", transaction.delta >= 0 ? "bg-green-50 text-green-600" : "bg-neutral-100 text-neutral-500")}>
                  {transaction.delta >= 0 ? <ArrowDownLeft className="size-3.5" aria-hidden /> : <ArrowUpRight className="size-3.5" aria-hidden />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-neutral-800">{transaction.label}</p>
                  {transaction.detail && transaction.detail !== transaction.label ? <p className="mt-0.5 truncate text-xs text-neutral-500" title={transaction.detail}>{transaction.detail}</p> : null}
                  <p className="mt-1 text-[11px] text-neutral-400 tabular-nums">{new Date(transaction.createdAt).toLocaleString("zh-CN")}</p>
                </div>
                <span className="shrink-0 text-right tabular-nums">
                  <span className={cx("block font-medium", transaction.delta >= 0 ? "text-green-600" : "text-neutral-900")}>{transaction.delta >= 0 ? "+" : ""}{transaction.delta}</span>
                  <span className="text-[11px] text-neutral-400">余 {transaction.balanceAfter}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
