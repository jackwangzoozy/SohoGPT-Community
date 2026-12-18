"use client";

import { useEffect, useState } from "react";
import { AtSign, Lock, ShieldCheck } from "lucide-react";
import AuthLayout from "../components/AuthLayout";
import { Button, Field, Input, Notice } from "../components/ui";

export default function ResetPasswordPage() {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [info, setInfo] = useState("");
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(0);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  async function sendCode() {
    setErr("");
    setInfo("");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setErr("请先填写注册时用的邮箱");
      return;
    }
    const r = await fetch("/api/auth/send-code", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, purpose: "reset" }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      setErr(d.error || "验证码发送失败");
      return;
    }
    setInfo("如果这个邮箱已注册，验证码已发送，请查收（没收到看看垃圾箱）");
    setWait(d.cooldownSec || 60);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const r = await fetch("/api/auth/reset-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, code, password }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error || "重置失败");
        return;
      }
      setDone(true);
    } catch {
      setErr("网络错误");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout
      title="重置密码"
      subtitle="用注册邮箱收验证码，设置新密码。"
      footer={<>想起来了？<a href="/login" className="font-medium text-teal-700 hover:underline">去登录</a></>}
    >
      {done ? (
        <div className="space-y-4">
          <Notice tone="success">密码已重置，请用新密码登录。</Notice>
          <Button variant="primary" className="w-full" onClick={() => location.assign("/login")}>去登录</Button>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          {err && <Notice tone="error">{err}</Notice>}
          {info && !err && <Notice tone="success">{info}</Notice>}
          <Field label="邮箱"><Input type="email" required icon={<AtSign />} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="your@email.com" autoFocus /></Field>
          <Field label="邮箱验证码">
            <div className="flex gap-2">
              <Input required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} icon={<ShieldCheck />} value={code} onChange={(e) => setCode(e.target.value)} placeholder="6 位数字" autoComplete="one-time-code" />
              <Button type="button" onClick={sendCode} disabled={wait > 0} className="shrink-0">{wait > 0 ? `${wait} 秒后重发` : "获取验证码"}</Button>
            </div>
          </Field>
          <Field label="新密码" hint="至少 6 位"><Input type="password" required minLength={6} icon={<Lock />} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></Field>
          <Button type="submit" variant="primary" className="w-full" loading={busy}>{busy ? "提交中…" : "重置密码"}</Button>
        </form>
      )}
    </AuthLayout>
  );
}
