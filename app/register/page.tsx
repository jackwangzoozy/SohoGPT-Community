"use client";

import { useEffect, useState } from "react";
import { AtSign, Briefcase, Building2, Lock, ShieldCheck, User } from "lucide-react";
import AuthLayout from "../components/AuthLayout";
import { Button, Field, Input, Notice } from "../components/ui";

export default function RegisterPage() {
  const [f, setF] = useState({ name: "", company: "", position: "", email: "", password: "", code: "" });
  const [err, setErr] = useState("");
  const [info, setInfo] = useState("");
  const [busy, setBusy] = useState(false);
  /** 服务器要求邮箱验证码时才显示验证码框 */
  const [needCode, setNeedCode] = useState(false);
  const [wait, setWait] = useState(0);
  const [sending, setSending] = useState(false);
  useEffect(() => {
    fetch("/api/auth/send-code", { cache: "no-store" }).then((r) => r.json()).then((d) => setNeedCode(Boolean(d.required))).catch(() => {});
  }, []);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  async function sendCode() {
    setErr("");
    setInfo("");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim())) {
      setErr("请先填写正确的邮箱");
      return;
    }
    setSending(true);
    try {
      const r = await fetch("/api/auth/send-code", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: f.email }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error || "验证码发送失败");
        return;
      }
      setInfo("验证码已发送，请查收邮箱（没收到看看垃圾箱）");
      setWait(d.cooldownSec || 60);
    } catch {
      setErr("网络错误");
    } finally {
      setSending(false);
    }
  }
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setF((p) => ({ ...p, [k]: e.target.value }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const r = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(f),
      });
      const d = await r.json();
      if (!r.ok) {
        setErr(d.error || "注册失败");
        return;
      }
      location.assign("/");
    } catch {
      setErr("网络错误");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout
      title="创建账号"
      subtitle="几分钟完成设置，让 AI 帮你开发海外客户。"
      footer={<>已有账号？<a href="/login" className="font-medium text-teal-700 hover:underline">登录</a></>}
    >
      <form onSubmit={submit} className="space-y-3.5">
        {err && <Notice tone="error">{err}</Notice>}
        {info && !err && <Notice tone="success">{info}</Notice>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="姓名"><Input required icon={<User />} value={f.name} onChange={set("name")} autoComplete="name" autoFocus /></Field>
          <Field label="职位"><Input icon={<Briefcase />} value={f.position} onChange={set("position")} placeholder="选填" /></Field>
        </div>
        <Field label="公司"><Input required icon={<Building2 />} value={f.company} onChange={set("company")} autoComplete="organization" /></Field>
        <Field label="邮箱"><Input type="email" required icon={<AtSign />} value={f.email} onChange={set("email")} autoComplete="email" placeholder="your@email.com" /></Field>
        {needCode && (
          <Field label="邮箱验证码">
            <div className="flex gap-2">
              <Input required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} icon={<ShieldCheck />} value={f.code} onChange={set("code")} placeholder="6 位数字" autoComplete="one-time-code" />
              <Button type="button" onClick={sendCode} disabled={wait > 0 || sending} className="shrink-0">
                {wait > 0 ? `${wait} 秒后重发` : sending ? "发送中…" : "获取验证码"}
              </Button>
            </div>
          </Field>
        )}
        <Field label="密码" hint="至少 6 位"><Input type="password" required minLength={6} icon={<Lock />} value={f.password} onChange={set("password")} autoComplete="new-password" /></Field>
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          {busy ? "创建中…" : "创建账号"}
        </Button>
      </form>
    </AuthLayout>
  );
}
