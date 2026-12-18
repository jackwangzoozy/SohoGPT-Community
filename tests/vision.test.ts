/**
 * 视觉识别编排：调用链顺序、批量判定、额度闸门、兜底文案、GLM 串行、思考内容清洗。
 *
 * 不真调模型 —— 注入假 fetch，请求体和响应结构照实测抄。
 * 额度账本指向临时文件，跑测试不会动到 data/vision-usage.json 里真实的次数
 * （3.6 Flash 一天只有 20 次，测试把它烧掉就真没法用了）。
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// key 只是为了让「模型进不进链」成立，请求全被注入的 fetch 拦下
process.env.GEMINI_API_KEY = "gem-test";
process.env.GEMINI_BASE_URL = "https://gemini.test/v1beta/openai";
process.env.GEMINI_MODEL_LITE = "gemini-3.5-flash-lite";
process.env.GEMINI_MODEL_FALLBACK = "gemini-3.6-flash";
process.env.GEMINI_MODEL_GEMMA = "gemma-4-31b-it";
process.env.GLM_API_KEY = "glm-test";
process.env.GLM_BASE_URL = "https://glm.test/api/paas/v4";
process.env.GLM_MODEL = "glm-4.6v-flash";

const USAGE_FILE = join(tmpdir(), `soho-vision-usage-${crypto.randomUUID()}.json`);
process.env.VISION_USAGE_FILE = USAGE_FILE;

import { QUOTA_EXHAUSTED_MESSAGE, estimateTokens, readImages, visionStatus } from "../lib/vision";
import { visionChain, visionModels } from "../lib/vision-models";
import { coolDownFor, markExhausted, noteCall, noteSuccess, quotaSnapshot, resetQuotaState, withSlot } from "../lib/vision-limits";

/* ------------------------------ 假上游 ------------------------------ */

type Seen = { host: string; model: string };

function fakeFetch(make: (seen: Seen) => Response, calls: Seen[] = []): typeof fetch {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    const seen = { host: new URL(url).host, model: String(body.model ?? "") };
    calls.push(seen);
    return make(seen);
  }) as unknown as typeof fetch;
}

const okBody = (text: string, promptTokens = 1500) =>
  new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: promptTokens } }), {
    status: 200,
  });

/** 被 max_tokens 截断的回包：正文有内容，但只是半截 */
const truncatedBody = (text: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "length" }], usage: { prompt_tokens: 1500 } }), {
    status: 200,
  });

const failBody = (status: number, message: string) => new Response(JSON.stringify({ error: { message } }), { status });

/** 一张 1x1 PNG，够过 data:image 校验 */
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

const spec = (key: string) => {
  const found = visionModels().find((m) => m.key === key);
  assert.ok(found, `模型 ${key} 应该在清单里`);
  return found;
};

/** 把某个模型标成「今天用完了」，省得为了耗尽 14400 次额度循环一万多次 */
const burnToday = (key: string) => markExhausted(spec(key), "今日免费额度已用完");

beforeEach(() => {
  resetQuotaState(); // 先停掉落盘 debounce，否则删完文件又被写回来
  rmSync(USAGE_FILE, { force: true });
});

/* ------------------------------ 调用链 ------------------------------ */

test("没配任何 key 时链为空，如实报配置缺失而不是假装识别失败", async () => {
  const gem = process.env.GEMINI_API_KEY;
  const glm = process.env.GLM_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GLM_API_KEY;
  try {
    assert.equal(visionChain("normal").length, 0);
    const out = await readImages([PNG], "读一下", { fetchImpl: fakeFetch(() => okBody("x")) });
    assert.equal(out.ok, false);
    assert.equal(out.code, "config");
    assert.match(out.message, /GEMINI_API_KEY/);
  } finally {
    process.env.GEMINI_API_KEY = gem;
    process.env.GLM_API_KEY = glm;
  }
});

test("正常链顺序：3.5 Lite → 3.6 Flash → GLM → Gemma 4 31B 兜底", () => {
  assert.deepEqual(
    visionChain("normal").map((m) => m.key),
    ["gemini-3.5-flash-lite", "gemini-3.6-flash", "glm-4.6v-flash", "gemma-4-31b"],
  );
});

test("批量链跳过 3.6 Flash，只留 Lite、GLM 和 Gemma", () => {
  assert.deepEqual(visionChain("batch").map((m) => m.key), ["gemini-3.5-flash-lite", "glm-4.6v-flash", "gemma-4-31b"]);
});

test("单张图走正常链，两张图自动按批量处理", async () => {
  const one = await readImages([PNG], "看这张", { fetchImpl: fakeFetch(() => okBody("单图")) });
  assert.equal(one.ok, true);
  assert.equal(one.ok && one.tier, "normal");
  assert.equal(one.ok && one.modelKey, "gemini-3.5-flash-lite");

  resetQuotaState();
  const calls: Seen[] = [];
  const two = await readImages([PNG, PNG], "看这两张", { fetchImpl: fakeFetch(() => okBody("两张"), calls) });
  assert.equal(two.ok, true);
  assert.equal(two.ok && two.tier, "batch");
  assert.equal(calls[0]?.model, "gemini-3.5-flash-lite");
});

/* ------------------------------ 额度闸门 ------------------------------ */

test("Lite 今天 500 次用完后自动交给 3.6 Flash", async () => {
  const lite = spec("gemini-3.5-flash-lite");
  for (let i = 0; i < lite.rpd; i++) noteCall(lite, 100);

  const calls: Seen[] = [];
  const out = await readImages([PNG], "读", { fetchImpl: fakeFetch(() => okBody("来自 3.6"), calls) });
  assert.equal(out.ok, true);
  assert.equal(out.ok && out.modelKey, "gemini-3.6-flash");
  assert.equal(calls.length, 1, "Lite 应该被跳过，不该再发一次请求");
  assert.equal(calls[0]?.model, "gemini-3.6-flash");
});

test("这一分钟 RPM 满了就换下一个，不排队干等", async () => {
  const lite = spec("gemini-3.5-flash-lite");
  for (let i = 0; i < lite.rpm; i++) noteCall(lite, 100);

  const calls: Seen[] = [];
  const out = await readImages([PNG], "读", { fetchImpl: fakeFetch(() => okBody("换人"), calls) });
  assert.equal(out.ok, true);
  assert.equal(out.ok && out.modelKey, "gemini-3.6-flash");
  assert.equal(calls.length, 1);
});

test("前三个模型的额度都用完时，由 Gemma 4 31B 兜底接住", async () => {
  for (const key of ["gemini-3.5-flash-lite", "gemini-3.6-flash", "glm-4.6v-flash"]) burnToday(key);

  const calls: Seen[] = [];
  const out = await readImages([PNG], "读", { fetchImpl: fakeFetch(() => okBody("Gemma 兜底"), calls) });
  assert.equal(out.ok, true);
  assert.equal(out.ok && out.modelKey, "gemma-4-31b");
  assert.equal(calls.length, 1, "前三个都被跳过，只该向 Gemma 发一次");
  assert.equal(calls[0]?.model, "gemma-4-31b-it");
});

test("四个模型额度都耗尽时，给的是那句统一文案", async () => {
  for (const key of ["gemini-3.5-flash-lite", "gemini-3.6-flash", "glm-4.6v-flash", "gemma-4-31b"]) burnToday(key);

  const calls: Seen[] = [];
  const out = await readImages([PNG], "读", { fetchImpl: fakeFetch(() => okBody("不该被调用"), calls) });
  assert.equal(out.ok, false);
  assert.equal(out.code, "quota");
  assert.equal(out.ok === false && out.message, QUOTA_EXHAUSTED_MESSAGE);
  assert.equal(QUOTA_EXHAUSTED_MESSAGE, "Gemini和GLM免费额度已用完！");
  assert.equal(calls.length, 0, "额度全用完时一个请求都不该发出去");
});

test("只是这一分钟被限流时，说的是「等一分钟」而不是「额度用完」", async () => {
  const throttled = fakeFetch(() => failBody(429, "Resource has been exhausted (e.g. check quota). rate limit exceeded"));
  const out = await readImages([PNG], "读", { fetchImpl: throttled });
  assert.equal(out.ok, false);
  assert.equal(out.code, "busy");
  assert.match(out.ok === false ? out.message : "", /等一分钟/);
});

test("上游说每日额度用完后，下一个请求直接跳过它不再撞墙", async () => {
  // 只有 3.6 Flash 说「今日用完」，Lite 还正常 —— Lite 是唯一能接住的那档
  const daily = fakeFetch((seen) =>
    seen.model === "gemini-3.6-flash"
      ? failBody(429, "You exceeded your current quota. quotaId: GenerateRequestsPerDayPerProjectPerModel")
      : okBody("Lite 接住"),
  );
  const first = await readImages([PNG], "读", { fetchImpl: daily });
  assert.equal(first.ok, true);
  assert.equal(first.ok && first.modelKey, "gemini-3.5-flash-lite");
});

test("两个 Gemini 都挂了就落到 GLM，还没轮到 Gemma", async () => {
  const calls: Seen[] = [];
  const out = await readImages([PNG], "读", {
    fetchImpl: fakeFetch(
      (seen) => (seen.model === "gemini-3.5-flash-lite" || seen.model === "gemini-3.6-flash" ? failBody(503, "service unavailable") : okBody("GLM 接住")),
      calls,
    ),
  });
  assert.equal(out.ok, true);
  assert.equal(out.ok && out.modelKey, "glm-4.6v-flash");
  assert.equal(calls.length, 3, "Lite / 3.6 各试一次，GLM 接住，Gemma 不该被惊动");
});

test("前三个全挂时才轮到 Gemma 收尾", async () => {
  const calls: Seen[] = [];
  const out = await readImages([PNG], "读", {
    fetchImpl: fakeFetch((seen) => (seen.model === "gemma-4-31b-it" ? okBody("Gemma 收尾") : failBody(503, "service unavailable")), calls),
  });
  assert.equal(out.ok, true);
  assert.equal(out.ok && out.modelKey, "gemma-4-31b");
  assert.equal(calls.length, 4, "Lite / 3.6 / GLM 全挂之后才轮到 Gemma");
});

test("503（Google 侧没容量）也会进冷却，不是我们的额度问题", async () => {
  const demand = failBody(503, "This model is currently experiencing high demand. Spikes in demand are usually temporary.");
  const first = await readImages([PNG], "读", {
    fetchImpl: fakeFetch((seen) => (seen.model === "gemini-3.5-flash-lite" ? demand : okBody("3.6 接住"))),
  });
  assert.equal(first.ok, true);
  assert.equal(first.ok && first.modelKey, "gemini-3.6-flash");

  const reason = visionStatus().models.find((m) => m.key === "gemini-3.5-flash-lite")?.reason ?? "";
  assert.match(reason, /503|容量/);
  assert.ok(!/额度/.test(reason), "容量不足不能说成额度用完");

  // 冷却期内不再向 Lite 发请求
  const calls: Seen[] = [];
  await readImages([PNG], "读", { fetchImpl: fakeFetch(() => okBody("再来"), calls) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.model, "gemini-3.6-flash");
});

test("整个域名连不上时，同地址的兄弟模型不再各等一次超时", async () => {
  const calls: Seen[] = [];
  // 模拟「没开代理」：Google 的域名直接连不上（TypeError: fetch failed），GLM 正常
  const fake = ((input: unknown, init?: { body?: unknown }) => {
    const host = new URL(String(input)).host;
    const model = String((JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "");
    calls.push({ host, model });
    if (host === "gemini.test") throw new TypeError("fetch failed");
    return Promise.resolve(okBody("GLM 接住"));
  }) as unknown as typeof fetch;

  const out = await readImages([PNG], "读", { fetchImpl: fake });
  assert.equal(out.ok, true);
  assert.equal(out.ok && out.modelKey, "glm-4.6v-flash");
  assert.deepEqual(
    calls.map((c) => c.model),
    ["gemini-3.5-flash-lite", "glm-4.6v-flash"],
    "3.6 和 Gemma 跟 Lite 同一个域名，不该再各白等一次",
  );
});

test("全都连不上时，说的是「连不上需要代理」而不是「这一分钟排不上」", async () => {
  // 用真实的 Google 域名，才能验到「国内需要代理」这句提示
  const prev = process.env.GEMINI_BASE_URL;
  process.env.GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
  try {
    const fake = (() => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const out = await readImages([PNG], "读", { fetchImpl: fake });
    assert.equal(out.ok, false);
    assert.equal(out.code, "upstream");
    const message = out.ok === false ? out.message : "";
    assert.match(message, /连不上/);
    assert.match(message, /代理/);
    assert.match(message, /generativelanguage\.googleapis\.com/);
  } finally {
    process.env.GEMINI_BASE_URL = prev;
  }
});

test("密钥错误（401）立刻如实报错，不把后面几个模型的额度也搭进去", async () => {
  const calls: Seen[] = [];
  const out = await readImages([PNG], "读", {
    fetchImpl: fakeFetch(() => failBody(401, "invalid api key"), calls),
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, "upstream");
  assert.match(out.ok === false ? out.message : "", /密钥无效/);
  assert.equal(calls.length, 1, "参数类错误换模型也救不了，只该试一次");
});

test("额度快照能说出「今天用了几次 / 上限多少」", () => {
  const lite = spec("gemini-3.5-flash-lite");
  noteCall(lite, 1200);
  noteCall(lite, 1200);
  const snap = quotaSnapshot(lite);
  assert.equal(snap.usedToday, 2);
  assert.equal(snap.dailyLimit, 500);
  assert.equal(snap.usedThisMinute, 2);
  assert.equal(snap.rpmLimit, 15);
  assert.equal(snap.available, true);
  assert.equal(snap.reason, "");
});

test("visionStatus 在额度用完后给出统一文案，并保留每个模型的明细", () => {
  for (const key of ["gemini-3.5-flash-lite", "gemini-3.6-flash", "glm-4.6v-flash", "gemma-4-31b"]) burnToday(key);
  const status = visionStatus();
  assert.equal(status.available, false);
  assert.equal(status.reason, QUOTA_EXHAUSTED_MESSAGE);
  assert.equal(status.models.length, 4);
  assert.ok(status.models.every((m) => !m.available));
});

test("visionStatus 的模型顺序跟调用链一致，当前优先报的是 Lite", () => {
  const status = visionStatus();
  assert.deepEqual(
    status.models.map((m) => m.key),
    ["gemini-3.5-flash-lite", "gemini-3.6-flash", "glm-4.6v-flash", "gemma-4-31b"],
  );
  assert.equal(status.model, "Gemini 3.5 Flash Lite");
});

test("上游挂死（超时）时几秒内就降级，并把挂死的模型冷却掉", async () => {
  // 把「试探超时」压到 80ms，否则这条用例要等 10 秒
  const prev = process.env.VISION_PROBE_TIMEOUT_MS;
  process.env.VISION_PROBE_TIMEOUT_MS = "80";
  try {
    // Lite 永远不回，只在被 abort 时抛 AbortError
    const hung = ((_input: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
      const model = String((JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "");
      if (model === "gemini-3.5-flash-lite") {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
      }
      return Promise.resolve(okBody("3.6 接住"));
    }) as unknown as typeof fetch;

    const started = Date.now();
    const first = await readImages([PNG], "读", { fetchImpl: hung });
    assert.equal(first.ok, true);
    assert.equal(first.ok && first.modelKey, "gemini-3.6-flash");
    assert.ok(Date.now() - started < 5_000, "不该等满默认的 90 秒");

    // 第二次：Lite 在冷却期，一次请求都不该发出去
    const calls: Seen[] = [];
    const second = await readImages([PNG], "读", { fetchImpl: fakeFetch(() => okBody("直接给 3.6"), calls) });
    assert.equal(second.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.model, "gemini-3.6-flash");
    assert.ok(
      visionStatus().models.find((m) => m.key === "gemini-3.5-flash-lite")?.reason.includes("超时"),
      "状态里要能看出它为什么被跳过",
    );
  } finally {
    if (prev === undefined) delete process.env.VISION_PROBE_TIMEOUT_MS;
    else process.env.VISION_PROBE_TIMEOUT_MS = prev;
  }
});

test("慢模型不吃通用的 10 秒预算，各自带 probeMs", () => {
  // 实测：GLM 一张表格图要 40 秒、Gemma 小图 28 秒/表格图 77 秒。
  // 拿 10 秒去试它们等于每次都判超时，白扣一次额度还什么都拿不到。
  assert.deepEqual(spec("glm-4.6v-flash").probeMs, { normal: 60_000, batch: 90_000 });
  assert.deepEqual(spec("gemma-4-31b").probeMs, { normal: 90_000, batch: 90_000 });
  assert.equal(spec("gemma-4-31b").stripsThought, true);
  assert.equal(spec("gemini-3.5-flash-lite").probeMs, undefined, "快模型继续吃全局默认值");
  assert.equal(spec("gemini-3.6-flash").probeMs, undefined);
});

test("Gemma 额度是 14400 次/天，和 3.6 的 20 次不在一个量级", () => {
  assert.equal(spec("gemma-4-31b").rpd, 14_400);
  assert.equal(spec("gemma-4-31b").rpm, 5);
  assert.equal(spec("gemini-3.6-flash").rpd, 20);
  assert.equal(spec("gemini-3.5-flash-lite").rpd, 500);
});

test("Gemma 把思考塞进正文时，<thought> 片段要被剥掉", async () => {
  // Gemma 是最后的兜底，得先把前三个都标成用完
  for (const key of ["gemini-3.5-flash-lite", "gemini-3.6-flash", "glm-4.6v-flash"]) burnToday(key);
  const raw = '<thought>* Input: An image containing text.\n* Line 1: "CERTIFICATE"</thought>CERTIFICATE\nISO 9001:2015';
  const out = await readImages([PNG], "读", { fetchImpl: fakeFetch(() => okBody(raw)) });
  assert.equal(out.ok, true);
  const text = out.ok ? out.text : "";
  assert.ok(!/<thought>/.test(text), "思考片段不能出现在识别结果里");
  assert.ok(!/Input: An image/.test(text), "推理内容不能漏给下游");
  assert.equal(text, "CERTIFICATE\nISO 9001:2015");
});

test("兜底模型输出被截断时如实报错，不硬交半截转录", async () => {
  for (const key of ["gemini-3.5-flash-lite", "gemini-3.6-flash", "glm-4.6v-flash"]) burnToday(key);
  const out = await readImages([PNG], "读", {
    fetchImpl: fakeFetch(() => truncatedBody("SP-1001\t2.35")),
  });
  assert.equal(out.ok, false);
  assert.match(out.ok === false ? out.message : "", /截断/);
});

test("超时那次算掉额度（Google 那边也算），连不上才算没发出去、要退", async () => {
  const prev = process.env.VISION_PROBE_TIMEOUT_MS;
  process.env.VISION_PROBE_TIMEOUT_MS = "60";
  try {
    const hung = ((_input: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
      const model = String((JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "");
      if (model === "gemini-3.5-flash-lite") {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("a"), { name: "AbortError" })));
        });
      }
      return Promise.resolve(okBody("3.6 接住"));
    }) as unknown as typeof fetch;

    const before = quotaSnapshot(spec("gemini-3.5-flash-lite")).usedToday;
    const out = await readImages([PNG], "读", { fetchImpl: hung });
    assert.equal(out.ok, true);
    // 实测对账：客户端超时的请求 Google 照样计入 RPD，所以这里不能退
    assert.equal(quotaSnapshot(spec("gemini-3.5-flash-lite")).usedToday, before + 1, "超时不该退额度");
  } finally {
    if (prev === undefined) delete process.env.VISION_PROBE_TIMEOUT_MS;
    else process.env.VISION_PROBE_TIMEOUT_MS = prev;
  }
});

test("连接就没建立的那种失败要退额度（否则没代理时会白白扣满额度）", async () => {
  const fake = (() => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  const before = quotaSnapshot(spec("gemini-3.5-flash-lite")).usedToday;
  await readImages([PNG], "读", { fetchImpl: fake });
  assert.equal(quotaSnapshot(spec("gemini-3.5-flash-lite")).usedToday, before, "请求没出去，不该扣额度");
});

test("连续失败时冷却时间递增并封顶 1 小时，成功一次就回到最短", () => {
  const lite = spec("gemini-3.5-flash-lite");
  const base = 240_000; // 4 分钟
  assert.equal(coolDownFor(lite, base), base);
  assert.equal(coolDownFor(lite, base), base * 2);
  assert.equal(coolDownFor(lite, base), base * 4);
  for (let i = 0; i < 10; i++) coolDownFor(lite, base);
  assert.equal(coolDownFor(lite, base), 60 * 60_000, "再差也不能超过一小时一次");

  noteSuccess(lite);
  assert.equal(coolDownFor(lite, base), base, "它好了就该马上恢复成首选");
});

/* ------------------------------ 并发 ------------------------------ */

test("GLM 并发只有 1，三个请求必须排队而不是同时打过去", async () => {
  const glm = spec("glm-4.6v-flash");
  assert.equal(glm.concurrency, 1);

  let inflight = 0;
  let peak = 0;
  const task = () =>
    withSlot(
      glm,
      async () => {
        inflight += 1;
        peak = Math.max(peak, inflight);
        await new Promise((r) => setTimeout(r, 30));
        inflight -= 1;
      },
      5_000,
    );

  await Promise.all([task(), task(), task()]);
  assert.equal(peak, 1, "并发位只有 1，峰值不该超过 1");
  assert.equal(inflight, 0, "结束后不应该占着并发位");
});

/* ------------------------------ 估算 ------------------------------ */

test("token 估算：图片按张数算，文本按长度算", () => {
  assert.equal(estimateTokens("", 0), 1);
  assert.equal(estimateTokens("abc", 0), 1);
  assert.equal(estimateTokens("", 1), 1200);
  assert.ok(estimateTokens("x".repeat(300), 2) > 2400);
});
