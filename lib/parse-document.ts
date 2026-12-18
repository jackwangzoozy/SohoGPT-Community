import { extname } from "node:path";
import { MAX_EXCERPT_BYTES } from "./files-limits";

/**
 * 文档正文抽取（Node.js 服务端，只从内存 Buffer 抽，不读写临时文件）。
 *
 * 两个入口，别混用：
 *  - `extractText(buffer, filename)`：老口径，超 5MB 直接返回空串、只给正文。资源库的
 *    textExcerpt、聊天附件都走它，行为一个字都不能变（tests/parse-document.test.ts 钉着）。
 *  - `extractDocument(buffer, filename, opts)`：带「读到了什么 / 为什么没读到」的结果对象。
 *    导入公司资料走它 —— 它要能区分「扫描件没文字层」和「格式不支持」，
 *    否则只能像以前那样一律报「扫描版 PDF 读不出来」，把解析器的缺陷算到用户头上。
 *
 * 大小口径（导入资料的上限是单文件 1GB / 账号 20GB，见 lib/files-limits.ts）：
 *  - 文本类（txt/md/csv/json/html/rtf…）读前缀就够，5MB 足够装下 6 万字。
 *  - 容器类（pdf/docx/pptx/xlsx）**必须整份**才有意义：PDF 的 xref 在文件末尾，
 *    ZIP 的中央目录也在末尾，截断前缀只会得到一个坏文件。所以这类文件的解析上限
 *    单独设 `PARSE_MAX_BYTES`（默认 64MB），超了就不解析、只存档并如实说明。
 */

/** 老口径的正文上限（UTF-16 code units），与 textExcerpt.slice 的语义一致 */
export const MAX_CHARS = 60_000;

/**
 * 容器类格式的解析上限。默认 64MB：pdfjs / SheetJS 会把整份文档读进内存，
 * 一台 2C4G 的机器上再大就不是「慢一点」而是直接 OOM。
 * 部署环境内存充裕可以调大，调大前先想清楚并发。
 */
export const PARSE_MAX_BYTES = Math.max(1, Number(process.env.SOHOGPT_INTAKE_PARSE_MAX_MB || 64)) * 1024 * 1024;

/** 扫描件识别最多送几页给视觉模型：按页计费，整本几百页送上去是灾难 */
const OCR_PAGES = Math.max(1, Math.min(40, Number(process.env.SOHOGPT_INTAKE_OCR_PAGES || 8)));

/** 文本类格式：读前缀即可，改不了正文语义 */
const TEXTUAL = new Set([".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".log", ".html", ".htm", ".rtf"]);

/** 这些格式必须整份解析，不能截断 */
const CONTAINER = new Set([".pdf", ".docx", ".pptx", ".xlsx", ".xls", ".png", ".jpg", ".jpeg", ".webp"]);
/** 图片文件整份送识别，但太大上游不收；超过就当没读到 */
const IMAGE_FILE_MAX_BYTES = 4_000_000;

export type ExtractOptions = {
  maxChars?: number;
  /**
   * 扫描件识别：给定若干页的 data URL，返回识别出的文字。
   * 不传（或返回空 text）= 没有可用的视觉能力，此时 `scanned` 仍为 true，由调用方如实报。
   * `note` 用于把「额度用完 / 没认出」这类原因带到页面上。
   */
  ocr?: (images: string[]) => Promise<{ text: string; note?: string }>;
};

export type ExtractResult = {
  text: string;
  /** 有没有读到能拿去喂模型的文字 */
  readable: boolean;
  /** 图片型 / 扫描件：没有文字层。true 但 text 有内容 = OCR 成功了 */
  scanned: boolean;
  /** PDF 总页数，其它格式为 0 */
  pages: number;
  /** 给用户看的一句话，说明读到了什么、或者为什么没读到 */
  note: string;
};

const ok = (text: string, note = ""): ExtractResult => ({
  text,
  readable: text.trim().length >= 20,
  scanned: false,
  pages: 0,
  note,
});

const none = (note: string, extra: Partial<ExtractResult> = {}): ExtractResult => ({
  text: "",
  readable: false,
  scanned: false,
  pages: 0,
  note,
  ...extra,
});

/** 文件是不是「必须整份才能解析」的那类，调用方据此决定读多少字节进内存 */
export function needsWholeFile(filename: string) {
  return CONTAINER.has(extname(filename).toLowerCase());
}

export function isTextualFormat(filename: string) {
  return TEXTUAL.has(extname(filename).toLowerCase());
}

/** 老入口：超 5MB 或读不出就返回空串，绝不抛错。行为保持不变。 */
export async function extractText(buffer: Buffer, filename: string): Promise<string> {
  if (buffer.length === 0) return "";
  if (buffer.length > MAX_EXCERPT_BYTES) {
    console.warn("[extractText] File exceeds 5 MiB; returning empty text.");
    return "";
  }
  return (await extractDocument(buffer, filename)).text;
}

/** 完整入口：返回正文 + 判定结果 + 一句人话 */
export async function extractDocument(buffer: Buffer, filename: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const maxChars = Math.max(1, opts.maxChars ?? MAX_CHARS);
  if (buffer.length === 0) return none("空文件");
  const ext = extname(filename).toLowerCase();

  switch (ext) {
    case ".pdf":
      return pdfText(buffer, maxChars, opts);
    case ".docx":
      return docxText(buffer, maxChars);
    case ".pptx":
      return pptxText(buffer, maxChars);
    case ".xlsx":
    case ".xls":
      return sheetText(buffer, maxChars);
    case ".txt":
    case ".md":
    case ".markdown":
    case ".csv":
    case ".tsv":
    case ".json":
    case ".log":
      return ok(buffer.toString("utf8").slice(0, maxChars));
    case ".html":
    case ".htm":
      return ok(stripHtml(buffer.toString("utf8")).slice(0, maxChars));
    case ".rtf":
      return ok(rtfText(buffer.toString("utf8")).slice(0, maxChars));
    case ".doc":
      // 旧版 .doc 是 OLE 复合文档，mammoth 读不了；与其吐一句「扫描件」让用户反复重传，
      // 不如直接告诉他怎么转格式（对齐参考产品 documents.mjs 的措辞）。
      return none("旧版 .doc 读不出来，请用 Word 另存为 .docx 或 PDF 再导入");
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".webp":
      // 用户手里最常见的其实就是一张证书照片。它和扫描件是同一种东西：没有文字层，
      // 只能交给视觉模型转录 —— 所以走同一个 ocr 钩子，而不是报「不支持的类型」。
      return imageFileText(buffer, ext, maxChars, opts);
    default:
      return none(`不支持的文件类型：${ext || "无扩展名"}`);
  }
}

/** 图片文件：整张送视觉模型转录，`scanned` 标记为 true（调用方据此说明「是认出来的」） */
async function imageFileText(buffer: Buffer, ext: string, maxChars: number, opts: ExtractOptions): Promise<ExtractResult> {
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  const why = "这是一张图片，没有文字层";
  if (buffer.length > IMAGE_FILE_MAX_BYTES) {
    return none(`图片超过 ${Math.round(IMAGE_FILE_MAX_BYTES / 1024 / 1024)}MB，没有识别`, { scanned: true, pages: 1 });
  }
  if (!opts.ocr) return none(why, { scanned: true, pages: 1 });
  try {
    const outcome = await opts.ocr([`data:${mime};base64,${buffer.toString("base64")}`]);
    const text = (outcome.text ?? "").trim().slice(0, maxChars);
    const note = outcome.note ?? "";
    if (!text) return none(note || `${why}，视觉模型这次也没认出文字`, { scanned: true, pages: 1 });
    return { text, readable: true, scanned: true, pages: 1, note: note || "图片，已用视觉模型转录" };
  } catch (e) {
    return none(`${why}；视觉识别没成功：${(e as Error)?.message?.slice(0, 120) || "未知原因"}`, { scanned: true, pages: 1 });
  }
}

/* ------------------------------ PDF ------------------------------ */

/**
 * PDF 的三种「打不开」，用户要做的事完全不同，所以必须先区分再报：
 *
 * - 不是 PDF：开头 1KB 里没有 `%PDF-`。常见于把 .doc / .html 改扩展名，报「损坏」会让人反复重传。
 * - 没下载完整：末尾 2KB 里既没有 `%%EOF` 也没有 `startxref`。PDF 的交叉引用表在文件末尾，
 *   少一个字节都解不开；下载被中断、网盘只给了预览分片、复制到一半，都会长这样。
 *   这类必须让用户「重新下载」，而不是「换个格式试试」。
 * - 有密码：文件里带 `/Encrypt`。得先解除保护。
 *
 * 剩下的才是真正的「结构损坏」，那种情况把库的原始报错带出来更有用。
 */
export type PdfDefect = "not-pdf" | "truncated" | "encrypted" | null;

export function inspectPdf(buffer: Buffer): PdfDefect {
  const head = buffer.subarray(0, 1024);
  if (!head.includes(Buffer.from("%PDF-"))) return "not-pdf";
  const tail = buffer.subarray(Math.max(0, buffer.length - 2048));
  const hasTrailer = tail.includes(Buffer.from("%%EOF")) || tail.includes(Buffer.from("startxref"));
  if (!hasTrailer) return "truncated";
  if (buffer.includes(Buffer.from("/Encrypt"))) return "encrypted";
  return null;
}

const PDF_DEFECT_NOTE: Record<Exclude<PdfDefect, null>, string> = {
  "not-pdf": "这个文件不是 PDF（开头没有 %PDF 标记），可能只是把别的文件改了扩展名",
  truncated:
    "这份 PDF 没有下载完整：文件缺少结尾的 %%EOF / xref 标记，下载或复制时被截断了。请重新下载（或从原处另存一份）再上传",
  encrypted: "这份 PDF 有密码保护，请先解除加密（另存为无密码的副本）再上传",
};

async function pdfText(buffer: Buffer, maxChars: number, opts: ExtractOptions): Promise<ExtractResult> {
  // 先做结构体检：截断/加密/非 PDF 都有明确的下一步动作，不必等解析库抛错再说
  const defect = inspectPdf(buffer);
  if (defect) return none(PDF_DEFECT_NOTE[defect]);

  let destroy: (() => Promise<void>) | null = null;
  try {
    const { PDFParse } = await import("pdf-parse");
    // pdfjs 会转移底层 ArrayBuffer（拿走后调用方的 Buffer 就废了），必须复制一份
    const parser = new PDFParse({ data: Uint8Array.from(buffer) });
    destroy = () => parser.destroy();
    const result = await parser.getText({ pageJoiner: "\n" });
    const text = result.text.slice(0, maxChars);
    const pages = result.total ?? result.pages.length ?? 0;
    /**
     * 「有文字层」的判定不能用一个固定字数：一页 9 个字的报价单是正常文件，
     * 十页扫描件上也只有页码那几个字。按页给一个下限 —— 每页 8 字，
     * 但最多 40 字（页数多不代表正文多，扫描件常常每页只有页码）。
     */
    const floor = Math.max(4, Math.min(40, (pages || 1) * 8));
    if (text.trim().length >= floor) return { text, readable: text.trim().length >= 20, scanned: false, pages, note: "" };

    // 几乎没有文字：要么是扫描件/图片型 PDF，要么是字体没带 Unicode 映射
    const why = pages ? `这份 PDF（${pages} 页）没有文字层，是扫描件或图片型` : "这份 PDF 没有文字层，是扫描件或图片型";
    if (!opts.ocr) return none(why, { scanned: true, pages });

    const images = await pdfScreens(parser, pages);
    if (!images.length) return none(`${why}，这次也没能渲染出可识别的页面`, { scanned: true, pages });

    let recognized = "";
    let ocrNote = "";
    try {
      const outcome = await opts.ocr(images);
      recognized = (outcome.text ?? "").trim().slice(0, maxChars);
      ocrNote = outcome.note ?? "";
    } catch (e) {
      // 额度用完、密钥失效、超时都会走到这里：原因要带给用户，别只说「没读到」
      return none(`${why}；视觉识别没成功：${(e as Error)?.message?.slice(0, 120) || "未知原因"}`, { scanned: true, pages });
    }
    if (!recognized) return none(ocrNote || `${why}，视觉模型这次也没认出文字`, { scanned: true, pages });
    return {
      text: recognized,
      readable: recognized.length >= 20,
      scanned: true,
      pages,
      note: ocrNote || `扫描件，已用视觉模型识别前 ${images.length} 页`,
    };
  } catch (e) {
    // 以前这里把异常完全吞掉、只回一句「可能已加密或文件损坏」，线上出问题时
    // 连是解析器没装好、worker 加载失败还是真损坏都分不清。结构已体检过，这里就带上原始原因。
    const detail = (e as Error)?.message?.replace(/\s+/g, " ").slice(0, 160) || "未知原因";
    console.warn("[extractDocument] PDF parsing failed:", detail);
    /**
     * worker 找不到是**部署问题**，不是文件问题：pdfjs 在 Node 下按 `./pdf.worker.mjs`
     * 的相对路径找 worker，一旦 pdf-parse 被 Turbopack 打进 `.next/server/chunks/`，
     * 那个相对路径就指向一个不存在的文件。此时跟用户说「文件损坏」等于甩锅，
     * 会让他一直重传同一份好文件 —— 直接把真实原因和修法说出来。
     */
    if (/fake worker|pdf\.worker/i.test(detail)) {
      return none(
        "服务端缺少 PDF 解析组件（pdf.worker.mjs 没跟着一起打包），这不是你文件的问题，重传同一份也没用。" +
          "需要在 next.config 里把 pdf-parse / pdfjs-dist 设为外部依赖后重新构建。",
      );
    }
    return none(`这份 PDF 解不开：${detail}`);
  } finally {
    await destroy?.().catch(() => undefined);
  }
}

/** 把前几页渲染成截图（data URL），交给视觉模型。渲染失败就当没有 */
async function pdfScreens(
  parser: { getScreenshot: (p?: Record<string, unknown>) => Promise<{ pages: { dataUrl?: string }[] }> },
  pages: number,
): Promise<string[]> {
  try {
    const want = Math.min(OCR_PAGES, Math.max(1, pages || 1));
    const shot = await parser.getScreenshot({ first: want, scale: 1.6, imageDataUrl: true, imageBuffer: false });
    return shot.pages.map((p) => p.dataUrl ?? "").filter((u) => u.startsWith("data:image/"));
  } catch {
    // 没装 canvas、或这个 PDF 渲染不了：不算错误，只是没有 OCR 这条路
    console.warn("[extractDocument] PDF render for OCR failed; skipping OCR.");
    return [];
  }
}

/* ------------------------------ Word / PPT ------------------------------ */

async function docxText(buffer: Buffer, maxChars: number): Promise<ExtractResult> {
  try {
    const mammoth = await import("mammoth");
    const result = await mammoth.extractRawText({ buffer });
    return ok(result.value.slice(0, maxChars));
  } catch {
    console.warn("[extractDocument] DOCX parsing failed; returning empty text.");
    return none("这份 Word 解不开（可能已加密或文件损坏）");
  }
}

/** 只取幻灯片里的文字节点（<a:t>），按页分段。图表/图片里的字这里拿不到 */
async function pptxText(buffer: Buffer, maxChars: number): Promise<ExtractResult> {
  try {
    const mod = await import("jszip");
    const zip = await (mod.default ?? mod).loadAsync(buffer);
    const slides = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => Number(/(\d+)/.exec(a)?.[1] ?? 0) - Number(/(\d+)/.exec(b)?.[1] ?? 0));
    let text = "";
    for (const [i, name] of slides.entries()) {
      if (text.length >= maxChars) break;
      const xml = await zip.file(name)?.async("string");
      if (!xml) continue;
      const lines = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXml(m[1] ?? "")).filter(Boolean);
      if (!lines.length) continue;
      text += `[Slide ${i + 1}]\n${lines.join("\n")}\n\n`;
    }
    const out = text.slice(0, maxChars);
    return out ? ok(out) : none("这份 PPT 里没有可提取的文字（可能整页都是图片）");
  } catch {
    console.warn("[extractDocument] PPTX parsing failed; returning empty text.");
    return none("这份 PPT 解不开（可能已加密或文件损坏）");
  }
}

/* ------------------------------ Excel ------------------------------ */

async function sheetText(buffer: Buffer, maxChars: number): Promise<ExtractResult> {
  try {
    const { read, utils } = await import("xlsx");
    const workbook = read(buffer, { type: "buffer" });
    let text = "";
    for (const name of workbook.SheetNames) {
      if (text.length >= maxChars) break;
      const heading = `${text ? "\n\n" : ""}[${name}]\n`;
      text += heading.slice(0, maxChars - text.length);
      if (text.length >= maxChars) break;
      const sheet = utils.sheet_to_csv(workbook.Sheets[name], { FS: "\t", blankrows: false });
      text += sheet.slice(0, maxChars - text.length);
    }
    return ok(text);
  } catch {
    console.warn("[extractDocument] XLSX parsing failed; returning empty text.");
    return none("这份表格解不开（可能已加密或文件损坏）");
  }
}

/* ------------------------------ 纯文本类 ------------------------------ */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeXml(value: string) {
  return value.replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * HTML → 正文。
 *
 * 这里不 import `lib/actors/self-crawl` 的 htmlText：那边挂着 drizzle/tenancy/robots 一整条链，
 * 而本模块会被 tests/parse-document.test.ts 直接引入，拖进来只会让一个纯函数测试连带加载数据库。
 * 二十行的取舍，换来解析层没有运行时依赖。
 */
function stripHtml(html: string) {
  return decodeXml(
    html
      .replace(/<(script|style|noscript|svg|nav|footer|iframe|template)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \t\f\v]+/g, " ")
      .replace(/\s*\n\s*/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  );
}

/**
 * RTF 里 `\ansicpg` 的代码页号 → WHATWG 编码标签。
 * 注意 936 不是 `windows-936`（TextDecoder 不认这个标签，会直接抛），得写 `gbk`。
 */
const RTF_CODEPAGES: Record<string, string> = {
  "936": "gbk",
  "950": "big5",
  "932": "shift_jis",
  "949": "euc-kr",
  "874": "windows-874",
  "1250": "windows-1250",
  "1251": "windows-1251",
  "1253": "windows-1253",
  "1254": "windows-1254",
  "1255": "windows-1255",
  "1256": "windows-1256",
  "1257": "windows-1257",
};

/**
 * RTF：只做够用程度的去标记。
 *
 * 中文 RTF 的汉字是 `\'hh\'hh` 两个字节（GBK/GB2312），按 `\ansicpg936` 声明。
 * 逐字节 `String.fromCharCode` 会得到「µÆ」这种乱码 —— 而且它照样能过 20 字门槛，
 * 于是乱码被当正文喂给模型。所以这里先把连续的 `\'hh` 串成字节串，再按声明的代码页解。
 */
function rtfText(rtf: string) {
  const codepage = /\\ansicpg(\d+)/i.exec(rtf)?.[1] ?? "";
  const decoder = (() => {
    const label = RTF_CODEPAGES[codepage];
    if (!label) return null;
    try {
      return new TextDecoder(label);
    } catch {
      return null;
    }
  })();

  return rtf
    .replace(/(?:\\'[0-9a-f]{2})+/gi, (run) => {
      const bytes = Buffer.from([...run.matchAll(/\\'([0-9a-f]{2})/gi)].map((m) => parseInt(m[1] ?? "0", 16)));
      return decoder ? decoder.decode(bytes) : bytes.toString("latin1");
    })
    .replace(/\\u(-?\d+)\??/g, (_, code: string) => String.fromCharCode(Number(code) < 0 ? Number(code) + 65536 : Number(code)))
    .replace(/\\par[d]?\b/gi, "\n")
    .replace(/\\[a-z]+-?\d*\s?/gi, " ")
    .replace(/[{}]/g, "")
    .replace(/\r\n|\r/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
