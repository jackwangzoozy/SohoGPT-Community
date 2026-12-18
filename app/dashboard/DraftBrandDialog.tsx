"use client";

import { useEffect, useState } from "react";
import { Button, Modal, Notice, Select } from "../components/ui";

export default function DraftBrandDialog({ customerId, onClose }: { customerId: string; onClose: () => void }) {
  const [brands, setBrands] = useState<{ id: string; name: string }[]>([]);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/settings", { signal: controller.signal, cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error("读取品牌失败");
      const { companies } = await response.json();
      setBrands(companies);
      if (!companies.length) setError("请先在「公司管理」添加品牌");
    }).catch(() => { if (!controller.signal.aborted) setError("读取品牌失败，请重试"); });
    return () => controller.abort();
  }, []);
  async function draft() {
    setBusy(true);
    try {
      const response = await fetch("/api/drafts", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, companyId: selected }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "起草失败");
      const query = result.id ? new URLSearchParams({ draft: result.id }) :
        new URLSearchParams({ to: result.to, subject: result.subject, text: result.body, companyId: selected });
      location.assign("/emails?" + query);
    } catch (e) {
      setError(e instanceof Error ? e.message : "起草失败");
      setBusy(false);
    }
  }
  return <Modal open onClose={onClose} dismissible={!busy} title="选择发信品牌"
    footer={<Button disabled={!selected || busy} loading={busy} onClick={draft}>起草开发信</Button>}>
    <Select aria-label="发信品牌" value={selected} onChange={(e) => setSelected(e.target.value)}>
      <option value="">请选择品牌</option>
      {brands.map((brand) => <option key={brand.id} value={brand.id}>{brand.name}</option>)}
    </Select>
    {error && <Notice tone="error">{error}</Notice>}
  </Modal>;
}
