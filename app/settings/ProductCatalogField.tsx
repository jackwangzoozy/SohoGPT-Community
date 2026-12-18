"use client";

import { useRef, useState } from "react";
import { ProductCatalogSchema, type ProductFact } from "@/lib/product-catalog";
import { mergeCommercialPolicy, type CommercialPolicy } from "@/lib/commercial-policy";
import { Button, Field, Input, Select, Textarea } from "../components/ui";

export default function ProductCatalogField({ value, companyName, currentPolicy, onChange, onPolicyChange }: { value: ProductFact[]; companyName: string; currentPolicy: Partial<CommercialPolicy>; onChange: (products: ProductFact[]) => void; onPolicyChange: (policy: CommercialPolicy) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const patch = (index: number, changes: Partial<ProductFact>) => onChange(value.map((p, i) => i === index ? { ...p, status: "needs_review", ...changes } : p));
  const importFile = async (selected?: File) => {
    if (!selected) return;
    setError("");
    try {
      if (selected.size > 1024 * 1024) throw new Error("产品资料不能超过 1 MB");
      const data: unknown = JSON.parse(await selected.text());
      const pack = data as { brand?: string; commercialPolicy?: unknown; productCatalog?: unknown };
      if (!Array.isArray(data) && pack?.brand && pack.brand.trim().toLowerCase() !== companyName.trim().toLowerCase()) throw new Error(`这份资料属于 ${pack.brand}，请切换到对应公司后导入`);
      const rows = ProductCatalogSchema.parse(Array.isArray(data) ? data : (data as { productCatalog?: unknown })?.productCatalog);
      const policy = !Array.isArray(data) && pack?.commercialPolicy ? mergeCommercialPolicy(currentPolicy, pack.commercialPolicy as Partial<CommercialPolicy>) : null;
      const known = new Set(value.map(p => p.sku.toLowerCase()));
      const merged = [...value, ...rows.filter(p => !known.has(p.sku.toLowerCase()))];
      onChange(ProductCatalogSchema.parse(merged));
      if (policy) onPolicyChange(policy);
    } catch (e) {
      setError(e instanceof Error ? e.message : "资料读取失败");
    } finally { if (file.current) file.current.value = ""; }
  };
  return <div className="sm:col-span-2 rounded-xl border border-[var(--border)] p-3">
    <div className="flex flex-wrap items-center gap-2">
      <p className="mr-auto text-sm font-medium">产品与采购条件</p>
      <input ref={file} type="file" accept=".json,application/json" className="hidden" onChange={e => void importFile(e.target.files?.[0])} />
      <Button size="xs" variant="ghost" onClick={() => file.current?.click()}>导入已整理的产品资料</Button>
      <Button size="xs" onClick={() => onChange([...value, { sku: "", name: "", productLine: "", aliases: [], material: "", wholesaleMoq: null, customMoq: null, leadTimeDays: null, price: null, certifications: [], sourceDocument: "", sourcePage: 1, sourceQuote: "", productUrl: "", linkStatus: "unresolved", status: "needs_review" }])}>添加产品</Button>
    </div>
    <p className="mt-1 text-xs text-neutral-500">只引用已核实产品。批发与定制起订量分别填写，未知条件留空。导入只补新 SKU，已有产品保留；核对后点击公司卡片的保存。</p>
    {error && <p role="alert" className="mt-2 text-xs text-red-600">{error}</p>}
    <div className="mt-3 max-h-[520px] space-y-2 overflow-y-auto">
      {!value.length && <p className="py-3 text-xs text-neutral-500">还没有型号资料，可先添加正在推广的产品。</p>}
      {value.map((p, index) => <details key={index} className="rounded-lg border border-[var(--border)] p-2.5">
        <summary className="cursor-pointer text-xs"><span className="font-medium">{p.sku || "新产品"}</span> · {p.name || "填写产品名称"} <span className="text-neutral-500">· {p.status === "verified" ? "已核实" : "待核实"}{p.wholesaleMoq ? ` · 批发 ${p.wholesaleMoq} 件起` : ""}</span></summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label="SKU"><Input value={p.sku} onChange={e => patch(index, { sku: e.target.value })} /></Field>
          <Field label="产品名称"><Input value={p.name} onChange={e => patch(index, { name: e.target.value })} /></Field>
          <Field label="所属产品线"><Input value={p.productLine} onChange={e => patch(index, { productLine: e.target.value })} /></Field>
          <Field label="产品线别名" hint="与托管任务中的中文或英文产品名对应，逗号分隔"><Input value={p.aliases.join(", ")} onChange={e => patch(index, { aliases: e.target.value.split(/[,，、]/).map(s => s.trim()).filter(Boolean) })} /></Field>
          <Field label="批发 MOQ"><Input type="number" min={1} value={p.wholesaleMoq ?? ""} onChange={e => patch(index, { wholesaleMoq: e.target.value ? Number(e.target.value) : null })} /></Field>
          <Field label="定制 MOQ"><Input type="number" min={1} value={p.customMoq ?? ""} onChange={e => patch(index, { customMoq: e.target.value ? Number(e.target.value) : null })} /></Field>
          <Field label="材质"><Input value={p.material} onChange={e => patch(index, { material: e.target.value })} /></Field>
          <Field label="已核实交期（天）"><Input type="number" min={1} value={p.leadTimeDays ?? ""} onChange={e => patch(index, { leadTimeDays: e.target.value ? Number(e.target.value) : null })} /></Field>
          <Field label="有效报价单价"><Input type="number" min={0.01} step="any" value={p.price?.amount ?? ""} onChange={e => patch(index, { price: e.target.value ? { amount: Number(e.target.value), currency: p.price?.currency ?? "USD", validUntil: p.price?.validUntil ?? "" } : null })} /></Field>
          {p.price && <>
            <Field label="报价币种"><Select value={p.price.currency} onChange={e => patch(index, { price: { ...p.price!, currency: e.target.value as NonNullable<ProductFact["price"]>["currency"] } })}>{["USD", "EUR", "GBP", "CNY"].map(c => <option key={c}>{c}</option>)}</Select></Field>
            <Field label="报价有效期"><Input type="date" value={p.price.validUntil} onChange={e => patch(index, { price: { ...p.price!, validUntil: e.target.value } })} /></Field>
          </>}
          <Field label="该型号的认证" hint="须有该型号的对应证据，不能仅凭公司证书"><Input value={p.certifications.join(", ")} onChange={e => patch(index, { certifications: e.target.value.split(/[,，、]/).map(s => s.trim()).filter(Boolean) })} /></Field>
          <Field label="资料名称"><Input value={p.sourceDocument} onChange={e => patch(index, { sourceDocument: e.target.value, sourceHash: undefined })} /></Field>
          <Field label="资料页码"><Input type="number" min={1} value={p.sourcePage} onChange={e => patch(index, { sourcePage: Number(e.target.value) })} /></Field>
          <Field label="产品网页"><Input value={p.productUrl} onChange={e => patch(index, { productUrl: e.target.value, linkStatus: "mapped_unverified" })} /></Field>
          <Field label="来源原文" className="sm:col-span-2"><Textarea rows={2} value={p.sourceQuote} onChange={e => patch(index, { sourceQuote: e.target.value, sourceHash: undefined })} /></Field>
          <Field label="参数核实状态"><Select value={p.status} onChange={e => patch(index, { status: e.target.value as ProductFact["status"] })}><option value="needs_review">待核实，不引用</option><option value="verified">已核实，可以引用</option></Select></Field>
          <Field label="链接状态"><Select value={p.linkStatus} onChange={e => patch(index, { linkStatus: e.target.value as ProductFact["linkStatus"], status: p.status })}><option value="unresolved">未确认链接</option><option value="mapped_unverified">已有映射，未验证网页</option><option value="verified">网页已验证</option></Select></Field>
        </div>
        <div className="mt-3 flex justify-end"><Button size="xs" variant="ghost" onClick={() => onChange(value.filter((_, i) => i !== index))}>移除此产品</Button></div>
      </details>)}
    </div>
  </div>;
}
