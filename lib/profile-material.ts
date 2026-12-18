/** 建档和公司资料导入共用完整文件正文；资源库的 4k 预览不能代替整份资料。 */
import { open } from "node:fs/promises";
import { join } from "node:path";
import { filesDir, MAX_EXCERPT_BYTES, formatBytes } from "./files-store";
import { extractDocument, needsWholeFile, PARSE_MAX_BYTES } from "./parse-document";
import { readImages, SCAN_PROMPT } from "./vision";

export type ProfileAttachment = { id: string; name: string; size: number; textExcerpt?: string };
export type ProfileMaterial = { name: string; text: string; note: string; scanned: boolean; bytes: Buffer | null };

/** 调用方必须先用租户仓库检查文件归属。磁盘路径只用服务端生成的 UUID。 */
export async function readProfileMaterial(file: ProfileAttachment): Promise<ProfileMaterial> {
  const empty = (note: string): ProfileMaterial => ({ name: file.name, text: "", note, scanned: false, bytes: null });
  if (!/^[a-f0-9-]{36}$/i.test(file.id)) return empty("文件编号无效");
  const whole = needsWholeFile(file.name);
  if (whole && file.size > PARSE_MAX_BYTES) return empty(`文件已保存，但超过 ${formatBytes(PARSE_MAX_BYTES)} 的正文解析上限`);
  const cap = whole ? file.size : Math.min(file.size, MAX_EXCERPT_BYTES);
  if (cap <= 0) return empty("空文件，没有可识别的正文");
  try {
    const handle = await open(join(filesDir(), file.id), "r");
    let bytes: Buffer;
    try {
      bytes = Buffer.alloc(cap);
      let offset = 0;
      while (offset < cap) {
        const result = await handle.read(bytes, offset, cap - offset, offset);
        if (!result.bytesRead) break;
        offset += result.bytesRead;
      }
      bytes = bytes.subarray(0, offset);
      if (whole && offset < file.size) return empty("文件没有传完整，请重新上传");
    } finally { await handle.close(); }
    const parsed = await extractDocument(bytes, file.name, {
      ocr: async (images) => {
        const seen = await readImages(images, SCAN_PROMPT);
        return seen.ok ? { text: seen.text, note: `${seen.label} 已识别扫描内容` } : { text: "", note: seen.message };
      },
    });
    return { name: file.name, text: parsed.text, note: parsed.note, scanned: parsed.scanned, bytes };
  } catch {
    // 文件丢失时只用已经识别成功的摘录，失败提示不是公司资料。
    const excerpt = file.textExcerpt?.trim() || "";
    const usable = excerpt && !/^\[图片未识别\]/.test(excerpt);
    return { ...empty(usable ? "文件原件暂不可读，本次仅使用已保存的正文摘录" : "文件暂不可读，请重新上传"), text: usable ? excerpt : "" };
  }
}
