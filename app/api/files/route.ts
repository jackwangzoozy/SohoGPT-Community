import { authed, schema } from "@/lib/tenancy";
import { desc, eq, or } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { extractDocument, needsWholeFile, PARSE_MAX_BYTES } from "@/lib/parse-document";
import { describeImage } from "@/lib/vision";
import {
  FileQuotaError,
  MAX_BUFFERED_BYTES,
  MAX_EXCERPT_BYTES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  filesDir,
  formatBytes,
  saveFileBytes,
  saveFileStream,
} from "@/lib/files-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 上传/下载几百 MB 的文件时不能被 Next 的默认体大小限制拦住 */
export const maxDuration = 300;

/** 正文摘录入库的长度上限（与导入公司资料一致，够模型判断内容、又不会撑爆对话上下文） */
const EXCERPT_CHARS = 4000;

export const GET = authed(async ({ t, req }) => {
  const companyId = new URL(req.url).searchParams.get("companyId") ?? "";
  if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });
  const rows = (await t.files.list({
    /**
     * 选公司时把「未归属」（companyId 为空）的文件也带上。
     *
     * 不这么做会踩一个很难自查的坑：先上传文件、后创建公司/切换公司，文件就凭空消失 ——
     * 文件明明在库里、容量也照样占着，用户却怎么刷新都看不到。导入公司资料也是先落盘
     * 再决定归属，中途失败留下的就是这种未归属文件。
     */
    ...(companyId ? { where: or(eq(schema.files.companyId, companyId), eq(schema.files.companyId, "")) } : {}),
    orderBy: desc(schema.files.createdAt),
  })).map(({ textExcerpt, ...f }) => ({ ...f, textPreview: textExcerpt.slice(0, 200) }));
  const used = (await t.files.list()).reduce((n, f) => n + f.size, 0);
  return Response.json({
    files: rows,
    used,
    limit: MAX_TOTAL_BYTES,
    maxFile: MAX_FILE_BYTES,
    // 前端据此决定走 multipart 还是直传流（超过这条线再 multipart 就会把整个文件读进内存）
    buffered: MAX_BUFFERED_BYTES,
  });
});

/**
 * 两种上传姿势：
 * - 默认 multipart（小文件、聊天附件、签名图）：拿得到正文，顺手抽 textExcerpt。
 * - `?_direct=1` 原始 body + 三个头（大文件）：直接流式落盘，不进内存、不抽正文。
 */
export const POST = authed(async ({ t, req }) => {
  const url = new URL(req.url);
  const direct = url.searchParams.get("direct") === "1";
  const ct = req.headers.get("content-type") ?? "";

  if (direct || !ct.includes("multipart/form-data")) {
    const rawName = req.headers.get("x-file-name") ?? "";
    const name = (() => {
      try {
        return decodeURIComponent(rawName);
      } catch {
        return rawName;
      }
    })();
    if (!name) return Response.json({ error: "缺少文件名" }, { status: 400 });
    const companyId = req.headers.get("x-company-id") ?? "";
    if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });
    if (!req.body) return Response.json({ error: "缺少文件" }, { status: 400 });

    const declared = Number(req.headers.get("content-length") ?? 0) || undefined;
    try {
      const saved = await saveFileStream(t.userId, {
        name,
        mime: req.headers.get("x-file-mime") ?? "application/octet-stream",
        size: declared,
        body: req.body,
        companyId,
      });
      /**
       * 落盘字节数比 Content-Length 少 = 传输被截断（代理、断点、中间件克隆上限都会造成）。
       * 这种文件一定是坏的，不能当成功返回 —— 否则用户过几天才发现资源库里躺着一堆半截文件。
       */
      if (declared && saved.size < declared) {
        return Response.json(
          {
            error: `上传没有传完：只收到 ${formatBytes(saved.size)}，文件本身是 ${formatBytes(declared)}。请检查网络或代理后重试一次。`,
            id: saved.id,
            name,
            size: saved.size,
          },
          { status: 422 },
        );
      }
      /**
       * 大文件以前完全跳过抽正文，结果有两个连锁反应：
       * 资源库里永远挂「未解析」，AI 对话拿到的摘录是空串（只能回「该文件未解析为文本」）。
       * 用户看到的就是「传上去了但识别不了」。落盘完成后再读回来解析 —— 40MB 的 PDF
       * 实测 100 多毫秒，代价远小于「文件在库里却用不了」。
       * 超过 PARSE_MAX_BYTES（默认 64MB）仍然只存不解析，这是内存红线，不能为体验让步。
       */
      const excerpt = await excerptFromStored(saved.id, saved.size, name, req.headers.get("x-file-mime") ?? "");
      if (excerpt) await t.files.update(saved.id, { textExcerpt: excerpt }).catch(() => false);
      return Response.json({ ok: true, id: saved.id, name, size: saved.size, parsed: Boolean(excerpt) });
    } catch (e) {
      if (e instanceof FileQuotaError) return Response.json({ error: e.message }, { status: 413 });
      throw e;
    }
  }

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  const companyId = String(form?.get("companyId") ?? "");
  if (!(file instanceof File)) return Response.json({ error: "缺少文件" }, { status: 400 });
  if (file.size <= 0) return Response.json({ error: "空文件" }, { status: 400 });
  if (file.size > MAX_BUFFERED_BYTES) {
    return Response.json(
      { error: "这个接口单次最多 32MB，更大的文件请用直传（?_direct=1）" },
      { status: 413 },
    );
  }
  if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });

  const bytes = Buffer.from(await file.arrayBuffer());
  /**
   * 抽正文的上限按格式分：PDF/Word/Excel/PPT 必须整份解析（吃 PARSE_MAX_BYTES），
   * 文本类读前缀就够（MAX_EXCERPT_BYTES）。以前一律卡 5MB，导致「10MB 的报价单」
   * 这种完全正常的小文件也被记成「未解析」，对话里同样读不到。
   */
  const excerptCap = needsWholeFile(file.name) ? PARSE_MAX_BYTES : MAX_EXCERPT_BYTES;
  let textExcerpt =
    file.size <= excerptCap ? (await extractDocument(bytes, file.name)).text.trim().slice(0, EXCERPT_CHARS) : "";

  /**
   * 图片走视觉：解析层对图片永远返回空正文，之前聊天里贴图模型其实什么都没看见。
   * 识别失败不挡上传 —— 图片照常入库，摘要位置写清「未识别 + 原因」，
   * 让模型知道自己没看过，而不是以为看过了。
   */
  if (!textExcerpt) {
    const mime = file.type || mimeFromName(file.name);
    if (/^image\//i.test(mime)) {
      const seen = await describeImage(bytes, mime);
      textExcerpt = seen.ok ? `[图片内容] ${seen.text}` : `[图片未识别] ${seen.text}`;
    }
  }

  // 上限与落盘口径统一走 files-store：AI 生成的图片也从这里进库，两处不能各写一份
  try {
    const saved = await saveFileBytes(t.userId, {
      name: file.name,
      mime: file.type || "application/octet-stream",
      bytes,
      textExcerpt,
      companyId,
    });
    return Response.json({ ok: true, id: saved.id, name: file.name, size: saved.size });
  } catch (e) {
    if (e instanceof FileQuotaError) return Response.json({ error: e.message }, { status: 413 });
    throw e;
  }
});

/** 有些客户端不给 file.type（拖拽、部分浏览器），按扩展名兜一下 */
function mimeFromName(name: string) {
  const ext = (name.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  if (ext === "bmp") return "image/bmp";
  return "";
}

/**
 * 从已落盘的文件里抽一段正文，供资源库的「已解析」标记和 AI 对话引用。
 *
 * 上限分两种：容器类（PDF/Word/Excel/PPT）必须整份解析，所以吃到 `PARSE_MAX_BYTES`；
 * 文本类读前缀就够，用 `MAX_EXCERPT_BYTES`。超限就返回空串（只存不解析），这是内存红线。
 * 抽取失败也不抛错 —— 文件已经安全落盘了，只是这一次没摘录，不该让上传跟着失败。
 */
async function excerptFromStored(id: string, size: number, name: string, mimeHint: string): Promise<string> {
  const cap = needsWholeFile(name) ? PARSE_MAX_BYTES : MAX_EXCERPT_BYTES;
  if (size <= 0 || size > cap) return "";
  try {
    const bytes = await readFile(join(filesDir(), id));
    const mime = mimeHint || mimeFromName(name);
    if (/^image\//i.test(mime)) {
      const seen = await describeImage(bytes, mime);
      return (seen.ok ? `[图片内容] ${seen.text}` : `[图片未识别] ${seen.text}`).slice(0, EXCERPT_CHARS);
    }
    const doc = await extractDocument(bytes, name);
    return doc.text.trim().slice(0, EXCERPT_CHARS);
  } catch (e) {
    console.warn("[files] 抽正文失败:", name, (e as Error)?.message?.slice(0, 120));
    return "";
  }
}
