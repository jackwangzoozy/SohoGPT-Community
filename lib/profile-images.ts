/**
 * 公司资料里的**图片**：抽出来 → 认出来 → 并进档案。
 *
 * 为什么单独一层：一份 B2B 手册里最值钱的往往是图片——证书扫描页、认证 Logo、
 * 检测报告首页。文字解析器对这些内容一无所获，于是「资料里有一页 CE 证书」
 * 这件事在档案里根本不存在。用户看到「资质认证：未填写」，会以为系统判断他没有认证，
 * 实际上系统只是没看图。
 *
 * 三道边界（参考产品用血换的，别顺手改掉）：
 *  1. **只取能用的**：解不出来的图跳过，绝不猜。一张被错误解码的图送去识别，
 *     结论会被当成事实写进档案——比不识别更糟。
 *  2. **识别必须有来源**：每张图带着「哪份文件、第几页」进识别，也带着这个来源回证据。
 *     没有来源的认证不写。
 *  3. **没配视觉模型就如实说没读**：不把「没看图」伪装成「图里没有」。
 */
import { visionStatus, readImages } from "./vision";
import type { Extracted } from "./company-intake";

/** 上游只吃这三种；webp 偶尔被拒，先照发，失败由调用方降级 */
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
/** 单次最多几张：一次请求塞太多图，上游容易 413，费用也按图涨 */
export const MAX_IMAGES = 6;
/** 单张上限 3MB（base64 之后约 4MB），再大上游会拒 */
const MAX_IMAGE_BYTES = 3_000_000;
/** 小于 6KB 几乎一定是图标/装饰，识别它只是浪费额度 */
const MIN_IMAGE_BYTES = 6_000;
/** PDF 只看前 20 页：证书一般在前面，整本几百页抽图会拖垮请求 */
const PDF_PAGES = 20;

export type CandidateImage = {
  /** 给人看的来源标签：「产品手册.pdf 第 3 页」 */
  label: string;
  file: string;
  page: number;
  mime: string;
  dataUrl: string;
  bytes: number;
};

export type CollectResult = { images: CandidateImage[]; skipped: number; note: string };

const empty = (note: string): CollectResult => ({ images: [], skipped: 0, note });

/** 字节数 → 该信哪个 mime（dataUrl 前缀是唯一可靠的来源） */
function mimeOfDataUrl(dataUrl: string) {
  const m = /^data:([^;,]+)[;,]/.exec(dataUrl);
  return (m?.[1] ?? "").toLowerCase();
}

function toCandidate(label: string, file: string, page: number, dataUrl: string): CandidateImage | null {
  const mime = mimeOfDataUrl(dataUrl);
  if (!IMAGE_MIME.has(mime)) return null;
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bytes = Math.floor((base64.length * 3) / 4);
  if (bytes < MIN_IMAGE_BYTES || bytes > MAX_IMAGE_BYTES) return null;
  return { label, file, page, mime, dataUrl, bytes };
}

/**
 * 从一份资料里抽候选图。
 *
 * 支持 PDF（内嵌图）、Word（word/media）、PPT（ppt/media）和图片文件本身。
 * 不另做「只收图片类资源」的限制：证书多半是 PDF 或 Word 里的一页，
 * 让用户先把那页导成图片再上传，是把系统的活推给用户。
 */
export async function collectImages(
  buffer: Buffer,
  filename: string,
  opts: { max?: number } = {},
): Promise<CollectResult> {
  const max = Math.max(1, opts.max ?? MAX_IMAGES);
  const ext = (filename.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase();
  const images: CandidateImage[] = [];
  let skipped = 0;

  const push = (candidate: CandidateImage | null) => {
    if (!candidate) {
      skipped += 1;
      return;
    }
    if (images.length >= max) {
      skipped += 1;
      return;
    }
    images.push(candidate);
  };

  try {
    if (ext === ".pdf") {
      const { PDFParse } = await import("pdf-parse");
      const parser = new PDFParse({ data: Uint8Array.from(buffer) });
      try {
        const result = await parser.getImage({ first: PDF_PAGES, imageThreshold: 160, imageBuffer: false, imageDataUrl: true });
        for (const page of result.pages) {
          for (const [i, image] of page.images.entries()) {
            const label = `${filename} 第 ${page.pageNumber} 页${page.images.length > 1 ? ` 第 ${i + 1} 张图` : ""}`;
            push(toCandidate(label, filename, page.pageNumber, image.dataUrl ?? ""));
          }
        }
      } finally {
        await parser.destroy().catch(() => undefined);
      }
      if (!images.length) return { images, skipped, note: skipped ? `PDF 里的 ${skipped} 张图都太小或格式不支持，没有可识别的` : "PDF 里没有内嵌图片" };
      return { images, skipped, note: `从 PDF 抽出 ${images.length} 张图` };
    }

    if (ext === ".docx" || ext === ".pptx") {
      const mod = await import("jszip");
      const zip = await (mod.default ?? mod).loadAsync(buffer);
      const prefix = ext === ".docx" ? "word/media/" : "ppt/media/";
      const names = Object.keys(zip.files)
        .filter((name) => name.startsWith(prefix) && !zip.files[name]?.dir)
        .sort();
      for (const [i, name] of names.entries()) {
        const bytes = await zip.file(name)?.async("uint8array");
        if (!bytes) continue;
        const mime = mimeFromExt(name);
        const dataUrl = bytes.length ? `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` : "";
        push(toCandidate(`${filename} 内嵌图片 ${i + 1}`, filename, 0, dataUrl));
      }
      if (!images.length) return { images, skipped, note: skipped ? `文档里的 ${skipped} 张图都太小或格式不支持，没有可识别的` : "文档里没有内嵌图片" };
      return { images, skipped, note: `从文档抽出 ${images.length} 张图` };
    }

    if (IMAGE_MIME.has(mimeFromExt(ext === ".jpg" ? ".jpeg" : ext))) {
      const dataUrl = `data:${mimeFromExt(ext === ".jpg" ? ".jpeg" : ext)};base64,${buffer.toString("base64")}`;
      push(toCandidate(filename, filename, 0, dataUrl));
      return images.length ? { images, skipped, note: "" } : { images, skipped, note: "这张图太小（小于 6KB），不识别" };
    }

    return empty("这类文件不抽图识别（只处理 PDF / Word / PPT 和图片）");
  } catch {
    return empty("这份资料里的图片没能抽出来（文件可能已加密或损坏）");
  }
}

function mimeFromExt(name: string) {
  const ext = (name.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  if (ext === "bmp") return "image/bmp";
  if (ext === "tiff" || ext === "tif") return "image/tiff";
  return `image/${ext || "unknown"}`;
}

/* ------------------------------ 识别 ------------------------------ */

export type RecognizedCert = { name: string; holder: string; number: string; expiry: string; scope: string; source: string };

export type RecognizedEntry = {
  index: number;
  readable: boolean;
  kind: "certificate" | "logo" | "document" | "product" | "other";
  text: string;
  certifications: { name: string; holder: string; number: string; expiry: string; scope: string }[];
  notes: string;
};

export type RecognizeResult =
  | { ok: true; entries: RecognizedEntry[]; model: string; images: number }
  | { ok: false; code: "quota" | "busy" | "config" | "upstream"; message: string };

/**
 * 逐张识别这些图，输出结构化 JSON。
 *
 * prompt 里把「不要猜」写在最前面：证书号猜错一个字符，写进档案就是一条假资质，
 * 而用户没有任何办法发现。
 */
export const PROFILE_IMAGE_PROMPT = [
  "下面附了几张来自公司资料的图片，按顺序编号（图1、图2……）。",
  "请逐张识别，只输出一个 JSON 对象，不要代码块包裹，不要任何解释：",
  '{"images":[{"index":1,"readable":true,"kind":"certificate|logo|document|product|other","text":"图上可辨认的文字","certifications":[{"name":"","holder":"","number":"","expiry":"","scope":""}],"notes":""}]}',
  "规则：",
  "1. 看不清就把 readable 设为 false，在 notes 里说明原因，**绝对不要猜测或补全**文字；",
  "2. certifications 只在图里确实是证书/检测报告时填写；证书编号、有效期、持证人必须图上清晰可见，看不到就留空字符串；",
  "3. 认证名称用国际通用写法（CE、RoHS、ISO 9001、FDA），公司名照抄原文；",
  "4. 产品照片、公司 Logo、场景图这类，kind 填 product 或 logo，certifications 留空数组，text 里写图上出现的文字（如型号）；",
  "5. 每张图都要出现一条记录，index 与图号一致。",
].join("\n");

export async function recognizeImages(images: CandidateImage[]): Promise<RecognizeResult> {
  if (!images.length) return { ok: false, code: "upstream", message: "没有可识别的图片" };
  const status = visionStatus();
  if (!status.available) return { ok: false, code: "config", message: status.reason };

  const result = await readImages(images.map((i) => i.dataUrl), PROFILE_IMAGE_PROMPT, { maxTokens: 3000 });
  if (!result.ok) return { ok: false, code: result.code, message: result.message };

  const parsed = parseJsonObject(result.text);
  if (!parsed) return { ok: false, code: "upstream", message: "图片识别结果不是合法 JSON" };
  const list = Array.isArray(parsed.images) ? parsed.images : [];
  const entries: RecognizedEntry[] = list.map((raw, i) => normalizeEntry(raw, i + 1));
  if (!entries.length) return { ok: false, code: "upstream", message: "图片识别没有返回逐张结果" };
  return { ok: true, entries, model: result.label, images: images.length };
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const str = (v: unknown, max = 300) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function normalizeEntry(raw: unknown, fallbackIndex: number): RecognizedEntry {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const kind = str(src.kind, 20).toLowerCase();
  const certs = Array.isArray(src.certifications) ? src.certifications : [];
  return {
    index: Number(src.index) || fallbackIndex,
    readable: src.readable !== false,
    kind: (["certificate", "logo", "document", "product", "other"].includes(kind) ? kind : "other") as RecognizedEntry["kind"],
    text: str(src.text, 4000),
    certifications: certs
      .map((c) => {
        const item = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
        return {
          name: str(item.name, 60),
          holder: str(item.holder, 120),
          number: str(item.number, 60),
          expiry: str(item.expiry, 40),
          scope: str(item.scope, 160),
        };
      })
      .filter((c) => c.name || c.number),
    notes: str(src.notes, 300),
  };
}

/* ------------------------------ 并进档案 ------------------------------ */

/** 认证名归一化后比对：ISO9001 / ISO 9001 / iso-9001 算同一个 */
const normCert = (value: string) => value.toLowerCase().replace(/[\s\-_.]/g, "");

/**
 * 把图片里认出的证书并进 `certifications`（逗号分隔的文本字段）。
 *
 * 只在原来没写认证时追加 —— 档案里已经有人工确认过的认证，就不拿机器识别的结果去动它，
 * 这是「只补空白、不覆盖」那条规则的一部分。识别结果仍然进 profileEvidence，
 * 让人能查到「这条是图里认出来的、出自哪一页」。
 */
export function mergeCertificates(
  existing: string,
  recognized: RecognizedCert[],
): { value: string; added: string[]; evidence: string[] } {
  const current = existing
    .split(/[、,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(current.map(normCert));

  const added: string[] = [];
  const evidence: string[] = [];
  for (const cert of recognized) {
    const name = cert.name.trim();
    if (!name) continue;
    const detail = [cert.holder, cert.number && `证书号 ${cert.number}`, cert.expiry && `有效期至 ${cert.expiry}`, cert.scope]
      .filter(Boolean)
      .join("、");
    // 证据先记：即使是重复的认证，图上多了一条「证书号」也是新信息
    evidence.push(`资质认证｜${cert.source}（图片识别）｜${name}${detail ? `：${detail}` : ""}`);
    if (seen.has(normCert(name))) continue;
    seen.add(normCert(name));
    added.push(name);
  }

  const next = [...current, ...added].join(", ").slice(0, 500);
  return { value: next, added, evidence: evidence.slice(0, 20) };
}

/** 把识别结果转成带来源的证书列表（source = 「文件 第 N 页」） */
export function certificatesFrom(entries: RecognizedEntry[], images: CandidateImage[]): RecognizedCert[] {
  const labelOf = (index: number) => images[index - 1]?.label ?? images[0]?.file ?? "资料内图片";
  return entries.flatMap((entry) =>
    entry.certifications.map((cert) => ({ ...cert, source: labelOf(entry.index) })),
  );
}

/**
 * 一次把「抽图 → 识别 → 合并」做完，给导入流程用。
 *
 * 返回的 `note` 是给用户看的一句话：抽到几张图、认出了什么、没配模型/额度用完时也要说清楚。
 */
export async function analyzeProfileImages(
  buffer: Buffer,
  filename: string,
  extracted: Extracted,
): Promise<{ note: string; certificates: number; model: string; error?: string }> {
  const collected = await collectImages(buffer, filename);
  if (!collected.images.length) return { note: collected.note, certificates: 0, model: "" };

  const status = visionStatus();
  if (!status.available) {
    return { note: `${collected.note}，但${status.reason}，图里的认证没有识别`, certificates: 0, model: "", error: status.reason };
  }

  const result = await recognizeImages(collected.images);
  if (!result.ok) {
    return { note: `${collected.note}，但${result.message}`, certificates: 0, model: "", error: result.message };
  }

  const certs = certificatesFrom(result.entries, collected.images);
  const merged = mergeCertificates(extracted.certifications ?? "", certs);
  if (merged.value) extracted.certifications = merged.value;
  if (merged.evidence.length) {
    extracted.profileEvidence = [...(extracted.profileEvidence ?? []), ...merged.evidence].slice(0, 20);
  }

  const kinds = result.entries.filter((e) => e.readable).map((e) => e.kind);
  const summary = kinds.length ? `，识别出 ${[...new Set(kinds)].join("/")}` : "，图里没认出可用信息";
  return {
    note: `${collected.note}（${result.model}）${summary}${merged.added.length ? `，补了 ${merged.added.length} 项认证` : ""}`,
    certificates: merged.added.length,
    model: result.model,
  };
}
