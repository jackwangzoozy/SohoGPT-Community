/**
 * 视觉识别入口：一次调用 = 一次「按优先级试链 + 额度闸门 + 降级兜底」。
 *
 * 编排规则（与产品口径一致）：
 *  1. 正常顺序 3.5 Flash Lite → 3.6 Flash → GLM-4.6V-Flash → Gemma 4 31B：
 *     前三个在免费额度内用，谁用完就跳过谁，三个都用完由 Gemma 4 31B 兜底；
 *     Gemma 额度恢复（次日零点）后前三个也自动回到优先位，顺序天然如此，不需要额外状态；
 *  2. 一次要认 2 张以上算批量，跳过 3.6 Flash（一天只有 20 次，留给单图认准），
 *     走 3.5 Lite（500 次/天）→ GLM → Gemma 4 31B（14400 次/天）；
 *  3. 某个模型今天额度用完 → 跳过，交给下一个；额度恢复（次日零点）自动回到 Gemini；
 *  4. 全都没额度 → 统一文案「Gemini和GLM免费额度已用完！」；
 *  5. 只是这一分钟排不上（RPM/TPM）→ 换下一个模型，不排队干等；
 *     唯独 GLM 并发=1 时会排队（等它比直接跳到慢模型强）。
 *
 * 图片从不上日志：失败只记状态码和首行原因，base64 一个字都不落盘。
 */
import { visionCooldownMs, visionProbeTimeoutMs, visionTimeoutMs } from "./env";
import { BATCH_IMAGE_THRESHOLD, visionChain, visionModels, type VisionModelSpec, type VisionTier } from "./vision-models";
import { checkAvailability, coolDownFor, markExhausted, nextDayStart, noteCall, noteSuccess, quotaSnapshot, refineTokens, refundCall, withSlot, type SkipReason } from "./vision-limits";

/** 额度真的用完了（不是「这一分钟满了」）时的统一文案 */
export const QUOTA_EXHAUSTED_MESSAGE = "Gemini和GLM免费额度已用完！";
/** 这一分钟排不上时的文案：别让用户以为额度没了 */
const BUSY_MESSAGE = "视觉模型这一分钟排不上（请求数已满），等一分钟再试。";

/** 一张图按 1200 输入 token 估（实测一张整屏截图约 1110），只用于 TPM 前的预判 */
const TOKENS_PER_IMAGE = 1200;

export type VisionOutcome =
  | { ok: true; text: string; modelKey: string; label: string; tier: VisionTier; images: number; promptTokens: number }
  | { ok: false; code: "quota" | "busy" | "config" | "upstream"; message: string };

export type VisionStatus = {
  available: boolean;
  /** 当前会优先用哪个（给提示文案用） */
  model: string;
  /** available=false 时的一句话 */
  reason: string;
  models: {
    key: string;
    label: string;
    provider: "gemini" | "glm";
    available: boolean;
    usedToday: number;
    dailyLimit: number;
    usedThisMinute: number;
    rpmLimit: number;
    reason: string;
  }[];
};

const hasImage = (url: string) => typeof url === "string" && /^data:image\//i.test(url);

export function estimateTokens(text: string, images: number) {
  return Math.max(1, Math.round(text.length / 3) + images * TOKENS_PER_IMAGE);
}

/**
 * 现在各路模型的额度状况。页面上的「视觉识别：可用 / 今日已用 3/20」也读这里。
 * 注意它会把「今天确实用完了」写进额度文件 —— 这是事实，不是副作用。
 */
export function visionStatus(): VisionStatus {
  const models = visionModels();
  if (!models.length) {
    return { available: false, model: "", reason: "未配置视觉模型（GEMINI_API_KEY / GLM_API_KEY）", models: [] };
  }
  const snapshots = models.map((spec) => {
    const snap = quotaSnapshot(spec);
    return {
      key: spec.key,
      label: spec.label,
      provider: spec.provider,
      available: snap.available,
      usedToday: snap.usedToday,
      dailyLimit: snap.dailyLimit,
      usedThisMinute: snap.usedThisMinute,
      rpmLimit: snap.rpmLimit,
      reason: snap.reason,
    };
  });
  const usable = snapshots.find((s) => s.available);
  return {
    available: Boolean(usable),
    model: usable?.label ?? "",
    reason: usable ? "" : QUOTA_EXHAUSTED_MESSAGE,
    models: snapshots,
  };
}

/**
 * 让视觉模型读图。
 *
 * @param images data URL 数组（`data:image/png;base64,...`）
 * @param prompt 这次要它做什么（照抄文字 / 描述画面 / 输出 JSON）
 */
export async function readImages(
  images: string[],
  prompt: string,
  opts: { tier?: VisionTier; maxTokens?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<VisionOutcome> {
  const clean = (Array.isArray(images) ? images : []).filter(hasImage);
  if (!clean.length) return { ok: false, code: "upstream", message: "没有可识别的图片" };

  const tier: VisionTier = opts.tier ?? (clean.length >= BATCH_IMAGE_THRESHOLD ? "batch" : "normal");
  const chain = visionChain(tier);
  if (!chain.length) return { ok: false, code: "config", message: visionStatus().reason };

  const est = estimateTokens(prompt, clean.length);
  const skipped: { key: string; why: SkipReason; daily: boolean }[] = [];
  /** 连不上的上游地址：同域名下的兄弟模型没必要再各等一次超时 */
  const deadHosts = new Set<string>();
  let lastError = "";

  for (const [index, spec] of chain.entries()) {
    if (deadHosts.has(spec.baseUrl)) {
      skipped.push({ key: spec.key, why: "busy", daily: false });
      continue;
    }
    const check = checkAvailability(spec, est);
    if (!check.ok) {
      const daily = check.why === "rpd" || (check.why === "exhausted" && (check.until ?? 0) > Date.now() + 5 * 60_000);
      skipped.push({ key: spec.key, why: check.why, daily });
      continue;
    }

    noteCall(spec, est);
    // 链尾是最后一道（现在是 Gemma 4 31B），给整档超时 —— 它慢，90 秒才够；
    // 前面的模型只做快速尝试，等它不如换下一个。慢模型在注册表里带自己的 probeMs。
    // 并发位：GLM 只有 1，withSlot 会为它排队，与它在链上排第几无关。
    const isLast = index === chain.length - 1;
    // 非链尾模型用短超时：上游挂死时，90 秒的等待把一单识别拖成一分半才降级。
    // 多图（扫描件转图 / 批量）本来就慢，给的时间要宽一档，否则会把正常的慢请求当成挂死。
    // 慢模型（Gemma 4 31B：小图 28 秒、表格图 77 秒）在注册表里带自己的 probeMs，不吃这个默认值。
    const probe = spec.probeMs
      ? spec.probeMs[tier]
      : clean.length >= BATCH_IMAGE_THRESHOLD
        ? 30_000
        : visionProbeTimeoutMs();
    const budget = isLast ? visionTimeoutMs() : Math.min(visionTimeoutMs(), probe);
    const result = await withSlot(spec, () => callOnce(spec, clean, prompt, { ...opts, timeoutMs: budget }), Math.min(budget, 45_000)).catch(
      (e: Error) => ({ kind: "transient" as const, message: e?.message || "调用失败", timedOut: false }),
    );

    if (result.kind === "ok") {
      refineTokens(spec, result.promptTokens);
      noteSuccess(spec);
      return { ok: true, text: result.text, modelKey: spec.key, label: spec.label, tier, images: clean.length, promptTokens: result.promptTokens };
    }
    if (result.kind === "quota") {
      markExhausted(spec, result.reason, result.until);
      // 429 分两种：每日额度用完（等到次日）和这一分钟太密（等一分钟）。
      // 只有前者能说「额度已用完」；后者说这句会把用户吓一跳。
      skipped.push({ key: spec.key, why: "exhausted", daily: result.until > Date.now() + 5 * 60_000 });
      lastError = result.reason;
      continue;
    }
    if (result.kind === "fatal") {
      // 参数/密钥/模型名这类错，换模型也救不了 —— 立刻如实报，别把 GLM 的额度也搭进去
      return { ok: false, code: "upstream", message: result.message };
    }
    // 超时 / 连不上 / 上游容量不足：这次已经白等了，不能让后面的每次识别都再等一遍。
    //
    // 三者要分开处理，因为「有没有花掉一次额度」不一样（实测对账过）：
    //  - 超时：请求已经送达 Google 并计入 RPD，只是没等到回包 → 不退额度，本地账本要认这笔；
    //  - 连不上：连接都没建立（多半是没开代理）→ 请求没出去，退额度；
    //  - 503：上游自己说没容量，按送达处理（不退），并明确标成「容量」而不是「额度」。
    // 冷却时间按连败次数递增，免得把一天 20 次的额度耗在反复试探上。
    if (result.timedOut || /连不上/.test(result.message)) {
      const cooldown = coolDownFor(spec, visionCooldownMs());
      if (!result.timedOut) {
        refundCall(spec);
        // 整个域名都不通时，同地址的兄弟模型再各等一次超时没有意义 —— 直接跳到别家
        deadHosts.add(spec.baseUrl);
      }
      markExhausted(spec, `刚刚超时，先跳过 ${Math.round(cooldown / 60_000)} 分钟`, Date.now() + cooldown);
    } else if (/503|high demand|繁忙|暂时不可用/.test(result.message)) {
      const cooldown = coolDownFor(spec, visionCooldownMs());
      markExhausted(spec, `上游容量不足（503），先跳过 ${Math.round(cooldown / 60_000)} 分钟`, Date.now() + cooldown);
    }
    lastError = result.message;
  }

  const allSkipped = skipped.length >= chain.length;
  const allQuota = allSkipped && skipped.every((s) => s.daily);
  if (allQuota) return { ok: false, code: "quota", message: QUOTA_EXHAUSTED_MESSAGE };
  if (allSkipped && !deadHosts.size) return { ok: false, code: "busy", message: BUSY_MESSAGE };

  /**
   * 有域名连不上时，把这一点写进结论。
   *
   * 这是关掉代理后最常见的失败：Google 整域不通，链最后只剩 GLM 甚至全灭。
   * 只报「Gemini 3.5 Flash Lite 连不上」会让人以为要换模型，实际上要开代理。
   */
  if (deadHosts.size) {
    const host = hostLabel([...deadHosts][0]);
    const google = /googleapis\.com|google\.com$/.test([...deadHosts].join(" "));
    return {
      ok: false,
      code: "upstream",
      message: `视觉模型连不上 ${host}${google ? "（国内访问 Google 需要代理）" : ""}，这次没有识别。${allSkipped ? "" : `另外：${lastError}`}`,
    };
  }
  return { ok: false, code: "upstream", message: lastError || "视觉模型没有返回内容" };
}

/** baseUrl → 可读域名（日志和用户提示里都只露域名，不露路径和 key） */
function hostLabel(baseUrl?: string) {
  if (!baseUrl) return "上游";
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/* ------------------------------ 单次调用 ------------------------------ */

type CallResult =
  | { kind: "ok"; text: string; promptTokens: number }
  | { kind: "quota"; reason: string; until: number }
  | { kind: "fatal"; message: string }
  | { kind: "transient"; message: string; timedOut?: boolean };

/** OpenAI 兼容的 chat/completions 回包，只取用得到的字段 */
type RawReply = {
  choices?: { message?: { content?: unknown }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number };
  error?: unknown;
};

async function callOnce(
  spec: VisionModelSpec,
  images: string[],
  prompt: string,
  opts: { maxTokens?: number; signal?: AbortSignal; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<CallResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? visionTimeoutMs());
  const onAbort = () => ctl.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const res = await doFetch(`${spec.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${spec.apiKey}` },
      body: JSON.stringify({
        model: spec.model,
        temperature: 0,
        max_tokens: opts.maxTokens ?? 4000,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              ...images.map((url) => ({ type: "image_url", image_url: { url } })),
            ],
          },
        ],
      }),
      signal: ctl.signal,
    });

    const raw = await res.text();

    if (!res.ok) {
      const quota = classifyQuota(res.status, raw);
      if (quota) return { kind: "quota", reason: quota.reason, until: quota.until };
      if (res.status === 401 || res.status === 403) return { kind: "fatal", message: `${spec.label} 密钥无效或没有权限（${res.status}）` };
      if (res.status === 404) return { kind: "fatal", message: `${spec.label} 模型不存在（${spec.model}），请检查模型 ID` };
      if (res.status === 400 || res.status === 413 || res.status === 422) {
        return { kind: "fatal", message: `${spec.label} 不接受这次请求（${res.status}）：${firstLine(raw)}` };
      }
      return { kind: "transient", message: `${spec.label} 暂时不可用（${res.status}）` };
    }

    let json: RawReply | null = null;
    try {
      json = JSON.parse(raw) as RawReply;
    } catch {
      return { kind: "transient", message: `${spec.label} 返回了无法解析的内容` };
    }
    // 有的网关 200 里塞 error
    if (json?.error) {
      const quota = classifyQuota(200, raw);
      if (quota) return { kind: "quota", reason: quota.reason, until: quota.until };
      return { kind: "transient", message: `${spec.label}：${firstLine(raw)}` };
    }

    const choice = json?.choices?.[0];
    const text = stripThought(flatten(choice?.message?.content)).trim();
    if (!text) return { kind: "transient", message: `${spec.label} 没有返回正文` };
    // 会思考的模型，思考 token 与正文抢同一个 max_tokens 预算。被截断时正文是「半页」，
    // 看起来有内容却少了一半 —— 交给下一个模型重来，比把半截转录写进公司档案强。
    if (spec.stripsThought && choice?.finish_reason === "length") {
      return { kind: "transient", message: `${spec.label} 输出被截断（思考 + 正文超过上限）` };
    }
    return { kind: "ok", text, promptTokens: Number(json?.usage?.prompt_tokens) || 0 };
  } catch (e) {
    const name = (e as { name?: string })?.name || "";
    if (name === "AbortError") return { kind: "transient", message: `${spec.label} 超时`, timedOut: true };
    return { kind: "transient", message: `${spec.label} 连不上：${(e as Error)?.message?.slice(0, 80) || "网络错误"}` };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** content 可能是字符串，也可能是 [{type:"text",text}] 这种分段 */
function flatten(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .join("");
  }
  return "";
}

/**
 * 剥掉 Gemma 系列夹在正文里的思考内容。
 *
 * 实测 `gemma-4-31b-it` 走 Google 的 OpenAI 兼容端点时，会返回这样的 content：
 *   `<thought>* Input: An image… / * Line 1: "CERTIFICATE"…</thought>CERTIFICATE\nISO 9001:2015…`
 * 不剥的话，识别结果第一段会是模型的推理过程，被原样写进「图片内容」甚至公司档案。
 *
 * 只有配对的 `<thought>…</thought>` 才整段删；万一被截断只剩开标签，
 * 从开标签起全部丢掉（那之后的正文本来也不完整）。
 */
function stripThought(text: string): string {
  if (!/<thought>/i.test(text)) return text;
  const out = text.replace(/<thought>[\s\S]*?<\/thought>/gi, "");
  const open = out.search(/<thought>/i);
  return open >= 0 ? out.slice(0, open) : out;
}

function firstLine(raw: string) {
  const line = raw.split("\n")[0] ?? "";
  return line.slice(0, 160);
}

/**
 * 429 里区分「今天用完了」和「这一分钟太密了」。
 *
 * Gemini 的 429 带 quotaId（…PerDay… / …PerMinute…），GLM 是业务码 + 中文文案。
 * 区分开的意义：前者要等到次日零点才回来（换模型），后者等一分钟就好。
 * 两种都算 quota，只是恢复时间不同。
 */
function classifyQuota(status: number, raw: string): { reason: string; until: number } | null {
  const hit = /quota|rate.?limit|too many requests|exceeded|resource_exhausted|并发|频率|限流|额度|余额|上限/i.test(raw);
  if (status === 429) {
    const perDay = /per.?day|perday|daily|每日|当天|今日|余额不足|insufficient|quota.?exceeded.*(day|daily)/i.test(raw);
    return perDay ? { reason: "今日免费额度已用完", until: nextDayStart() } : { reason: "这一分钟请求过于频繁", until: Date.now() + 60_000 };
  }
  if ((status === 403 || status === 200) && hit) {
    const perDay = /per.?day|perday|daily|每日|今日|余额不足|insufficient/i.test(raw);
    return { reason: perDay ? "今日免费额度已用完" : "额度受限", until: perDay ? nextDayStart() : Date.now() + 60_000 };
  }
  return null;
}

/* ------------------------------ 两个现成用途 ------------------------------ */

/**
 * 扫描件：照抄每一页的文字，不要总结（后面还要拿去做结构化）。
 * 注意它只做「转录」，证书号/有效期这类结构化交给 profile-images 的 prompt。
 */
export const SCAN_PROMPT = [
  "这是一份扫描文档（公司资料、产品手册、报价单或资质证书）的页面截图，按顺序排列。",
  "请把每一页上的文字**照原样**转录成纯文本，按页用空行分隔，不要总结、不要翻译、不要补充任何图上看不到的内容。",
  "表格按行转录，用制表符分隔单元格。看不清的字用「□」代替，整页没有文字就跳过这一页。",
].join("\n");

/**
 * 聊天/资源库里随手传的图：说清「这张图里有什么」。
 * 必须明确要求「没看清就说没看清」——否则模型会照着文件名编内容。
 */
export const DESCRIBE_PROMPT = [
  "请用中文说明这张图里能看到的内容，供后续对话使用。要求：",
  "1. 先一句话说这是什么（截图 / 照片 / 证书 / 表格 / 产品图 / 聊天记录 等）；",
  "2. 再列出图中真正可辨认的信息：文字、数字、表格数据、产品特征、界面元素；",
  "3. 只有确实看不清时写「看不清」，不要猜测，不要补全，不要根据文件名推断内容；",
  "4. 总长度控制在 300 字以内，不要加任何开场白。",
].join("\n");

/**
 * 客户来信里夹带的图片（截图 / 图纸 / 报价单照片 / 手写备注）。
 *
 * 邮件正文常常只有一句「详见附件图片」，信息全在图里；不识别的话，
 * 后续跟进、意图分类都只能对着一句空话做判断。
 */
export const MAIL_IMAGE_PROMPT = [
  "这些是客户邮件里附带的图片，按顺序排列。请用中文提取对跟进有用的信息：",
  "1. 每张图先说是什么（产品照片 / 图纸 / 报价单 / 截图 / 名片 / 手写便条 等）；",
  "2. 图中的文字、数字、价格、规格、型号、交期、联系方式要**照原样**抄下来，不要换算、不要润色；",
  "3. 分辨不清的写「看不清」，不要猜；",
  "4. 按「图1：…」「图2：…」分段，总长度控制在 500 字以内，不要开场白。",
].join("\n");

/**
 * 官网上抓下来的图片：资质证书、荣誉墙、车间实拍。
 *
 * 这类东西官网正文里通常只有一行「已通过 ISO9001 认证」，证书号、发证机构、有效期
 * 全在图片里，而这些恰好是公司档案里最有用的字段。
 */
export const SITE_IMAGE_PROMPT = [
  "这些是从一家公司官网上抓取的图片，按顺序排列。请用中文提取可用于公司档案的信息：",
  "1. 每张图先说是什么（资质证书 / 荣誉 / 车间照片 / 产品图 / logo 等）；",
  "2. 证书必须抄下：证书名称、编号、认证机构、有效期、认证范围，照原样，不要润色；",
  "3. 看不清的写「看不清」，不要猜编号或日期 —— 错一个数字比没有更糟；",
  "4. 只是图标、装饰、横幅的直接写「无信息」；",
  "5. 按「图1：…」「图2：…」分段，总长度 400 字以内，不要开场白。",
].join("\n");

/** 单张图片文件送识别的上限：再大 base64 之后会顶到上游的体积限制 */
const MAX_INLINE_IMAGE_BYTES = 3_000_000;

/**
 * 给附件（图片）生成一段「图里有什么」的摘要，写进 `files.textExcerpt`。
 *
 * 之前这条链路是断的：图片经过 `extractText` 一定返回空串，聊天里模型拿到的
 * 只是一句「（该文件未解析为文本，不可声称读过内容）」—— 用户贴张截图问「这个怎么样」，
 * 模型其实什么都没看见。这里补上，并且**失败不抛错**：图照常入库，
 * 摘要位置写清「未识别 + 原因」，让模型知道它没看过这张图，而不是假装看过。
 */
export async function describeImage(bytes: Buffer, mime: string): Promise<{ ok: boolean; text: string }> {
  if (!/^image\/(png|jpe?g|webp)$/i.test(mime)) return { ok: false, text: "这个图片格式不支持识别（只支持 PNG / JPG / WEBP）" };
  if (bytes.length > MAX_INLINE_IMAGE_BYTES) return { ok: false, text: `图片超过 ${Math.round(MAX_INLINE_IMAGE_BYTES / 1024 / 1024)}MB，没有识别` };

  const dataUrl = `data:${mime.toLowerCase()};base64,${bytes.toString("base64")}`;
  const result = await readImages([dataUrl], DESCRIBE_PROMPT, { maxTokens: 800 });
  if (!result.ok) return { ok: false, text: result.message };
  return { ok: true, text: result.text };
}
