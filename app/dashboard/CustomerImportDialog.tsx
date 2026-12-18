"use client";

import { useMemo, useRef, useState } from "react";
import { Button, Field, Input, Modal, Notice, Select } from "../components/ui";
import { CUSTOMER_FIELDS, IMPORT_BATCH_SIZE, IMPORT_FILE_BYTES, IMPORT_ROW_LIMIT, guessColumns, guessHeaderRow, importSummary, mapImportRows,
  type ColumnMapping, type ImportRowResult } from "@/lib/customer-import";
import { readCustomerSheets, type CustomerImportSheet } from "@/lib/customer-import-file";

export default function CustomerImportDialog({ companyId, companyName, onClose, onImported }: {
  companyId: string; companyName: string; onClose: () => void; onImported: () => void;
}) {
  const [sheets, setSheets] = useState<CustomerImportSheet[]>([]);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [header, setHeader] = useState(0);
  const [mapping, setMapping] = useState<ColumnMapping>(() => guessColumns([]));
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [results, setResults] = useState<ImportRowResult[]>([]);
  const [cursor, setCursor] = useState(0);
  const [started, setStarted] = useState(false);
  const stop = useRef(false);
  const sheet = sheets[sheetIndex];
  const preview = useMemo(() => sheet ? mapImportRows(sheet.rows, header, mapping, `${fileName} / ${sheet.name}`) : [], [sheet, header, mapping, fileName]);
  const valid = preview.filter(r => !r.error);
  const summary = importSummary(results);
  const done = started && cursor >= valid.length;
  const hasIdentity = [mapping.companyName, mapping.email, mapping.website].some(i => i >= 0);

  function chooseSheet(index: number) {
    const h = guessHeaderRow(sheets[index].rows);
    setSheetIndex(index); setHeader(h); setMapping(guessColumns(sheets[index].rows[h] || []));
  }
  async function read(file: File | undefined) {
    if (!file) return;
    setError(""); setSheets([]); setResults([]); setStarted(false); setCursor(0);
    if (!/\.(xlsx|csv)$/i.test(file.name)) { setError("请选择 .xlsx 或 .csv 文件"); return; }
    if (file.size > IMPORT_FILE_BYTES) { setError("名单文件不能超过 10 MB，请拆分后导入"); return; }
    setReading(true);
    try {
      const next = await readCustomerSheets(await file.arrayBuffer(), file.name);
      setSheets(next); setFileName(file.name); setSheetIndex(0);
      const h = guessHeaderRow(next[0].rows); setHeader(h); setMapping(guessColumns(next[0].rows[h] || []));
    } catch (e) { setError(e instanceof Error ? e.message : "文件读取失败，请检查文件是否损坏或加密"); }
    finally { setReading(false); }
  }
  async function run() {
    if (busy || !valid.length || valid.length > IMPORT_ROW_LIMIT) return;
    stop.current = false; setStopping(false); setBusy(true); setError("");
    let at = cursor;
    if (!started) {
      setStarted(true);
      setResults(preview.filter(r => r.error).map(r => ({ row: r.row, status: "invalid", reason: r.error })));
    }
    try {
      while (at < valid.length && !stop.current) {
        const chunk = valid.slice(at, at + IMPORT_BATCH_SIZE);
        const response = await fetch("/api/customers", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "import", companyId, rows: chunk.map(r => ({ ...r.input, rowNumber: r.row })) }) });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "这一批没有确认导入结果");
        if (!Array.isArray(data.results) || data.results.length !== chunk.length) throw new Error("服务器未返回完整导入结果，请核对后继续");
        setResults(prev => [...prev, ...data.results]);
        at += chunk.length; setCursor(at);
      }
    } catch (e) { setError(`${e instanceof Error ? e.message : "网络异常，未能确认当前批次结果"}。已确认的记录保留，可点“继续导入”；重复资料会跳过。`); }
    finally { setBusy(false); setStopping(false); onImported(); }
  }
  function downloadResults() {
    const text = ["原始行号\t结果\t原因", ...results.map(r => `${r.row}\t${r.status === "added" ? "新增" : r.status === "duplicate" ? "重复" : "异常"}\t${r.reason.replace(/[\r\n\t]/g, " ")}`)].join("\n");
    const url = URL.createObjectURL(new Blob(["\ufeff", text], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = "客户导入结果.txt"; a.click(); URL.revokeObjectURL(url);
  }
  return <Modal open onClose={onClose} dismissible={!busy && !reading} size="lg" title="批量导入客户"
    description={`导入到「${companyName}」。支持 Excel (.xlsx) 和 CSV，单文件不超过 10 MB，每张表最多 10,000 条。`}
    footer={<>
      {results.length > 0 && <Button onClick={downloadResults}>下载结果</Button>}
      {busy ? <Button disabled={stopping} onClick={() => { stop.current = true; setStopping(true); }}>{stopping ? "等待本批结束…" : "处理完本批后暂停"}</Button> : <Button onClick={onClose}>{started ? "关闭" : "取消"}</Button>}
      {!done && <Button variant="primary" loading={busy || reading} disabled={busy || reading || !hasIdentity || !valid.length || preview.length > IMPORT_ROW_LIMIT}
        onClick={() => void run()}>{started ? "继续导入" : "确认导入"}</Button>}
    </>}>
    <div className="space-y-4">
      <Notice tone="warning">导入本身不会写信或发信。正在运行的托管任务仍可能选取新线索；如果只想手动开发，请先暂停相关托管任务。</Notice>
      <Field label="选择客户名单"><Input type="file" accept=".xlsx,.csv" disabled={busy || reading || started} onChange={e => void read(e.target.files?.[0])} /></Field>
      {sheet && <>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="工作表"><Select value={sheetIndex} disabled={started} onChange={e => chooseSheet(Number(e.target.value))}>
            {sheets.map((s, i) => <option value={i} key={s.name}>{s.name}</option>)}
          </Select></Field>
          <Field label="表头所在行"><Input type="number" min={1} max={sheet.rows.length} value={header + 1} disabled={started}
            onChange={e => { const h = Math.max(0, Math.min(sheet.rows.length - 1, Number(e.target.value) - 1)); setHeader(h); setMapping(guessColumns(sheet.rows[h] || [])); }} /></Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {CUSTOMER_FIELDS.map(([f, label]) => <Field label={label} key={f}><Select value={mapping[f]} disabled={started}
            onChange={e => setMapping(prev => ({ ...prev, [f]: Number(e.target.value) }))}>
            <option value={-1}>不导入此字段</option>
            {(sheet.rows[header] || []).map((h, i) => <option key={i} value={i}>{i + 1}. {String(h || "未命名列")}</option>)}
          </Select></Field>)}
        </div>
        <p className="text-xs text-neutral-600">联系人可以留空。邮箱每家公司只选一个地址；原始各列会保留在备注中。重复客户只关联当前品牌，不覆盖原资料。</p>
        {!hasIdentity && <Notice tone="error">请至少对应公司名、官网或邮箱中的一列。</Notice>}
        {preview.length > IMPORT_ROW_LIMIT && <Notice tone="error">超过 10,000 条，请拆分后导入。</Notice>}
        <p className="text-sm text-neutral-700">共 {preview.length} 条，可导入 {valid.length} 条，异常 {preview.length - valid.length} 条。</p>
        <div className="overflow-x-auto rounded-lg border border-neutral-200">
          <table className="w-full min-w-[520px] text-left text-xs"><caption className="px-3 py-2 text-left text-neutral-600">前 5 条预览</caption>
            <thead className="bg-neutral-50"><tr>{["原始行", "公司", "联系人", "邮箱", "检查"].map(s => <th className="px-3 py-2" key={s}>{s}</th>)}</tr></thead>
            <tbody>{preview.slice(0, 5).map(r => <tr key={r.row} className="border-t border-neutral-100">
              <td className="px-3 py-2">{r.row}</td><td className="px-3 py-2">{r.input.companyName || "—"}</td>
              <td className="px-3 py-2">{r.input.contactName || "—"}</td><td className="px-3 py-2 break-all">{r.input.email || "—"}</td>
              <td className="px-3 py-2">{r.error || "可导入"}</td>
            </tr>)}</tbody></table>
        </div>
        {preview.some(r => r.error) && !started && <details className="text-xs text-neutral-600"><summary className="cursor-pointer">查看异常行（导入时会跳过）</summary>
          <ul className="mt-2 max-h-36 space-y-1 overflow-auto">{preview.filter(r => r.error).map(r => <li key={r.row}>第 {r.row} 行：{r.error}</li>)}</ul>
        </details>}
      </>}
      {started && <div role="status" aria-live="polite" className="space-y-2 text-sm">
        <p>{busy ? "正在导入" : done ? "导入结束" : "导入已暂停"}，已确认 {cursor} / {valid.length} 条可导入记录。</p>
        <p>新增 {summary.added}，重复 {summary.duplicate}，异常 {summary.invalid}。</p>
        {results.some(r => r.status !== "added") && <details className="text-xs"><summary className="cursor-pointer">查看重复和异常原因</summary>
          <ul className="mt-2 max-h-40 space-y-1 overflow-auto">{results.filter(r => r.status !== "added").map(r => <li key={r.row}>第 {r.row} 行：{r.reason}</li>)}</ul>
        </details>}
      </div>}
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  </Modal>;
}
