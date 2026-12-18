/**
 * 资源库（files 表 + 磁盘 data/files）的写入口径。
 *
 * 上限常量与 formatBytes 住在 lib/files-limits.ts（那边不依赖 node:fs，客户端也能 import），
 * 这里原样再导出，服务端代码继续从 "@/lib/files-store" 取就行。
 */
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { tenant } from "@/lib/tenancy";
import { MAX_BUFFERED_BYTES, MAX_EXCERPT_BYTES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, formatBytes } from "@/lib/files-limits";

export { MAX_BUFFERED_BYTES, MAX_EXCERPT_BYTES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, formatBytes };

export const filesDir = () => process.env.FILES_DIR || join(process.cwd(), "data", "files");

export class FileQuotaError extends Error {}

/**
 * 写一个文件进当前用户的资源库。超限抛 FileQuotaError（调用方翻成用户能看懂的话）。
 * `textExcerpt` 是给模型看的内容摘要：图片写提示词，文档写正文片段。
 */
export async function saveFileBytes(
  userId: string,
  input: { name: string; mime: string; bytes: Buffer; textExcerpt?: string; companyId?: string },
): Promise<{ id: string; size: number }> {
  const size = input.bytes.length;
  if (size <= 0) throw new FileQuotaError("空文件");
  if (size > MAX_FILE_BYTES) throw new FileQuotaError(`单个文件不得超过 ${formatBytes(MAX_FILE_BYTES)}`);

  const t = tenant(userId);
  const used = (await t.files.list()).reduce((n, f) => n + (f.size || 0), 0);
  if (used + size > MAX_TOTAL_BYTES) throw new FileQuotaError(`资源库总容量已达 ${formatBytes(MAX_TOTAL_BYTES)}，先在资源库里删掉一些文件`);

  const id = crypto.randomUUID();
  await mkdir(filesDir(), { recursive: true });
  await writeFile(join(filesDir(), id), input.bytes, { mode: 0o600 });
  await t.files.insert({
    id,
    companyId: input.companyId ?? "",
    name: input.name.slice(0, 180),
    size,
    mime: input.mime,
    storageKey: id,
    textExcerpt: (input.textExcerpt ?? "").slice(0, 4000),
    createdAt: new Date(),
  });
  return { id, size };
}

/**
 * 流式落盘版：视频/大 PDF 这类几百 MB 的文件不能先读进内存。
 *
 * 边写边计数，超限立刻中断并把半截临时文件删掉；校验全过之后才 rename 到最终位置，
 * 所以磁盘上不会留下「一半的文件 + 一条数据库记录」这种脏状态。
 * 大文件不抽正文（textExcerpt 留空），页面显示「未解析」是正常口径。
 */
export async function saveFileStream(
  userId: string,
  input: {
    name: string;
    mime: string;
    /** 客户端声明的体积，只用来提前拒绝；真实体积以写盘计数为准 */
    size?: number;
    body: ReadableStream<Uint8Array>;
    companyId?: string;
  },
): Promise<{ id: string; size: number }> {
  const t = tenant(userId);
  const used = (await t.files.list()).reduce((n, f) => n + (f.size || 0), 0);

  if (input.size && input.size > MAX_FILE_BYTES) throw new FileQuotaError(`单个文件不得超过 ${formatBytes(MAX_FILE_BYTES)}`);
  if (input.size && used + input.size > MAX_TOTAL_BYTES) {
    throw new FileQuotaError(`资源库总容量 ${formatBytes(MAX_TOTAL_BYTES)} 不够了，先在资源库里删掉一些文件`);
  }

  const id = crypto.randomUUID();
  await mkdir(filesDir(), { recursive: true });
  const tmp = join(filesDir(), `${id}.part`);
  let size = 0;

  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > MAX_FILE_BYTES) return cb(new FileQuotaError(`单个文件不得超过 ${formatBytes(MAX_FILE_BYTES)}`));
      if (used + size > MAX_TOTAL_BYTES) return cb(new FileQuotaError(`资源库总容量 ${formatBytes(MAX_TOTAL_BYTES)} 不够了，先在资源库里删掉一些文件`));
      cb(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(input.body as Parameters<typeof Readable.fromWeb>[0]), count, createWriteStream(tmp, { mode: 0o600 }));
    if (size <= 0) throw new FileQuotaError("空文件");
    await rename(tmp, join(filesDir(), id));
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e instanceof FileQuotaError ? e : new FileQuotaError(`上传中断：${e instanceof Error ? e.message : "未知错误"}`);
  }

  await t.files.insert({
    id,
    companyId: input.companyId ?? "",
    name: input.name.slice(0, 180),
    size,
    mime: input.mime || "application/octet-stream",
    storageKey: id,
    textExcerpt: "",
    createdAt: new Date(),
  });
  return { id, size };
}
