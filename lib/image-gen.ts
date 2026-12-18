/**
 * 生图（Cloudflare Workers AI）。
 *
 * 为什么用 Cloudflare：账号里已经有 Workers AI，按 neurons 计费、白嫖额度足够日常用量；
 * 不用再单独接一家图像 API，也不用维护第二套密钥和账单。
 *
 * 实测口径（2026-11，用本仓库的账号跑过）：
 *  - `@cf/black-forest-labs/flux-1-schnell`：JSON 返回 base64，固定 1024×1024 JPEG，约 2–4 秒。
 *    只接受 `prompt` / `steps`（≤8），**不接受 width/height/seed**，所以出不了竖图和横图。
 *  - `@cf/leonardo/lucid-origin`：同样返回 base64，但支持 width/height（512/768/1024/1344 这一档）
 *    和 negative_prompt，写实风更接近实拍，约 4–5 秒、按「512×512 瓦片 + 步数」计价，比 flux 贵。
 *  - `@cf/bytedance/stable-diffusion-xl-lightning`：直接返回 PNG 二进制，很快，作为兜底模型。
 *
 * 所以默认策略：正方形用 flux（快、便宜），要比例（16:9 / 9:16 / 4:3 …）自动换 lucid。
 * 这些都是实测出来的接口事实，不是猜的——改模型前先看 docs 或者拿真实请求试一次。
 */
import { pickEnv } from "@/lib/env";
import { parseRetryAfter, retryThrottled, throttlePolicy } from "@/lib/throttle";
import { resolveProviderKey } from "@/lib/api-center/runtime";
import { runAccountRequest, AccountPoolError } from "@/lib/api-center/request-pool";

export type ImageModelId = "flux-1-schnell" | "lucid-origin" | "sdxl-lightning";

export type ImageModel = {
  id: ImageModelId;
  /** 平台上的模型名 */
  cfModel: string;
  label: string;
  /** 返回体：base64 JSON 还是二进制 */
  shape: "json" | "binary";
  /** 支不支持自定义宽高 */
  sizes: boolean;
  /** 支不支持 negative_prompt */
  negative: boolean;
  maxSteps: number;
  /** 单张大致成本（美元，仅用于向用户说明，不是账单） */
  approxUsd: string;
};

export const IMAGE_MODELS: Record<ImageModelId, ImageModel> = {
  "flux-1-schnell": {
    id: "flux-1-schnell",
    cfModel: "@cf/black-forest-labs/flux-1-schnell",
    label: "FLUX.1 schnell",
    shape: "json",
    sizes: false,
    negative: false,
    maxSteps: 8,
    approxUsd: "≈$0.0002",
  },
  "lucid-origin": {
    id: "lucid-origin",
    cfModel: "@cf/leonardo/lucid-origin",
    label: "Leonardo Lucid Origin",
    shape: "json",
    sizes: true,
    negative: true,
    maxSteps: 40,
    approxUsd: "≈$0.03（1024×1024，20 步）",
  },
  "sdxl-lightning": {
    id: "sdxl-lightning",
    cfModel: "@cf/bytedance/stable-diffusion-xl-lightning",
    label: "SDXL Lightning",
    shape: "binary",
    sizes: false,
    negative: false,
    maxSteps: 8,
    approxUsd: "≈$0.001",
  },
};

export const IMAGE_MODEL_LABEL = (id: ImageModelId) => IMAGE_MODELS[id]?.label ?? id;

/** 常用比例 → 具体像素。lucid 实测这几个尺寸都能跑。 */
export const ASPECT_SIZES: Record<string, { width: number; height: number }> = {
  "1:1": { width: 1024, height: 1024 },
  "4:3": { width: 1024, height: 768 },
  "3:4": { width: 768, height: 1024 },
  "16:9": { width: 1344, height: 768 },
  "9:16": { width: 768, height: 1344 },
};

export const ASPECTS = Object.keys(ASPECT_SIZES);

export function normalizeAspect(raw?: string | null): string {
  const v = String(raw ?? "").trim().replace(/[：/]/g, ":").replace(/\s+/g, "");
  if (!v) return "1:1";
  if (ASPECT_SIZES[v]) return v;
  // 容忍 "1024x768" 这类写法
  const m = /^(\d{3,4})x(\d{3,4})$/i.exec(v);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    const found = Object.entries(ASPECT_SIZES).find(([, s]) => Math.abs(s.width / s.height - w / h) < 0.02);
    if (found) return found[0];
  }
  return "1:1";
}

/**
 * 选模型：显式指定优先；auto 时正方形用 flux（快且便宜），要比例就换 lucid。
 * 这样「画个方形产品图」几乎零成本，「做个 16:9 Banner」才花 lucid 的钱。
 */
export function pickImageModel(opts: { aspect?: string | null; model?: string | null } = {}): ImageModelId {
  const explicit = String(opts.model ?? "").trim().toLowerCase();
  if (explicit && explicit in IMAGE_MODELS) return explicit as ImageModelId;
  return normalizeAspect(opts.aspect) === "1:1" ? "flux-1-schnell" : "lucid-origin";
}

export function imageGenConfig() {
  const accountId = pickEnv("CLOUDFLARE_ACCOUNT_ID", "CF_ACCOUNT_ID");
  const token = pickEnv("CLOUDFLARE_AI_TOKEN", "CF_API_TOKEN");
  return { accountId, token, ready: Boolean(accountId && token) };
}

/**
 * 生图配置（异步版，运行时用这个）。
 *
 * Cloudflare 需要两样东西：令牌 + Account ID。走 API管理中心时令牌来自加密保存的账户，
 * Account ID 存在 `api_provider_accounts.external_account_id`（每个 Cloudflare 账户一个），
 * 所以「一个 Key = 一个独立账户」在生图上同样成立；额度耗尽时能自动换到下一个账户。
 *
 * 取账户失败（表未迁移 / 库短暂异常）时静默回落环境变量。
 */
export async function imageGenConfigResolved(): Promise<{ accountId: string; token: string; ready: boolean }> {
  const env = imageGenConfig();
  try {
    const cand = await resolveProviderKey("cloudflare");
    if (!cand?.key) return env;
    const accountId = cand.externalAccountId || env.accountId;
    return { accountId, token: cand.key, ready: Boolean(accountId && cand.key) };
  } catch {
    return env;
  }
}

export const imageGenReady = () => imageGenConfig().ready;

/** 运行时「现在能不能生图」（含数据库账户） */
export const imageGenReadyNow = async () => (await imageGenConfigResolved()).ready;

/** 没配置时给模型/用户看的话（不要在别的文件里各写一份） */
export const IMAGE_NOT_CONFIGURED =
  "生图还没配置：需要在 .env.local 里设置 CLOUDFLARE_ACCOUNT_ID 与 CLOUDFLARE_AI_TOKEN（Cloudflare → Workers AI 的 API 令牌），重启后生效。";

export type GeneratedImage = { bytes: Buffer; mime: string; width: number; height: number; model: ImageModelId; ms: number };

/** 从 JPEG/PNG 头里读真实尺寸：模型文档写的尺寸不一定可信，按字节算最稳。 */
export function imageSize(bytes: Buffer): { width: number; height: number } {
  // PNG：IHDR 固定在第 16/20 字节
  if (bytes.length > 24 && bytes.readUInt32BE(12) === 0x49484452) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  // JPEG：扫到 SOF0/1/2 段
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let i = 2; i < bytes.length - 9; i++) {
      if (bytes[i] !== 0xff) continue;
      const marker = bytes[i + 1]!;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
      }
    }
  }
  return { width: 0, height: 0 };
}

export class ImageGenError extends Error {}

/** 额度不足：这个周期内不会再有了，重试没有意义，直接告诉用户 */
export class ImageQuotaError extends ImageGenError {}

/** 限流（或平台抖动）：等一会儿重试就能成，不进用户视野 */
class ImageThrottled extends ImageGenError {
  constructor(
    message: string,
    public retryAfterMs = 0,
    /** 这类错误最多试几次：429 走策略默认，5xx 只再试一次 */
    public maxAttempts?: number,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = Number(process.env.CLOUDFLARE_AI_TIMEOUT_MS || 90_000);

/** 只有这一种 429 是额度用完了，其余都是限流（等一会儿能好） */
const quota429 = (detail: string) => /daily free allocation|used up your daily|neurons/i.test(detail);

function humanError(status: number, detail: string): string {
  const d = detail.slice(0, 300);
  if (status === 401 || status === 403) return "生图失败：Cloudflare 令牌无效或没有 Workers AI 权限（需要 Workers AI: Read/Run）";
  // 429 有两种：真的被限频（等一会儿就好）和「今天的免费 neurons 用完了」（等到明天 UTC 0 点或升级付费）
  // 后者说成「等一会儿再试」会让人一直重试，必须分开
  if (status === 429 && quota429(d)) {
    return "生图失败：额度不足 —— 这个 Cloudflare 账号今天的免费额度（10,000 neurons）已经用完，UTC 次日 0 点恢复；要马上继续用需升级 Workers 付费计划。";
  }
  if (status === 429) return "生图失败：请求太频繁被限流，已自动排队重试";
  if (status === 404) return "生图失败：账号下找不到这个模型，检查 CLOUDFLARE_ACCOUNT_ID 是否正确";
  if (/required properties/.test(d) || /Additional or unevaluated properties/.test(d)) return `生图失败：模型不接受这些参数（${d}）`;
  if (/NSFW|safety|blocked/i.test(d)) return "生图失败：提示词被模型的安全策略拦下了，换个说法（避免人物、品牌、敏感内容）";
  if (status === 402) return "生图失败：额度不足 —— 这个账号没有 Workers AI 的付费授权，检查账单设置";
  if (status >= 500) return `生图失败：Cloudflare 侧出错（${status}）`;
  return `生图失败：${d || `HTTP ${status}`}`;
}

/**
 * 真发一次生图请求。不碰数据库，方便单测注入 fetch。
 * @param deps.fetchImpl 测试替换用
 */
export async function generateImage(
  input: { prompt: string; negative?: string; aspect?: string | null; model?: string | null; steps?: number },
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<GeneratedImage> {
  if (!input.prompt.trim()) throw new ImageGenError("提示词是空的");
  const env = imageGenConfig();
  try {
    return await runAccountRequest("cloudflare", { operation: `model:${pickImageModel(input)}`, units: 0, unit: "neuron", paid: true, ttlMs: TIMEOUT_MS + 30_000 },
      (candidate) => generateImageOnce(input, { ...deps, config: { accountId: candidate.source === "account" ? candidate.externalAccountId || "" : env.accountId,
        token: candidate.key, ready: Boolean(candidate.key && (candidate.externalAccountId || (candidate.source === "env" && env.accountId))) } }), { creation: true });
  } catch (error) {
    if (error instanceof AccountPoolError) throw new ImageGenError(IMAGE_NOT_CONFIGURED);
    throw error;
  }
}

async function generateImageOnce(
  input: { prompt: string; negative?: string; aspect?: string | null; model?: string | null; steps?: number },
  deps: { fetchImpl?: typeof fetch; config?: { accountId: string; token: string; ready: boolean } } = {},
): Promise<GeneratedImage> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new ImageGenError("提示词是空的");
  const cfg = deps.config || await imageGenConfigResolved();
  if (!cfg.ready) throw new ImageGenError(IMAGE_NOT_CONFIGURED);

  const modelId = pickImageModel(input);
  const spec = IMAGE_MODELS[modelId];
  const aspect = normalizeAspect(input.aspect);
  const doFetch = deps.fetchImpl ?? fetch;

  const body: Record<string, unknown> = { prompt: prompt.slice(0, 2000) };
  if (input.steps && input.steps > 0) body.steps = Math.min(Math.floor(input.steps), spec.maxSteps);
  if (spec.sizes) Object.assign(body, ASPECT_SIZES[aspect]);
  if (spec.negative && input.negative?.trim()) body.negative_prompt = input.negative.trim().slice(0, 500);

  const url = `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/ai/run/${spec.cfModel}`;
  const started = Date.now();
  /**
   * 限流自动排队重试；额度不足立刻抛。
   *
   * 以前这里只对 5xx 重试一次，429 直接失败 —— 而 429 绝大多数是「这一分钟内请求太密」
   * （文生图的上限是 720 次/分钟，正常根本碰不到，碰到就是别的进程/别的功能在抢），
   * 等几秒就能成。真正要停的只有「今天的 neurons 用完了」那一种。
   */
  return retryThrottled(
    async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
      try {
        let r: Response;
        try {
          r = await doFetch(url, {
            method: "POST",
            headers: { Authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: ctl.signal,
          });
        } catch (e) {
          const aborted = (e as { name?: string } | null)?.name === "AbortError";
          throw Object.assign(new ImageGenError(
            aborted ? "生图失败：模型响应超时（网络慢或模型排队）" : `生图失败：请求没发出去（${String((e as Error)?.message || e).slice(0, 120)}）`,
          ), { kind: "timeout" });
        }

        const type = (r.headers.get("content-type") || "").toLowerCase();
        if (!r.ok) {
          const detail = await r.text().catch(() => "");
          const message = humanError(r.status, detail);
          // 429 但文案不是「额度用完」→ 限流，排队重试
          if (r.status === 429 && !quota429(detail)) throw Object.assign(new ImageThrottled(message, parseRetryAfter(r.headers)), { kind: "rate_limit", status: r.status });
          // 额度确实没了：今天之内不会再成功，别浪费请求
          if (r.status === 429 || r.status === 402) throw Object.assign(new ImageQuotaError(message), { kind: "quota", status: r.status });
          // 5xx 多是冷启动抖动，退避后再试；但对方真挂了的话多试只是让用户干等，所以只再试一次
          if (r.status >= 500) throw Object.assign(new ImageThrottled(message, 0, 2), { kind: "upstream", status: r.status });
          throw Object.assign(new ImageGenError(message), { kind: r.status === 401 ? "auth" : r.status === 403 || r.status === 404 ? "forbidden" : "invalid_input", status: r.status });
        }

        const raw = Buffer.from(await r.arrayBuffer());
        let bytes = raw;
        let mime = type || "image/png";
        if (type.includes("json") || (raw[0] === 0x7b && raw[1] === 0x22)) {
          const j = JSON.parse(raw.toString("utf8")) as { result?: { image?: string }; success?: boolean; errors?: unknown };
          const b64 = j.result?.image;
          if (!b64) throw new ImageGenError(`生图失败：返回里没有图片（${JSON.stringify(j.errors ?? {}).slice(0, 200)}）`);
          bytes = Buffer.from(b64, "base64");
          // 实测 flux / lucid 返回的都是 JPEG，别看文档写 PNG 就写死
          mime = bytes[0] === 0x89 && bytes[1] === 0x50 ? "image/png" : "image/jpeg";
        }
        if (!bytes.length) throw new ImageGenError("生图失败：返回空内容");
        const { width, height } = imageSize(bytes);
        return { bytes, mime, width, height, model: modelId, ms: Date.now() - started };
      } finally {
        clearTimeout(timer);
      }
    },
    {
      policy: throttlePolicy("image"),
      classify: (e) =>
        e instanceof ImageThrottled
          ? { throttled: true, quota: false, retryAfterMs: e.retryAfterMs, maxAttempts: e.maxAttempts }
          : { throttled: false, quota: e instanceof ImageQuotaError },
      onWait: (delay, attempt) => console.warn(`[image] 限流，${delay}ms 后第 ${attempt + 1} 次尝试`),
    },
  );
}
