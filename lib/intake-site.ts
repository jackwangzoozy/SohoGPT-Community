/**
 * 导入公司资料时的「遍历官网」。
 *
 * 复用 `lib/actors/self-crawl`（`self/website-crawler`）那一套：robots、内网拦截、
 * 首页 + About/Contact/Products 内页、GBK 解码、失败分类，全都在那边验证过，
 * 这里只负责「给它一个官网、把正文按预算切好交给识别」。
 *
 * 三个刻意收窄的地方：
 *  1. 有总预算（默认 30 秒）：导入是同步请求，抓 5 个站的内页可能几十秒，
 *     超时就放弃官网、只用资料本身 —— 官网是加分项，不能让它把导入卡死；
 *  2. 页数和字数都有上限：官网首页导航文字动辄上万字，全塞给模型会把真正有用的
 *     产品文档挤掉（见 company-intake 的 DOC_BUDGET / SITE_BUDGET）；
 *  3. 失败不抛错：抓不到就如实返回一句原因，识别流程照常只用资料本身。
 *  4. 官网图片只挑 2 张（证书/资质优先）且用剩余预算：资质证书上的编号、机构、有效期
 *     在正文里通常一个字都没有，值得看；但首页 banner 和图标不值得烧额度。
 */
import { crawlSite, robotsStoreFor } from "@/lib/actors/self-crawl";
import { SITE_IMAGE_PROMPT, readImages, visionStatus } from "@/lib/vision";

export type SiteIntake = {
  url: string;
  ok: boolean;
  pages: { url: string; title: string; text: string }[];
  chars: number;
  /** 给人看的一句话：抓到了几页 / 为什么没抓到 */
  note: string;
  /** 官网图片的识别结果（证书、荣誉、车间实拍），没有就是空串 */
  images?: string;
};

/** 最多取几页：首页 + 4 个内页，与 crawlSite 的抓取范围一致 */
const MAX_PAGES = 5;
/** 与 company-intake 的 SITE_BUDGET 对齐，多留一点余量由 composeIntakeText 再切 */
const MAX_CHARS = 18_000;

/** 官网图片：最多看几张 / 每张多大 / 一共多大 / 剩多少预算才值得做 */
const SITE_IMAGES_MAX = 2;
const SITE_IMAGE_MIN_BYTES = 20_000;
const SITE_IMAGE_MAX_BYTES = 3_000_000;
const SITE_IMAGES_TOTAL_BYTES = 5_000_000;
const SITE_IMAGES_MIN_BUDGET_MS = 8_000;

/** 文件名带这些词的图先看：证书、资质、荣誉照片几乎都在这种文件名下 */
const CERT_HINT = /cert|iso|licen|credit|honor|award|patent|certificate|证书|资质|认证|荣誉|专利|牌照/i;

const empty = (url: string, note: string): SiteIntake => ({ url, ok: false, pages: [], chars: 0, note });

export async function crawlForIntake(userId: string, rawUrl: string, budgetMs = 30_000): Promise<SiteIntake> {
  const url = rawUrl.trim();
  if (!url) return empty("", "");

  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      crawlSite(url, robotsStoreFor(userId)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
      }),
    ]);

    if (!result) return empty(url, `官网抓取超过 ${Math.round(budgetMs / 1000)} 秒，这次跳过`);
    if (!result.ok) return empty(url, `官网没能抓取：${result.reason || result.code}`);

    const pages: SiteIntake["pages"] = [];
    let chars = 0;
    for (const item of result.items.slice(0, MAX_PAGES)) {
      const room = MAX_CHARS - chars;
      if (room <= 0) break;
      const text = (item.text ?? "").trim().slice(0, room);
      if (!text) continue;
      chars += text.length;
      pages.push({ url: item.url, title: item.metadata?.title ?? "", text });
    }
    if (!pages.length) return empty(url, "官网没有可读正文");

    // 图片识别放在正文之后、且只看剩下的预算：官网是加分项，不能把导入拖成 1 分钟
    const images = await recognizeSiteImages(result.items, budgetMs - (Date.now() - started));
    const note = `已遍历官网 ${pages.length} 页（${chars} 字）${images ? "，另识别了官网图片" : ""}`;
    return { url, ok: true, pages, chars, note, images };
  } catch (e) {
    return empty(url, `官网抓取出错：${(e as Error)?.message?.slice(0, 80) || "未知原因"}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 官网上的图片识别。
 *
 * 只挑「可能是证书/资质」的那几张，理由很实际：官网首页一半图是 banner 和图标，
 * 全看一遍既烧额度又换不来信息；而 3.8/3.6 一天只有 20 次额度，
 * 一次导入不该把它吃掉。挑不到就返回空串，导入流程照常。
 */
async function recognizeSiteImages(items: { url: string; images?: string[] }[], remainingMs: number): Promise<string> {
  if (remainingMs < SITE_IMAGES_MIN_BUDGET_MS) return "";
  if (!visionStatus().available) return "";

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const item of items) {
    for (const img of item.images ?? []) {
      if (!img || seen.has(img)) continue;
      seen.add(img);
      candidates.push(img);
    }
  }
  if (!candidates.length) return "";
  candidates.sort((a, b) => Number(CERT_HINT.test(b)) - Number(CERT_HINT.test(a)));

  const picked: string[] = [];
  let bytes = 0;
  const deadline = Date.now() + remainingMs;
  for (const candidate of candidates) {
    if (picked.length >= SITE_IMAGES_MAX) break;
    if (Date.now() >= deadline) break;
    const got = await grabImage(candidate, deadline);
    if (!got) continue;
    if (bytes + got.bytes > SITE_IMAGES_TOTAL_BYTES) continue;
    bytes += got.bytes;
    picked.push(got.dataUrl);
  }
  if (!picked.length) return "";

  const result = await readImages(picked, SITE_IMAGE_PROMPT, { maxTokens: 1000 });
  return result.ok ? result.text : "";
}

/**
 * 下载一张图并转成 data URL。
 *
 * 这些图片地址都是从「robots 允许、已经抓过」的页面里取出来的，所以不再单独问 robots；
 * 但体积和类型必须卡死 —— 官网常把超大原图直接挂在首页，一次下载几十兆会把导入卡住。
 */
async function grabImage(url: string, deadline: number): Promise<{ dataUrl: string; bytes: number } | null> {
  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), Math.max(2_000, Math.min(8_000, deadline - Date.now())));
  try {
    const res = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; SohoGPTBot/1.0)", accept: "image/*" },
      signal: ctl.signal,
    });
    if (!res.ok) return null;
    const type = (res.headers.get("content-type") || "").toLowerCase();
    const mime = /^image\/(png|jpe?g|webp)/.exec(type)?.[0];
    if (!mime) return null;
    const declared = Number(res.headers.get("content-length")) || 0;
    if (declared > SITE_IMAGE_MAX_BYTES) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length < SITE_IMAGE_MIN_BYTES || bytes.length > SITE_IMAGE_MAX_BYTES) return null;
    return { dataUrl: `data:${mime};base64,${bytes.toString("base64")}`, bytes: bytes.length };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
