import { authed } from "@/lib/tenancy";
import { extractDocument } from "@/lib/parse-document";
import {
  buildIntakePatch,
  composeIntakeText,
  decideIntakeTarget,
  extractProfile,
  readinessOf,
  websiteFromText,
} from "@/lib/company-intake";
import { readProfileMaterial } from "@/lib/profile-material";
import {
  FileQuotaError,
  MAX_BUFFERED_BYTES,
  formatBytes,
  saveFileBytes,
  saveFileStream,
} from "@/lib/files-store";
import { crawlForIntake } from "@/lib/intake-site";
import { analyzeProfileImages } from "@/lib/profile-images";
import { SCAN_PROMPT, readImages, visionStatus } from "@/lib/vision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 1GB 上传 + 解析 + 抓官网 + 调两次模型，默认的 15 秒根本不够 */
export const maxDuration = 300;

/**
 * 导入公司资料：文件或粘贴的文字，都能补全「公司档案」。
 *
 * 容量口径（与资源库同一套常量，不再各写一份）：
 *  - 单个文件 ≤ 1GB、账号总量 ≤ 20GB —— 文件**会留在资源库**里，所以占的就是账号容量；
 *    超限由 `saveFileStream` / `saveFileBytes` 拦（见 lib/files-store）。
 *  - 正文抽取另有一条线：PDF/Word/Excel/PPT 必须整份解析（xref 和 zip 中央目录都在文件末尾，
 *    截断前缀只会得到坏文件），所以这类格式超过 `PARSE_MAX_BYTES`（默认 64MB）只存档不解析；
 *    txt/csv/html 这类读前缀就够，仍然只读 5MB。
 *
 * 识别顺序：正文 → 认出官网（表单里填的优先，其次从资料里找）→ 遍历官网 → 结构化 → 只补空白字段。
 * 扫描件（没有文字层）在有视觉模型时逐页识别，没配就如实说「没读到文字」，绝不假装成功。
 */
export const POST = authed(async ({ t, req }) => {
  const type = req.headers.get("content-type") || "";

  let text = "";
  let pastedText = "";
  let fileName = "";
  let companyId = "";
  let parseNote = "";
  let scanned = false;
  let stored: { id: string; name: string; size: number } | null = null;
  /** 留给「图片识别」用：证书在 PDF/Word 的内嵌图里，文字层是看不到的 */
  let fileBytes: Buffer | null = null;

  if (type.includes("multipart/form-data")) {
    // 老姿势：小文件走 multipart（≤32MB，formData 会把整份读进内存）
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    companyId = String(form?.get("companyId") ?? "");
    pastedText = String(form?.get("text") ?? "").slice(0, 20_000);
    if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });
    if (!(file instanceof File)) return Response.json({ error: "缺少文件" }, { status: 400 });
    if (file.size > MAX_BUFFERED_BYTES) {
      return Response.json({ error: `这个入口单次最多 ${formatBytes(MAX_BUFFERED_BYTES)}，更大的文件请用直传上传` }, { status: 413 });
    }
    fileName = file.name;
    const bytes = Buffer.from(await file.arrayBuffer());
    fileBytes = bytes;
    const parsed = await extractDocument(bytes, fileName, { ocr: ocrHook() });
    text = parsed.text;
    parseNote = parsed.note;
    scanned = parsed.scanned;
    try {
      const saved = await saveFileBytes(t.userId, {
        name: fileName,
        mime: file.type || "application/octet-stream",
        bytes,
        textExcerpt: text.slice(0, 4000),
        companyId,
      });
      stored = { id: saved.id, name: fileName, size: saved.size };
    } catch (e) {
      if (e instanceof FileQuotaError) return Response.json({ error: e.message }, { status: 413 });
      throw e;
    }
  } else if (type.includes("application/json")) {
    const body = (await req.json().catch(() => null)) as { text?: string; companyId?: string; fileId?: string } | null;
    pastedText = String(body?.text ?? "").slice(0, 20_000);
    companyId = String(body?.companyId ?? "");
    if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });
    if (body?.fileId) {
      const file = await t.files.get(String(body.fileId));
      if (!file) return Response.json({ error: "文件不存在，请重新上传" }, { status: 404 });
      if (file.companyId && file.companyId !== companyId) return Response.json({ error: "附件不属于当前公司" }, { status: 409 });
      const material = await readProfileMaterial(file);
      text = material.text;
      parseNote = material.note;
      scanned = material.scanned;
      fileBytes = material.bytes;
      fileName = file.name;
      stored = { id: file.id, name: file.name, size: file.size };
    }
  } else {
    // 直传：原始 body + 头（x-file-name / x-company-id），几百 MB 也不进内存
    const rawName = req.headers.get("x-file-name") ?? "";
    const name = (() => {
      try {
        return decodeURIComponent(rawName);
      } catch {
        return rawName;
      }
    })();
    companyId = req.headers.get("x-company-id") ?? "";
    if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });
    if (!name) return Response.json({ error: "缺少文件名" }, { status: 400 });
    if (!req.body) return Response.json({ error: "缺少文件" }, { status: 400 });
    fileName = name;

    const declared = Number(req.headers.get("content-length") ?? 0) || undefined;
    let size = 0;
    let fileId = "";
    try {
      const saved = await saveFileStream(t.userId, {
        name,
        mime: req.headers.get("x-file-mime") ?? "application/octet-stream",
        size: declared,
        body: req.body,
        companyId,
      });
      fileId = saved.id;
      size = saved.size;
    } catch (e) {
      if (e instanceof FileQuotaError) return Response.json({ error: e.message }, { status: 413 });
      throw e;
    }
    stored = { id: fileId, name, size };

    /**
     * 传输被截断时先说清楚，别让用户以为「这份 PDF 坏了」。
     * 断点、公司代理、杀软拦截大 body 都会造成这种「收到一半」：
     * 落盘字节数比 Content-Length 少，后面的解析必然失败（PDF 的 xref 在文件末尾）。
     */
    if (declared && size < declared) {
      return Response.json(
        {
          error: `上传没有传完：只收到 ${formatBytes(size)}，文件本身是 ${formatBytes(declared)}。请检查网络或代理后重试一次。`,
          stored: { id: fileId, name, size },
        },
        { status: 422 },
      );
    }

    // 落盘之后再读：容器类整份读（有上限），文本类只读前缀
    const material = await readProfileMaterial({ id: fileId, name, size });
    text = material.text;
    parseNote = material.note;
    scanned = material.scanned;
    fileBytes = material.bytes;
  }

  /* ---------- 官网：表单里填的直接用，没填就从资料里认 ---------- */
  const companies = await t.companies.list();
  const target = (companyId ? companies.find((c) => c.id === companyId) : undefined) ?? companies[0] ?? null;
  const declaredSite = (target?.website ?? "").trim();
  // 本次粘贴的网址优先，其次文件内网址，最后才用档案里已有的官网。
  const website = websiteFromText(pastedText) || websiteFromText(text) ||
    (/^https?:\/\//i.test(declaredSite) ? declaredSite : declaredSite ? `https://${declaredSite}` : "");
  const site = website ? await crawlForIntake(t.userId, website) : { url: "", ok: false, pages: [], chars: 0, note: "" };

  /* ---------- 拼料 → 结构化 ---------- */
  const combined = composeIntakeText({ docText: text, docName: fileName, pastedText, site });
  if (combined.trim().length < 20) {
    const vision = visionStatus();
    const scannedHint = scanned && !vision.available ? `扫描件要配视觉模型才能识图：${vision.reason}。` : "";
    /**
     * 把「服务端到底收到多少字节」报出来。
     * 用户没法和「可能已加密或文件损坏」这种话对质，但能和自己本地文件属性里的大小对质：
     * 数字一样 → 源文件本身就不完整；本地更大 → 传输中途断了。两种下一步完全不同，
     * 所以这两个数字必须出现在提示里，而不是只躺在日志里。
     */
    const sizeHint = stored ? `（服务端收到 ${formatBytes(stored.size)}，共 ${stored.size} 字节，可与本地文件大小对照）` : "";
    console.warn("[intake] 没读到文字", { file: fileName, size: stored?.size ?? 0, note: parseNote, scanned });
    return Response.json(
      {
        error: `${parseNote || "没能从这份资料里读到文字"}${sizeHint}。${scannedHint}${
          stored ? "文件已存入资源库，可随时再试或下载查看。" : ""
        }也可以把关键内容补充到「粘贴资料文字 / 官网链接」里再试。`,
        stored: stored ?? undefined,
        scanned,
      },
      { status: 422 },
    );
  }

  const ai = await extractSafely(combined);
  if (!ai.ok) return Response.json({ error: ai.error }, { status: 502 });
  const extracted = ai.value;
  if (!extracted) {
    return Response.json({ error: "AI 没配置或这次没识别出结构化字段，请稍后重试，或把关键信息粘贴成文字再试。" }, { status: 502 });
  }

  /**
   * 图片里的证书：文字层永远看不到（扫描页、认证 Logo、检测报告首页都是图）。
   * 这一步在「只补空白」之前跑，所以图里认出的认证会跟文字里抽到的一起进 patch。
   *
   * 文件本身是图片时不重复跑：上面 extractDocument 已经用视觉模型整张转录过一遍，
   * 再跑一次只会把同一张图送两遍、白烧一次额度。
   */
  let imageNote = "";
  if (fileBytes && !/\.(png|jpe?g|webp)$/i.test(fileName)) {
    const vision = await analyzeProfileImages(fileBytes, fileName, extracted);
    imageNote = vision.note;
  }

  const decision = decideIntakeTarget({
    existing: target ? { name: target.name, product: target.product, description: target.description } : null,
    extractedName: extracted.name ?? "",
    readinessPercent: readinessOf(target),
  });

  /** 资料来源写进「信息来源」，方便以后核实；模型已经给了就以模型为准 */
  if (!extracted.profileSource) {
    extracted.profileSource = [fileName ? `Imported from ${fileName}` : "", pastedText ? "User-provided text" : "",
      site.ok ? `Crawled from ${site.url}` : ""].filter(Boolean).join("; ");
  }

  const extra = {
    chars: combined.length,
    file: stored ?? undefined,
    site: site.url ? { url: site.url, ok: site.ok, pages: site.pages.length, chars: site.chars, note: site.note } : undefined,
    scanned: scanned || undefined,
    note: [parseNote, stored && !text.trim() ? "附件没有识别到可用正文，本次仅使用粘贴文字和成功读取的官网内容" : ""].filter(Boolean).join("；") || undefined,
    /** 图片识别那一轮的结果（抽了几张图、认出什么、额度不够时的原因） */
    vision: imageNote || undefined,
  };

  if (decision.mode === "create" || !target) {
    const name = extracted.name || fileName.replace(/\.[^.]+$/, "").slice(0, 120) || "新公司";
    const plan = buildIntakePatch(null, extracted);
    const id = crypto.randomUUID();
    await t.companies.insert({
      id,
      name,
      createdAt: new Date(),
      ...plan.patch,
    } as Parameters<typeof t.companies.insert>[0]);
    if (stored) await t.files.update(stored.id, { companyId: id }).catch(() => false);
    return Response.json({
      ok: true,
      mode: "create",
      companyId: id,
      name,
      reason: decision.reason,
      filled: plan.filled,
      skipped: plan.skipped,
      ...extra,
    });
  }

  const plan = buildIntakePatch(target, extracted);
  if (Object.keys(plan.patch).length) {
    await t.companies.update(target.id, plan.patch as Parameters<typeof t.companies.update>[1]);
  }
  if (stored) {
    await t.files.update(stored.id, { companyId: target.id, textExcerpt: text.slice(0, 4000) }).catch(() => false);
  }
  return Response.json({
    ok: true,
    mode: "update",
    companyId: target.id,
    name: target.name,
    reason: decision.reason,
    filled: plan.filled,
    skipped: plan.skipped,
    ...extra,
  });
});

/**
 * 识别失败要说人话。
 *
 * `extractProfile` 在上游报错时会抛（余额用完、密钥失效、网关 5xx），
 * 让它冒到最外层，用户看到的就是「服务器出错了，请稍后再试」—— 而真实原因
 * 可能是「AI 额度用完了」，中间隔着一整个排查回合。lib/ai 的 friendlyAiError
 * 已经把这批错误翻成中文了，这里只负责把它原样变成 502，不要变成 500。
 */
async function extractSafely(text: string) {
  try {
    return { ok: true as const, value: await extractProfile(text) };
  } catch (e) {
    const message = (e as Error)?.message || "AI 识别失败，请稍后再试";
    console.error("[intake] extractProfile failed", message.slice(0, 200));
    return { ok: false as const, error: `${message}。资料已经收到，稍后可以再试一次。` };
  }
}

/**
 * 扫描件识别。走 lib/vision 的模型池：先 Gemini，额度用完自动退到 GLM，
 * 全都用完时 note 里就是那句「Gemini和GLM免费额度已用完！」。
 */
function ocrHook() {
  return async (images: string[]) => {
    const result = await readImages(images, SCAN_PROMPT);
    if (result.ok) return { text: result.text, note: `扫描件，${result.label} 识别了 ${images.length} 页` };
    return { text: "", note: result.message };
  };
}
