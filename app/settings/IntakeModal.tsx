"use client";

import { useRef, useState } from "react";
import { FileText, Loader2, Sparkles, Upload } from "lucide-react";
import { Button, Modal, Textarea, cx } from "../components/ui";
import { MAX_FILE_BYTES, MAX_TOTAL_BYTES, formatBytes } from "@/lib/files-limits";

/**
 * 「填入 / 导入公司资料自动填写」弹窗。
 *
 * 对齐 sohogpt 的「导入当前公司资料」：文件 + 粘贴文字 / 官网 → 服务端抽出正文 →
 * AI 结构化 → 只补空白字段。目标是新建一家还是补当前公司，由服务端按
 * 现有档案的就绪度和公司名比对判断（见 lib/company-intake.ts 的 decideIntakeTarget）。
 *
 * 两条与容量相关的口径：
 *  - 上限直接读 `lib/files-limits` 的常量（单文件 1GB / 账号 20GB），与资源库共用一套额度，
 *    不在页面上另写一份数字 —— 两处各写一份，迟早会有一处是错的；
 *  - 大文件走**直传**（原始 body + 请求头），不用 FormData：FormData 会把整份文件读进内存，
 *    1GB 的文件在浏览器里先把内存打满，上传还没开始就崩了。顺带用 XHR 拿上传进度。
 */

export type IntakeResponse = {
  ok: boolean;
  mode: "create" | "update";
  companyId: string;
  name: string;
  reason: string;
  filled: string[];
  skipped: string[];
  chars: number;
  file?: { id: string; name: string; size: number };
  site?: { url: string; ok: boolean; pages: number; chars: number; note: string };
  scanned?: boolean;
  note?: string;
};

const ACCEPT = ".pdf,.docx,.pptx,.xlsx,.xls,.csv,.tsv,.txt,.md,.log,.json,.html,.htm,.rtf,.png,.jpg,.jpeg,.webp";

/** 服务端两种失败形态都带 error；成功时是 IntakeResponse */
type IntakeBody = Partial<IntakeResponse> & {
  id?: string;
  error?: string;
  stored?: { id: string; name: string; size: number };
  scanned?: boolean;
};

/** 上传进度回调版 POST：一次把整个文件当 body 发出去，浏览器边读边发，不进内存 */
function uploadWithProgress(
  url: string,
  file: File,
  headers: Record<string, string>,
  onProgress: (percent: number) => void,
): Promise<{ status: number; body: IntakeBody }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let body: IntakeBody = {};
      try {
        body = JSON.parse(xhr.responseText) as IntakeBody;
      } catch {
        /* 服务端 5xx 时可能返回 HTML，当成空对象，下面按状态码报错 */
      }
      resolve({ status: xhr.status, body });
    };
    xhr.onerror = () => reject(new Error("network"));
    xhr.onabort = () => reject(new Error("aborted"));
    xhr.send(file);
  });
}

export default function IntakeModal({
  open,
  onClose,
  companyId,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  companyId: string;
  onDone: (result: IntakeResponse) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  // 上传后识别失败可重试，复用资源 id，避免同一文件重复占容量。
  const [uploadedId, setUploadedId] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  /** 上传百分比；100 之后表示「文件已到服务端，正在识别」 */
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const reset = () => {
    setFile(null);
    setUploadedId("");
    setText("");
    setError("");
    setBusy(false);
    setPercent(0);
    if (input.current) input.current.value = "";
  };

  const close = () => {
    if (busy) return;
    reset();
    onClose();
  };

  const pick = (picked: File | null | undefined) => {
    if (!picked || busy) return;
    if (picked.size > MAX_FILE_BYTES) {
      setError(`单个文件不得超过 ${formatBytes(MAX_FILE_BYTES)}，这份是 ${formatBytes(picked.size)}。`);
      return;
    }
    setError("");
    setFile(picked);
    setUploadedId("");
  };

  const submit = async () => {
    if (busy) return;
    if (!file && !text.trim()) {
      setError("请上传公司资料，或粘贴资料文字 / 官网链接；也可以一起提供。");
      return;
    }
    setBusy(true);
    setError("");
    setPercent(0);
    try {
      let fileId = uploadedId;
      if (file && !fileId) {
        const result = await uploadWithProgress(
          "/api/files?direct=1",
          file,
          {
            "Content-Type": "application/octet-stream",
            "x-file-name": encodeURIComponent(file.name),
            "x-file-mime": file.type || "application/octet-stream",
            "x-company-id": companyId,
          },
          setPercent,
        );
        if (result.status < 200 || result.status >= 300 || !result.body.id) {
          setError(result.body.error || "文件上传失败，请重试。");
          return;
        }
        fileId = result.body.id;
        setUploadedId(fileId);
      }
      setPercent(100);
      const response = await fetch("/api/company/intake", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, companyId, fileId: fileId || undefined }),
      });
      const status = response.status;
      const data: IntakeBody = await response.json().catch(() => ({}));
      if (status < 200 || status >= 300) {
        setError(data.error || "识别失败，请稍后重试。");
        return;
      }
      reset();
      onDone(data as IntakeResponse);
    } catch {
      setError("网络出错，识别没有完成。文件较大时请保持页面打开，稍后再试一次。");
    } finally {
      setBusy(false);
    }
  };

  /** 上传阶段和识别阶段分开说：1GB 的文件传几分钟是正常的，不说清楚会被当成卡死 */
  const stage = !busy
    ? ""
    : file && !uploadedId && percent < 100
      ? `正在上传… ${percent}%`
      : "正在合并识别资料…（有官网时会遍历相关页面）";

  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      dismissible={!busy}
      title="导入公司资料"
      description={`支持 PDF / Word / PowerPoint / Excel / CSV / TXT / HTML，单份不超过 ${formatBytes(MAX_FILE_BYTES)}（与资源库共用 ${formatBytes(MAX_TOTAL_BYTES)} 账号容量）；扫描版 PDF 也能导入，配了视觉模型会自动识图。识别结果只补空白字段，已有内容不会被覆盖。`}
      footer={
        <>
          <Button onClick={reset} disabled={busy}>清空</Button>
          <Button variant="primary" icon={busy ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />} onClick={submit} disabled={busy}>
            {busy ? "正在识别…" : "从资料识别并填入空白字段"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); pick(e.dataTransfer.files?.[0]); }}
          className={cx(
            "rounded-xl border border-dashed px-4 py-6 text-center transition-colors",
            dragging ? "border-[#0f5c46] bg-[#f1f7f4]" : "border-[#d6d3ca] bg-[#fbfaf7]",
          )}
        >
          <input
            ref={input}
            type="file"
            accept={ACCEPT}
            className="hidden"
            onChange={(e) => pick(e.target.files?.[0])}
          />
          <Button icon={<Upload className="size-4" />} onClick={() => input.current?.click()} disabled={busy}>
            {file ? "重新选择文件" : "选择文件"}
          </Button>
          <p className="mt-2 text-[11.5px] text-neutral-500">
            或把文件拖到这里（单个文件上限 {formatBytes(MAX_FILE_BYTES)}，账号总量 {formatBytes(MAX_TOTAL_BYTES)}）
          </p>
          <p className="mt-0.5 text-[11px] text-neutral-400">
            {file
              ? `已选择：${file.name} · ${formatBytes(file.size)}`
              : "旧版 .doc 不支持，请用 Word 另存为 .docx 或 PDF 再导入"}
          </p>
          {busy && (
            <div className="mx-auto mt-3 max-w-sm">
              <div className="h-1.5 overflow-hidden rounded-full bg-[#e6e4dc]">
                <div className="h-full rounded-full bg-[#0f5c46] transition-[width] duration-200" style={{ width: `${percent}%` }} />
              </div>
              <p className="mt-1.5 text-[11px] text-[#0f5c46] tabular-nums">{stage}</p>
            </div>
          )}
        </div>

        <div>
          <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-neutral-700">
            <FileText className="size-3.5 text-neutral-400" aria-hidden />
            粘贴资料文字 / 官网链接（可与文件一起提供）
          </div>
          <Textarea
            rows={6}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={"公司名称：...\n主营产品：...\n核心优势：...\n官网：https://..."}
            disabled={busy}
          />
          <p className="mt-1 text-[11px] text-neutral-400">文件和文字会一起识别；提供官网链接后，会遍历首页及相关内页，合并资料后只补空白字段。</p>
        </div>

        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-600">{error}</p>}
      </div>
    </Modal>
  );
}
