/**
 * 视觉模型注册表：3.5 Lite → 3.6 Flash → GLM 走免费额度，Gemma 4 31B 兜底。
 *
 * 这里的数字不是拍的，是**免费额度**本身：3.5 Flash Lite 每天 500 次、3.6 Flash 只有
 * 20 次、Gemma 4 31B 有 14400 次；GLM-4.6V-Flash 不计次数但并发只有 1。
 * 所以调用方不能「有图就发」，必须先问 `lib/vision-limits` 排不排得上 ——
 * 20 次一天的额度，一次误触的批量识别就能烧掉大半。
 *
 * 这个顺序是按**实测速度**排的，不是按模型大小排的：
 *  - 3.5 Flash Lite：1~4 秒回，500 次/天 → 首选；
 *  - 3.6 Flash：同样快，但只有 20 次/天 → 第二，走完就没；
 *  - GLM-4.6V-Flash：不计数，但并发只有 1、看图要 10~40 秒 → 第三，前两个没了才用；
 *  - Gemma 4 31B：额度 14400 次几乎用不完，但**慢**（小图 28 秒、表格图 77 秒，
 *    还偶发 500/503），所以放最后兜底 —— 前三个都用不了的时候，等它总比失败强。
 *
 * Gemma 还有两个坑，代码里都处理了：
 *  - 它的思考是被强制的（`thinkingConfig` 传进去直接 400），推理内容以
 *    `<thought>…</thought>` 拼在正文里返回，不清洗就会写进识别结果；
 *  - 思考 token 与正文抢同一个 max_tokens 预算，被截断时正文只有半页。
 *
 * 两条链（顺序即优先级）：
 *  - normal：3.5 Lite → 3.6 Flash → GLM → Gemma 4 31B。
 *  - batch ：3.5 Lite → GLM → Gemma 4 31B。一次要认 2 张以上时跳过 3.6 Flash：
 *    那 20 次额度是给单图精识别的，批量图交给 Lite(500) 和两个不计数/大额度的兜底。
 *
 * 模型 ID 全部可被 env 覆盖（GEMINI_MODEL_LITE / _FALLBACK / _GEMMA / GLM_MODEL），
 * 因为这几档是免费额度池里换得最勤的东西，写死了以后改一次要动代码。
 */
import { geminiBase, geminiKey, geminiModelFallback, geminiModelGemma, geminiModelLite, glmBase, glmKey, glmModel } from "./env";

export type VisionProvider = "gemini" | "glm";

/** normal = 优先速度与质量；batch = 一次多图，优先额度 */
export type VisionTier = "normal" | "batch";

export type VisionModelSpec = {
  /** 稳定标识，额度状态按它落盘 */
  key: string;
  /** 给用户看的名字 */
  label: string;
  provider: VisionProvider;
  /** 上游真实 model id */
  model: string;
  baseUrl: string;
  apiKey: string;
  /** 每分钟最多请求数；0 = 不限制 */
  rpm: number;
  /** 每分钟最多输入 token；0 = 不限制 */
  tpm: number;
  /** 每日最多请求数；0 = 不限制 */
  rpd: number;
  /** 同时在飞的请求上限；0 = 不限制 */
  concurrency: number;
  /**
   * 「先试一下」的超时（毫秒），按场景分开。不填就用全局默认（单图 10 秒 / 批量 30 秒）。
   *
   * 需要单独设的都是**慢模型**：快模型 1~4 秒就回，10 秒试不出来就该换下一个；
   * 而 GLM 要 10~40 秒、Gemma 要 28~77 秒，用 10 秒去试它们等于每次都判超时 ——
   * 白扣一次额度，还什么都拿不到。
   */
  probeMs?: { normal: number; batch: number };
  /**
   * 该模型会把思考过程塞进正文（Gemma 系列返回 `<thought>…</thought>`），
   * 需要先剥掉再交给下游 —— 否则「图片内容」里会混进模型的推理碎话。
   */
  stripsThought?: boolean;
};

/** 各家免费额度的口径（写在一处，调额度只改这里） */
export const QUOTA_TABLE = {
  "gemini-3.5-flash-lite": { rpm: 15, tpm: 250_000, rpd: 500, concurrency: 0 },
  "gemini-3.6-flash": { rpm: 5, tpm: 250_000, rpd: 20, concurrency: 0 },
  "glm-4.6v-flash": { rpm: 0, tpm: 0, rpd: 0, concurrency: 1 },
  "gemma-4-31b": { rpm: 5, tpm: 250_000, rpd: 14_400, concurrency: 0 },
} as const;

/** 正常链的顺序，同时也是 `visionModels()` 的返回顺序（状态页按它显示） */
const NORMAL_ORDER = ["gemini-3.5-flash-lite", "gemini-3.6-flash", "glm-4.6v-flash", "gemma-4-31b"];
/** 批量链跳过 3.6 Flash：一天只有 20 次，留给单图认准 */
const BATCH_ORDER = ["gemini-3.5-flash-lite", "glm-4.6v-flash", "gemma-4-31b"];

const GEMINI_MODELS = {
  lite: { key: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite", fallbackId: "gemini-3.5-flash-lite" },
  second: { key: "gemini-3.6-flash", label: "Gemini 3.6 Flash", fallbackId: "gemini-3.6-flash" },
  gemma: {
    key: "gemma-4-31b",
    label: "Gemma 4 31B",
    fallbackId: "gemma-4-31b-it",
    // 兜底模型，慢，给整档时间
    probeMs: { normal: 90_000, batch: 90_000 },
    stripsThought: true,
  },
} as const;

/**
 * 当前可用的模型清单（每次调用重新读 env：改配置不用重启进程）。
 *
 * 返回顺序 = normal 链的优先顺序，`visionStatus()` 的「当前会优先用哪个」
 * 直接取第一个可用的，所以这里的顺序不能随便调。
 *
 * 没配 key 的模型**不进清单** —— 让「配没配」这件事在选模型这一层就断掉，
 * 而不是发出去再靠 401 判断，那样每次都会白撞一次上游。
 */
export function visionModels(): VisionModelSpec[] {
  const built = new Map<string, VisionModelSpec>();

  const gKey = geminiKey();
  if (gKey) {
    const base = geminiBase();
    const ids: [keyof typeof GEMINI_MODELS, string][] = [
      ["lite", geminiModelLite()],
      ["second", geminiModelFallback()],
      ["gemma", geminiModelGemma()],
    ];
    for (const [slot, override] of ids) {
      const meta = GEMINI_MODELS[slot];
      built.set(meta.key, {
        key: meta.key,
        label: meta.label,
        provider: "gemini",
        model: override || meta.fallbackId,
        baseUrl: base,
        apiKey: gKey,
        ...QUOTA_TABLE[meta.key],
        ...("probeMs" in meta ? { probeMs: meta.probeMs } : {}),
        ...("stripsThought" in meta ? { stripsThought: meta.stripsThought } : {}),
      });
    }
  }

  const zKey = glmKey();
  if (zKey) {
    built.set("glm-4.6v-flash", {
      key: "glm-4.6v-flash",
      label: "GLM-4.6V-Flash",
      provider: "glm",
      model: glmModel() || "glm-4.6v-flash",
      baseUrl: glmBase(),
      apiKey: zKey,
      ...QUOTA_TABLE["glm-4.6v-flash"],
      // 不计数但串行，且看图要 10~40 秒：它现在排在 3.6 Flash 之后、Gemma 之前，
      // 不是链尾了，得有自己的超时预算，否则每次都卡在 10 秒的快速试探上。
      probeMs: { normal: 60_000, batch: 90_000 },
    });
  }

  return NORMAL_ORDER.map((key) => built.get(key)).filter((m): m is VisionModelSpec => Boolean(m));
}

/** 按优先级给出这次要试的模型序列 */
export function visionChain(tier: VisionTier): VisionModelSpec[] {
  const all = visionModels();
  const order = tier === "batch" ? BATCH_ORDER : NORMAL_ORDER;
  const out = order.map((key) => all.find((m) => m.key === key)).filter((m): m is VisionModelSpec => Boolean(m));
  // 一个都没配时，把「为什么没有」留在调用方能看到的地方（visionStatus 负责翻译）
  return out;
}

/** 一次识别里，图多到多少张就按「批量」处理 */
export const BATCH_IMAGE_THRESHOLD = 2;
