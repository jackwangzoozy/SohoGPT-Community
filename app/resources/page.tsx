"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, File as FileIcon, FileSpreadsheet, FileText, FolderOpen, Trash2, Upload } from "lucide-react";
import { readCache, writeCache } from "../components/client-cache";
import { companyQuery, useCurrentCompany } from "../components/company-context";
import { Badge, Button, Card, CardHeader, EmptyState, Notice, PageHeader, Progress, Skeleton, cx } from "../components/ui";
import { ACCEPT_DOCS, MAX_BUFFERED_BYTES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, formatBytes } from "@/lib/files-limits";

type FileRow = { id: string; name: string; size: number; mime: string; createdAt: string; textPreview?: string };

export default function ResourcesPage() {
  return <Resources />;
}

const iconFor = (name: string) =>
  /\.(xlsx?|csv|tsv)$/i.test(name) ? FileSpreadsheet : /\.(pdf|docx?|txt|md|json|log)$/i.test(name) ? FileText : FileIcon;

function Resources() {
  const { currentCompanyId, currentCompany, loaded: companiesLoaded } = useCurrentCompany();
  const cached = readCache<{ files: FileRow[]; used: number; limit: number }>(`files:${currentCompanyId}`);
  const [files, setFiles] = useState<FileRow[]>(cached?.files ?? []);
  const [loaded, setLoaded] = useState(Boolean(cached));
  const [used, setUsed] = useState(cached?.used ?? 0);
  const [limit, setLimit] = useState(cached?.limit ?? MAX_TOTAL_BYTES);
  const [err, setErr] = useState("");
  const [uploading, setUploading] = useState<{ name: string; pct: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    if (!companiesLoaded || !currentCompanyId) {
      if (companiesLoaded) { setFiles([]); setUsed(0); setLoaded(true); }
      return;
    }
    const query = companyQuery(currentCompanyId);
    const r = await fetch(`/api/files${query ? `?${query}` : ""}`, { cache: "no-store" });
    setLoaded(true);
    if (!r.ok) return;
    const d = await r.json();
    const payload = {
      files: (d.files ?? []) as FileRow[],
      used: (d.used ?? 0) as number,
      limit: (d.limit ?? MAX_TOTAL_BYTES) as number,
    };
    setFiles(payload.files);
    setUsed(payload.used);
    setLimit(payload.limit);
    writeCache(`files:${currentCompanyId}`, payload);
  }, [companiesLoaded, currentCompanyId]);
  useEffect(() => { void load(); }, [load]);

  /** 用 XHR 上传以拿到真实进度：≤32MB 走 multipart（顺手抽正文），更大的直传原始 body 流式落盘 */
  function upload(file: File) {
    setErr("");
    /**
     * 没选公司也允许上传，记为「未归属」（companyId 为空）。
     *
     * 以前这里直接 return 一句「请先在左侧添加并选择公司」，页头按钮还额外 disabled ——
     * 对新账号（一家公司都还没有）来说，资源库的上传按钮就是个死按钮，点了毫无反应。
     * 后端 GET 会把未归属文件一并列出（见 app/api/files/route.ts），所以文件不会「消失」。
     */
    if (file.size > MAX_FILE_BYTES) {
      setErr(`「${file.name}」有 ${formatBytes(file.size)}，单个文件不得超过 ${formatBytes(MAX_FILE_BYTES)}`);
      return;
    }
    const cid = currentCompanyId || "";
    const direct = file.size > MAX_BUFFERED_BYTES;
    const xhr = new XMLHttpRequest();
    setUploading({ name: file.name, pct: 0 });
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setUploading({ name: file.name, pct: Math.round((e.loaded / e.total) * 100) });
    };
    xhr.onload = () => {
      setUploading(null);
      let d: { error?: string } = {};
      try {
        d = JSON.parse(xhr.responseText) as { error?: string };
      } catch {
        /* ignore */
      }
      if (xhr.status < 200 || xhr.status >= 300) setErr(d.error || "上传失败");
      load();
    };
    xhr.onerror = () => {
      setUploading(null);
      setErr("网络异常，上传失败");
    };
    if (direct) {
      xhr.open("POST", "/api/files?direct=1");
      xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
      xhr.setRequestHeader("x-file-mime", file.type || "application/octet-stream");
      xhr.setRequestHeader("x-company-id", cid);
      xhr.send(file);
      return;
    }
    const fd = new FormData();
    fd.append("file", file);
    fd.append("companyId", cid);
    xhr.open("POST", "/api/files");
    xhr.send(fd);
  }

  async function del(f: FileRow) {
    if (!confirm(`删除「${f.name}」？`)) return;
    await fetch(`/api/files/${f.id}`, { method: "DELETE" });
    load();
  }

  const pct = (used / limit) * 100;

  return (
    <main className="mx-auto max-w-6xl space-y-5 p-6">
      <PageHeader
        title="资源库"
        description={`${currentCompany ? `当前公司：${currentCompany.name}。` : "未选择公司，上传的文件记为「未归属」。"} 单文件 ≤ ${formatBytes(MAX_FILE_BYTES)}，账号总量 ≤ ${formatBytes(MAX_TOTAL_BYTES)}。支持 Excel / Word / PDF / CSV / 文本和常见图片。`}
        actions={<Button variant="primary" icon={<Upload className="size-4" />} onClick={() => inputRef.current?.click()} disabled={Boolean(uploading)}>上传文件</Button>}
      />
      <input ref={inputRef} type="file" accept={ACCEPT_DOCS} className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />

      {companiesLoaded && !currentCompanyId && (
        <Notice>
          还没选公司：现在上传的文件会记为「未归属」（不绑定公司），之后任何公司的资源库里都能看到它们。
        </Notice>
      )}

      <Card>
        <div className="space-y-2 p-4">
          <div className="flex items-baseline justify-between text-sm">
            <span className="font-medium text-neutral-800">存储空间</span>
            <span className="text-neutral-500 tabular-nums">{formatBytes(used)} / {formatBytes(limit)}</span>
          </div>
          <Progress value={pct} tone={pct > 90 ? "red" : pct > 70 ? "amber" : "teal"} />
        </div>
      </Card>

      {err && <Notice tone="error" onClose={() => setErr("")}>{err}</Notice>}

      <Card>
        <CardHeader icon={<FolderOpen />} title="我的文件" description={`${files.length} 个文件`} />
        <div
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files?.[0]; if (f) upload(f); }}
          className={cx("m-4 rounded-xl border-2 border-dashed px-4 py-5 text-center transition-colors", dragOver ? "border-teal-500 bg-teal-50" : "border-neutral-200")}
        >
          {uploading ? (
            <div className="mx-auto max-w-sm space-y-2">
              <p className="truncate text-sm text-neutral-700">正在上传 {uploading.name}</p>
              <Progress value={uploading.pct} />
              <p className="text-xs text-neutral-500 tabular-nums">{uploading.pct}%{uploading.pct === 100 ? " · 正在保存…" : ""}</p>
            </div>
          ) : (
            <p className="text-sm text-neutral-500">
              把文件拖到这里，或 <button className="font-medium text-teal-700 hover:underline" onClick={() => inputRef.current?.click()}>选择文件</button>
            </p>
          )}
        </div>

        {!loaded ? (
          <div className="space-y-2 px-4 pb-4">{[0, 1].map((i) => <Skeleton key={i} className="h-12 w-full" />)}</div>
        ) : files.length === 0 ? (
          <EmptyState icon={<FolderOpen />} title="还没有文件" description="上传产品目录、报价单、公司介绍，AI 写信时可以直接引用" className="pt-2" />
        ) : (
          <ul className="divide-y divide-neutral-100 border-t border-neutral-100">
            {files.map((f) => {
              const Icon = iconFor(f.name);
              // AI 生成的效果图也进这个库：直接给缩略图，不然一堆 ai-xxx.jpg 根本分不清
              const isImage = f.mime.startsWith("image/");
              return (
                <li key={f.id} className="flex items-center gap-3 px-4 py-2.5 text-sm hover:bg-neutral-50/70">
                  {isImage ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={`/api/files/${f.id}`}
                      alt={f.name}
                      loading="lazy"
                      className="size-8 shrink-0 rounded-lg border border-neutral-200 bg-neutral-50 object-cover"
                    />
                  ) : (
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-500"><Icon className="size-4" aria-hidden /></span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-neutral-900">{f.name}</p>
                    <p className="truncate text-xs text-neutral-500">
                      <span className="tabular-nums">{formatBytes(f.size)}</span> · {new Date(f.createdAt).toLocaleDateString("zh-CN")}
                      {f.textPreview ? ` · ${f.textPreview.slice(0, 60)}` : ""}
                    </p>
                  </div>
                  {f.textPreview ? <Badge tone="green">已解析</Badge> : <Badge>未解析</Badge>}
                  <a href={`/api/files/${f.id}`} target="_blank" rel="noreferrer" className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-neutral-600 hover:bg-neutral-100">
                    <Download className="size-3" aria-hidden />下载
                  </a>
                  <Button size="xs" variant="ghost" className="text-red-600 hover:bg-red-50" icon={<Trash2 className="size-3" />} onClick={() => del(f)}>删除</Button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </main>
  );
}
