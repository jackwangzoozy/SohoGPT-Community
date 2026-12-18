"use client";
import { useState } from "react";
import { warmupFormValues } from "@/lib/warmup-form";
import { Button, Field, Input } from "../components/ui";

type Mailbox = { id: string; email: string; skipWarmup?: boolean; overrideDailyLimit?: number };
/** 读同一表单当前值，一次保存；不在失焦和勾选时发送相互覆盖的旧快照。 */
export default function WarmupForm({ box, onSave }: { box: Mailbox; onSave: (values: ReturnType<typeof warmupFormValues>) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <form aria-label={`${box.email}发送额度`} className="p-3" onSubmit={async e => {
    e.preventDefault();
    if (busy) return;
    const values = warmupFormValues(box.id, new FormData(e.currentTarget));
    setBusy(true); setError("");
    try { await onSave(values); } catch { setError("保存失败，请重试"); } finally { setBusy(false); }
  }}>
    <fieldset disabled={busy} className="flex flex-wrap gap-3 items-center">
      <span>{box.email}</span>
      <label><input type="checkbox" name="skipWarmup" defaultChecked={box.skipWarmup ?? false} /> 跳过预热</label>
      <Field label="今日上限"><Input name="overrideDailyLimit" type="number" min={1} max={500} required defaultValue={box.overrideDailyLimit ?? 10} /></Field>
      <Button type="submit" loading={busy}>保存额度</Button>
    </fieldset>
    {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
  </form>;
}
