/**
 * 生图（Cloudflare Workers AI）：比例换算、选模型、请求体、错误翻译、落库与两道配额闸门。
 *
 * 不真调模型——注入 fetch 造假响应，结构照实测来（flux/lucid 返回 base64 JSON，实测是 JPEG；
 * sdxl-lightning 直接返回 PNG 二进制）。这样测试跑得快、也不会烧额度。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUser, setupDb, teardownDb } from "./helpers";
import {
  generateImage,
  ImageGenError,
  imageSize,
  normalizeAspect,
  pickImageModel,
} from "../lib/image-gen";
import { IMAGE_MAX_PER_CALL, IMAGE_MAX_PER_DAY, runTool } from "../lib/tools";
import { tenant } from "../lib/tenancy";

// 生图配置：key 只是让 imageGenConfig().ready 成立，请求全被注入的 fetch 拦下
process.env.CLOUDFLARE_ACCOUNT_ID = "acc-test";
process.env.CLOUDFLARE_AI_TOKEN = "tok-test";
// 测试写盘不落到项目 data/files 里
const TMP_FILES = join(tmpdir(), `soho-img-${crypto.randomUUID()}`);
process.env.FILES_DIR = TMP_FILES;

/* ---------------- 造假图片字节 ---------------- */

/** 只有文件头和 SOF0 段，够 imageSize 读出宽高 */
function fakeJpeg(width: number, height: number): Buffer {
  const b = Buffer.alloc(32);
  b[0] = 0xff;
  b[1] = 0xd8; // SOI
  b[2] = 0xff;
  b[3] = 0xc0; // SOF0
  b[4] = 0x00;
  b[5] = 0x11; // 段长
  b[6] = 0x08; // 精度
  b.writeUInt16BE(height, 7);
  b.writeUInt16BE(width, 9);
  b[30] = 0xff;
  b[31] = 0xd9; // EOI
  return b;
}

function fakePng(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

type Call = { url: string; body: Record<string, unknown> };

/** 假 fetch：按 base64 JSON 返回一张 JPEG */
function jsonFetch(sizes: number[][], calls: Call[] = []) {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const [w, h] = sizes[Math.min(calls.length - 1, sizes.length - 1)]!;
    return new Response(JSON.stringify({ result: { image: fakeJpeg(w!, h!).toString("base64") }, success: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

function failFetch(status: number, body = "") {
  return (async () => new Response(body, { status })) as unknown as typeof fetch;
}

/* ---------------- 纯函数 ---------------- */

test("比例归一：认得出的按比例，认不出的回 1:1，不把脏值传给模型", () => {
  assert.equal(normalizeAspect(), "1:1");
  assert.equal(normalizeAspect(null), "1:1");
  assert.equal(normalizeAspect("16:9"), "16:9");
  assert.equal(normalizeAspect("16：9"), "16:9", "全角冒号要认");
  assert.equal(normalizeAspect(" 4 / 3 "), "4:3", "斜杠和空格要认");
  assert.equal(normalizeAspect("1024x768"), "4:3", "像素写法按比例反查");
  assert.equal(normalizeAspect("768x1344"), "9:16");
  assert.equal(normalizeAspect("横的"), "1:1");
});

test("选模型：方图走 flux（快且便宜），要比例才换 lucid；显式指定优先", () => {
  assert.equal(pickImageModel({}), "flux-1-schnell");
  assert.equal(pickImageModel({ aspect: "1:1" }), "flux-1-schnell");
  assert.equal(pickImageModel({ aspect: "16:9" }), "lucid-origin");
  assert.equal(pickImageModel({ aspect: "9:16" }), "lucid-origin");
  // 用户/模型明确要 flux 就尊重，哪怕出不了比例
  assert.equal(pickImageModel({ aspect: "16:9", model: "flux-1-schnell" }), "flux-1-schnell");
  // 认不出的模型名不能一路透传到 URL 里
  assert.equal(pickImageModel({ model: "dall-e-9" }), "flux-1-schnell");
});

test("从字节读真实尺寸：PNG 头和 JPEG SOF0 都认，读不出就给 0", () => {
  assert.deepEqual(imageSize(fakePng(1344, 768)), { width: 1344, height: 768 });
  assert.deepEqual(imageSize(fakeJpeg(768, 1024)), { width: 768, height: 1024 });
  assert.deepEqual(imageSize(Buffer.from("not an image")), { width: 0, height: 0 });
});

/* ---------------- 请求体 ---------------- */

test("flux 不接受宽高：请求体里只放 prompt/steps，别把 width 塞进去", async () => {
  const calls: Call[] = [];
  const img = await generateImage({ prompt: "hotel bedding on a made bed" }, { fetchImpl: jsonFetch([[1024, 1024]], calls) });

  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /accounts\/acc-test\/ai\/run\/@cf\/black-forest-labs\/flux-1-schnell/);
  assert.equal(calls[0]!.body.prompt, "hotel bedding on a made bed");
  assert.equal(calls[0]!.body.width, undefined, "flux 传 width 会被 Cloudflare 判成 Additional properties");
  assert.equal(calls[0]!.body.height, undefined);
  assert.equal(calls[0]!.body.negative_prompt, undefined, "flux 不支持负面提示词，别传");
  // 实测 flux 返回 base64，但内容是 JPEG——不能按文档写死 png
  assert.equal(img.mime, "image/jpeg");
  assert.deepEqual({ w: img.width, h: img.height }, { w: 1024, h: 1024 });
  assert.equal(img.model, "flux-1-schnell");
});

test("lucid 出比例：宽高落进请求体，负面提示词保留，steps 夹到模型上限", async () => {
  const calls: Call[] = [];
  await generateImage(
    { prompt: "bedding close-up", aspect: "16:9", negative: "text, watermark", steps: 99 },
    { fetchImpl: jsonFetch([[1344, 768]], calls) },
  );
  assert.match(calls[0]!.url, /@cf\/leonardo\/lucid-origin/);
  assert.equal(calls[0]!.body.width, 1344);
  assert.equal(calls[0]!.body.height, 768);
  assert.equal(calls[0]!.body.negative_prompt, "text, watermark");
  assert.equal(calls[0]!.body.steps, 40, "lucid maxSteps=40，99 要被夹回来而不是报错");
});

test("二进制模型：直接返回 PNG，mime 与尺寸都按真实字节算", async () => {
  const png = fakePng(768, 1344);
  const fake = (async () => new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
  const img = await generateImage({ prompt: "tall banner", aspect: "9:16", model: "sdxl-lightning" }, { fetchImpl: fake });
  assert.equal(img.mime, "image/png");
  assert.deepEqual({ w: img.width, h: img.height }, { w: 768, h: 1344 });
  assert.equal(img.bytes.length, png.length);
});

test("返回体是 base64 但字节是 PNG 时，按 magic 判 mime 而不是一律 jpeg", async () => {
  const b64 = fakePng(512, 512).toString("base64");
  const fake = (async () =>
    new Response(JSON.stringify({ result: { image: b64 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  const img = await generateImage({ prompt: "swatch" }, { fetchImpl: fake });
  assert.equal(img.mime, "image/png");
});

/* ---------------- 错误翻译 ---------------- */

test("错误翻成人话：令牌无效 / 额度用完 / 参数不支持都别把英文原文丢给用户", async () => {
  await assert.rejects(
    () => generateImage({ prompt: "p" }, { fetchImpl: failFetch(401, '{"errors":[{"code":10000}]}') }),
    (e: Error) => {
      assert.ok(e instanceof ImageGenError);
      assert.match(e.message, /令牌无效|没有 Workers AI 权限/);
      return true;
    },
  );

  await assert.rejects(
    () => generateImage({ prompt: "p" }, { fetchImpl: failFetch(429, "rate limited") }),
    (e: Error) => {
      assert.match(e.message, /限流|等几十秒/);
      return true;
    },
  );

  // 免费 neurons 用完是 429 的另一种：说成「等一会儿再试」会让人一直重试
  await assert.rejects(
    () =>
      generateImage(
        { prompt: "p" },
        {
          fetchImpl: failFetch(
            429,
            '{"errors":[{"message":"AiError: you have used up your daily free allocation of 10,000 neurons, please upgrade"}]}',
          ),
        },
      ),
    (e: Error) => {
      assert.match(e.message, /免费额度（10,000 neurons）已经用完/);
      assert.match(e.message, /升级 Workers 付费计划/);
      return true;
    },
  );

  await assert.rejects(
    () =>
      generateImage(
        { prompt: "p" },
        { fetchImpl: failFetch(400, '{"errors":[{"message":"Additional or unevaluated properties"}]}') },
      ),
    (e: Error) => {
      assert.match(e.message, /不接受这些参数/);
      return true;
    },
  );

  await assert.rejects(
    () => generateImage({ prompt: "p" }, { fetchImpl: failFetch(400, "NSFW content detected") }),
    (e: Error) => {
      assert.match(e.message, /安全策略/);
      return true;
    },
  );
});

test("5xx 重试一次再报错：一次 500 不该让用户重发", async () => {
  let n = 0;
  const flaky = (async () => {
    n += 1;
    if (n === 1) return new Response("boom", { status: 500 });
    return new Response(JSON.stringify({ result: { image: fakeJpeg(1024, 1024).toString("base64") } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const img = await generateImage({ prompt: "p" }, { fetchImpl: flaky });
  assert.equal(n, 2);
  assert.equal(img.width, 1024);

  let m = 0;
  const always500 = (async () => {
    m += 1;
    return new Response("boom", { status: 500 });
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => generateImage({ prompt: "p" }, { fetchImpl: always500 }),
    (e: Error) => {
      assert.match(e.message, /Cloudflare 侧出错/);
      return true;
    },
  );
  assert.equal(m, 2, "重试一次就停，别无限重试");
});

test("没配密钥时不发请求，直接说清楚缺什么", async () => {
  const acc = process.env.CLOUDFLARE_ACCOUNT_ID;
  const cf = process.env.CF_ACCOUNT_ID;
  const tok = process.env.CLOUDFLARE_AI_TOKEN;
  const cfTok = process.env.CF_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CF_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_AI_TOKEN;
  delete process.env.CF_API_TOKEN;
  let called = 0;
  try {
    await assert.rejects(
      () =>
        generateImage(
          { prompt: "p" },
          { fetchImpl: (async () => { called += 1; return new Response(""); }) as unknown as typeof fetch },
        ),
      (e: Error) => {
        assert.match(e.message, /CLOUDFLARE_ACCOUNT_ID/);
        assert.match(e.message, /CLOUDFLARE_AI_TOKEN/);
        return true;
      },
    );
    assert.equal(called, 0);
    // 空提示词也要在发请求前拦下
    assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID, undefined);
  } finally {
    if (acc) process.env.CLOUDFLARE_ACCOUNT_ID = acc;
    if (cf) process.env.CF_ACCOUNT_ID = cf;
    if (tok) process.env.CLOUDFLARE_AI_TOKEN = tok;
    if (cfTok) process.env.CF_API_TOKEN = cfTok;
  }
});

test("空提示词直接报错，不浪费一次调用", async () => {
  await assert.rejects(
    () => generateImage({ prompt: "   " }, { fetchImpl: jsonFetch([[1024, 1024]]) }),
    (e: Error) => {
      assert.match(e.message, /提示词是空的/);
      return true;
    },
  );
});

/* ---------------- 工具层：落库 + 配额 ---------------- */

before(async () => {
  await setupDb();
});

after(async () => {
  await teardownDb();
  await rm(TMP_FILES, { recursive: true, force: true });
});

test("生图落到资源库，返回可直接贴的 markdown（模型不用自己拼链接）", async () => {
  const u = await createUser();
  const res = await runTool(
    "generate_image",
    JSON.stringify({ prompt: "minimalist hotel bedding, soft morning light", aspect: "16:9" }),
    { userId: u.id, conversationId: "c1", imageFetch: jsonFetch([[1344, 768]]) },
  );

  assert.equal(res.ok, true, res.error);
  const data = res.data as {
    images: { fileId: string; url: string; width: number; height: number }[];
    markdown: string;
    note: string;
    aspect: string;
  };
  assert.equal(data.images.length, 1);
  assert.equal(data.aspect, "16:9");
  assert.match(data.markdown, /^!\[AI 效果图 1（1344×768）\]\(\/api\/files\/[0-9a-f-]{36}\)$/);
  assert.match(data.note, /效果图/);

  const t = tenant(u.id);
  const rows = await t.files.list();
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.name, /^ai-\d{12}-1\.jpg$/, "文件名要带 ai- 前缀，配额统计靠它");
  assert.equal(rows[0]!.mime, "image/jpeg");
  assert.match(rows[0]!.textExcerpt, /AI 效果图/);
  assert.equal(rows[0]!.id, data.images[0]!.fileId);
});

test("单次最多 2 张：模型传 count=5 也只出 2 张", async () => {
  const u = await createUser();
  const res = await runTool("generate_image", JSON.stringify({ prompt: "p", count: 5 }), {
    userId: u.id,
    conversationId: "c2",
    imageFetch: jsonFetch([[1024, 1024]]),
  });
  assert.equal(res.ok, true, res.error);
  const data = res.data as { images: unknown[]; markdown: string };
  assert.equal(IMAGE_MAX_PER_CALL, 2);
  assert.equal(data.images.length, 2);
  assert.equal(data.markdown.split("\n\n").length, 2);
  assert.equal((await tenant(u.id).files.list()).length, 2);
});

test("当天配额用完就停下，不再调模型", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  await t.files.insert(
    Array.from({ length: IMAGE_MAX_PER_DAY }, (_, i) => ({
      id: crypto.randomUUID(),
      name: `ai-${i}.jpg`,
      size: 10,
      mime: "image/jpeg",
      storageKey: `k${i}`,
      textExcerpt: "",
      createdAt: dayStart,
    })),
  );

  let called = 0;
  const res = await runTool("generate_image", JSON.stringify({ prompt: "p" }), {
    userId: u.id,
    conversationId: "c3",
    imageFetch: (async () => {
      called += 1;
      return new Response("");
    }) as unknown as typeof fetch,
  });

  assert.equal(res.ok, false);
  assert.match(res.error || "", new RegExp(`每天上限 ${IMAGE_MAX_PER_DAY} 张`));
  assert.equal(called, 0, "配额用完连请求都不该发");
});

test("配额用完的错误只报一次，不把第二张也白跑一遍", async () => {
  const u = await createUser();
  let called = 0;
  const exhausted = (async () => {
    called += 1;
    return new Response(
      '{"errors":[{"message":"AiError: you have used up your daily free allocation of 10,000 neurons"}]}',
      { status: 429 },
    );
  }) as unknown as typeof fetch;

  const res = await runTool("generate_image", JSON.stringify({ prompt: "p", count: 2 }), {
    userId: u.id,
    conversationId: "c5",
    imageFetch: exhausted,
  });
  assert.equal(res.ok, false);
  assert.match(res.error || "", /免费额度/);
  assert.equal(called, 1, "额度用完还去试第二张纯属白等");
});

test("第一张连重试都失败、第二张成功时，别把已出的图一起丢掉", async () => {
  const u = await createUser();
  let n = 0;
  const flaky = (async () => {
    n += 1;
    if (n <= 2) return new Response("boom", { status: 500 }); // 第一张：初次 + 重试都 500
    return new Response(JSON.stringify({ result: { image: fakeJpeg(1024, 1024).toString("base64") } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const res = await runTool("generate_image", JSON.stringify({ prompt: "p", count: 2 }), {
    userId: u.id,
    conversationId: "c4",
    imageFetch: flaky,
  });

  assert.equal(res.ok, true, res.error);
  const data = res.data as { images: unknown[]; markdown: string; partialErrors?: string[] };
  assert.equal(data.images.length, 1, "成功的那张要留下");
  assert.equal(data.partialErrors?.length, 1, "失败原因要一起带回去，让用户知道少了一张");
  assert.match(data.partialErrors![0]!, /Cloudflare 侧出错/);
  assert.equal((await tenant(u.id).files.list()).length, 1);
});
