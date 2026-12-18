/**
 * 环境变量兼容层。
 *
 * 本项目的配置名随接入的供应商变化，历史上用过 AI_* / APIFY_TOKEN / ACTOR_*。
 * 统一在这里做「新名字优先、旧名字兜底」，其余文件只读这里的函数，不要再散着写 process.env。
 *
 * 当前约定：
 * - 大模型（DeepSeek，OpenAI 兼容）：DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL / DEEPSEEK_MODEL
 * - 采集（Apify）：APIFY_API_TOKEN
 * - 采集闸门：SOHOGPT_APIFY_MAX_ITEMS / SOHOGPT_APIFY_MAX_CHARGE_USD / SOHOGPT_APIFY_MAX_CONCURRENCY
 */

/** 按顺序取第一个非空值（会 trim）。全空返回 ""。 */
export function pickEnv(...names: string[]): string {
  for (const name of names) {
    const v = process.env[name];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** 按顺序取第一个能解析成非负数的值。全无返回 fallback。 */
export function pickNum(names: string[], fallback: number): number {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return fallback;
}

// ---- 大模型 ----
export const aiKey = () => pickEnv("DEEPSEEK_API_KEY", "AI_API_KEY");
export const aiBase = () => pickEnv("DEEPSEEK_BASE_URL", "AI_BASE_URL") || "https://api.openai.com/v1";
export const aiModel = () => pickEnv("DEEPSEEK_MODEL", "AI_MODEL") || "gpt-4o-mini";
/** 分任务模型覆盖（可选），不设就用 aiModel() */
export const aiModelFor = (task: "judge" | "write") =>
  task === "judge" ? pickEnv("DEEPSEEK_MODEL_JUDGE", "AI_MODEL_JUDGE") : pickEnv("DEEPSEEK_MODEL_WRITE", "AI_MODEL_WRITE");

/**
 * 视觉模型池：Gemini（免费额度优先）+ GLM（兜底）。
 *
 * 两家的密钥刻意都不回落到 DEEPSEEK_API_KEY：对话模型是 deepseek-chat，它不收图片，
 * 拿主模型 key 去调只会得到一个「看起来成功、其实没看图」的结果。
 * 老名字 SOHOGPT_VISION_* / VISION_* 继续兜底，免得之前配过的人要重配一遍。
 */
export const geminiKey = () => pickEnv("GEMINI_API_KEY", "SOHOGPT_VISION_API_KEY", "VISION_API_KEY");
export const geminiBase = () =>
  (pickEnv("GEMINI_BASE_URL", "SOHOGPT_VISION_BASE_URL", "VISION_BASE_URL") ||
    "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/+$/, "");
export const glmKey = () => pickEnv("GLM_API_KEY", "SOHOGPT_GLM_API_KEY");
export const glmBase = () =>
  (pickEnv("GLM_BASE_URL", "SOHOGPT_GLM_BASE_URL") || "https://open.bigmodel.cn/api/paas/v4").replace(/\/+$/, "");

/** 模型 ID 可覆盖（默认值见 lib/vision-models.ts 的注册表） */
export const geminiModelLite = () => pickEnv("GEMINI_MODEL_LITE");
export const geminiModelGemma = () => pickEnv("GEMINI_MODEL_GEMMA");
export const geminiModelFallback = () => pickEnv("GEMINI_MODEL_FALLBACK");
export const glmModel = () => pickEnv("GLM_MODEL");
/** 单次视觉请求超时（毫秒），默认 90 秒：模型看图比读文本慢得多 */
export const visionTimeoutMs = () => pickNum(["VISION_TIMEOUT_MS", "SOHOGPT_VISION_TIMEOUT_MS"], 90_000);
/**
 * 链上「先试一下」的模型用这个超时。
 *
 * 实测 Gemini Flash 在容量紧张时会整条连接挂死（不是报错，就是没有响应）：
 * 用 90 秒等它，等于每次识别都先白等一分半再降级。正常一次单图识别 1~4 秒就回，
 * 所以给 10 秒足够；短超时 + 冷却期能让降级在几秒内发生，它恢复后冷却一过又会回到首选。
 *
 * 慢模型（Gemma 4 31B）不吃这个值，它在注册表里带自己的 `probeMs`。
 */
export const visionProbeTimeoutMs = () => pickNum(["VISION_PROBE_TIMEOUT_MS"], 10_000);
/** 某个模型超时/连不上之后，先跳过它多久（毫秒） */
export const visionCooldownMs = () => pickNum(["VISION_COOLDOWN_MS"], 240_000);

// ---- 采集 ----
export const apifyToken = () => pickEnv("APIFY_API_TOKEN", "APIFY_TOKEN");
export const apifyBase = () => (pickEnv("APIFY_API_BASE") || "https://api.apify.com/v2").replace(/\/+$/, "");
export const apifyConfigured = () => Boolean(apifyToken());

// ---- 搜索（找公司 / 找人 / 补邮箱 / 通用搜索）----
export const exaKey = () => pickEnv("EXA_API_KEY");
export const exaBase = () => (pickEnv("EXA_API_BASE") || "https://api.exa.ai").replace(/\/+$/, "");
export const tavilyKey = () => pickEnv("TAVILY_API_KEY");
export const tavilyBase = () => (pickEnv("TAVILY_API_BASE") || "https://api.tavily.com").replace(/\/+$/, "");

/** 找公司 / 通用搜索的主服务选择（1129：补邮箱固定 Tavily，找公司固定 Exa） */
export const companySearchProvider = () => (pickEnv("SOHOGPT_COMPANY_SEARCH_PROVIDER") || "exa").toLowerCase();
export const webSearchProvider = () => (pickEnv("SOHOGPT_WEB_SEARCH_PROVIDER") || "tavily").toLowerCase();
/** 单次搜索请求超时（毫秒），默认 25 秒 */
export const searchTimeoutMs = () => pickNum(["SOHOGPT_SEARCH_TIMEOUT_MS"], 25_000);

/**
 * 托管流程的采集引擎，两档：
 *   hybrid  （默认）搜索层（Exa + Tavily + 自建爬虫）先试，没结果再启 Apify 兜底
 *   apify   只走 Apify，跳过搜索层
 *
 * 1129：原来的第三档（搜索层独挑、不启 Apify）随该供应商一起删除，
 * 环境变量若是旧值，一律按 hybrid 处理。
 */export type SourcingMode = "hybrid" | "apify";
export function sourcingMode(): SourcingMode {
  const v = pickEnv("SOHOGPT_SOURCING").trim().toLowerCase();
  return v === "apify" ? "apify" : "hybrid";
}

/**
 * 补邮箱降级（付费层额度耗尽 → 网页兜底）的观察期。
 * 这段时间内不再把请求派给付费层；到期后允许一次试探，成功就自动解除降级。
 * 没有这个值，「降级」只写在界面上，实际路由不变（审计结论 #5）。
 */
export const emailDegradeTtlMs = () => pickNum(["SOHOGPT_EMAIL_DEGRADE_TTL_MS"], 30 * 60_000);

/**
 * 同一条线索「补邮箱失败」的冷却期。
 *
 * 失败必须落标记，否则下一 tick（10 秒后）会从头重放整条付费链（审计结论 #3）；
 * 但也不能永久记住失败——服务抖一次就把线索判死同样不对。
 * 这条是「记住多久」的答案：默认 30 分钟，之后允许再试一次。
 */
export const lookupFailTtlMs = () => pickNum(["SOHOGPT_LOOKUP_FAIL_TTL_MS"], 30 * 60_000);

/**
 * 搜索层各家的并发上限（进程内信号量）。
 *
 * `runCampaigns` 是 `Promise.all(active.map(runOne))`，任务数越多并发越高；
 * 以前只有 Apify 有闸门，Exa/Tavily 完全没有（审计结论 #6），
 * 3 个任务峰值约 12–18 个并发搜索请求，容易撞 429 或 403。
 *
 * 默认 4 与 `mapLimit(rows, 4)` 一致：不降低单批吞吐，只挡住「多任务叠加」。
 */
export const searchConcurrency = (provider: "exa" | "tavily") => {
  const name = { exa: "SOHOGPT_EXA_MAX_CONCURRENCY", tavily: "SOHOGPT_TAVILY_MAX_CONCURRENCY" }[provider];
  return Math.max(1, Math.floor(pickNum([name], 4)));
};
