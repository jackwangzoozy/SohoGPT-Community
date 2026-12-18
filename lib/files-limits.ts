/**
 * 资源库的容量口径（纯常量，不碰 node:fs）。
 *
 * 单独拆一个文件是因为客户端页面也要用（`app/resources/page.tsx` 显示上限、决定是否走直传），
 * 而 `lib/files-store.ts` 里有 `node:fs`，客户端 import 会直接把构建搞挂。
 */

/** 单文件 1GB */
export const MAX_FILE_BYTES = 1024 * 1024 * 1024;
/** 账号总量 20GB */
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024 * 1024;
/** 走 multipart 缓冲的那条路（聊天附件、签名图、导入资料）的实际上限，避免把大文件读进内存 */
export const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
/** 超过这个体积就不抽正文了：解析层（lib/parse-document）自己也只吃 5MB */
export const MAX_EXCERPT_BYTES = 5 * 1024 * 1024;

/** 资源库收的文件类型（input accept 与提示文案共用） */
export const ACCEPT_DOCS = [
  ".xlsx",
  ".xls",
  ".csv",
  ".tsv",
  ".docx",
  ".doc",
  ".pdf",
  ".txt",
  ".md",
  ".json",
  ".log",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
].join(",");

/** 15 MB / 1.2 GB 这样的展示口径，页面与报错共用 */
export function formatBytes(n: number) {
  if (n >= 1024 ** 3) {
    const gb = n / 1024 ** 3;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
  }
  const mb = n / 1024 / 1024;
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}
