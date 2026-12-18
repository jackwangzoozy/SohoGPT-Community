"use client";

import { useState } from "react";
import { AtSign, Lock } from "lucide-react";
import AuthLayout from "../components/AuthLayout";
import { Button, Field, Input, Notice } from "../components/ui";

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const d = await r.json();
      if (!r.ok) {
        setErr(d.error || "登录失败");
        return;
      }
      const next = new URLSearchParams(location.search).get("next");
      location.assign(next && next.startsWith("/") && !next.startsWith("//") ? next : "/");
    } catch {
      setErr("网络错误");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout
      title="欢迎回来"
      subtitle="登录 SohoGPT2.0，继续推进你的海外客户开发。"
      footer={<>没有账号？<a href="/register" className="font-medium text-teal-700 hover:underline">免费注册</a></>}
    >
      <form onSubmit={submit} className="space-y-4">
        {err && <Notice tone="error">{err}</Notice>}
        <Field label="邮箱">
          <Input type="email" required autoComplete="email" icon={<AtSign />} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="your@email.com" autoFocus />
        </Field>
        <Field label="密码" hint={<a href="/reset-password" className="text-teal-700 hover:underline">忘记密码？</a>}>
          <Input type="password" required autoComplete="current-password" icon={<Lock />} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
        </Field>
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          {busy ? "登录中…" : "登录"}
        </Button>
      </form>
    </AuthLayout>
  );
}
