import { authed, errorResponse, requireUser, tenant } from "@/lib/tenancy";
import { stat, unlink } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const store = () => process.env.FILES_DIR || join(process.cwd(), "data", "files");

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  let uid: string;
  try {
    uid = await requireUser(req);
  } catch {
    return new Response("未登录", { status: 401 });
  }
  try {
    const { id } = await ctx.params;
    const f = await tenant(uid).files.get(id);
    if (!f) return new Response("文件不存在", { status: 404 });

    const path = join(store(), f.storageKey);
    const info = await stat(path).catch(() => null);
    if (!info) return new Response("文件已丢失", { status: 410 });

    const base = {
      "Content-Type": f.mime || "application/octet-stream",
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=60",
      "Accept-Ranges": "bytes",
    };

    // 流式返回 + 单段 Range：1GB 的文件不能先 readFile 进内存，视频/音频还要能拖进度
    const range = req.headers.get("range");
    const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
    if (m && (m[1] || m[2])) {
      const start = m[1] ? Number(m[1]) : Math.max(0, info.size - Number(m[2]));
      const end = m[1] && m[2] ? Math.min(Number(m[2]), info.size - 1) : info.size - 1;
      if (start > end || start >= info.size) {
        return new Response("范围无效", { status: 416, headers: { "Content-Range": `bytes */${info.size}` } });
      }
      const part = Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream;
      return new Response(part, {
        status: 206,
        headers: { ...base, "Content-Range": `bytes ${start}-${end}/${info.size}`, "Content-Length": String(end - start + 1) },
      });
    }

    const body = Readable.toWeb(createReadStream(path)) as unknown as ReadableStream;
    return new Response(body, { headers: { ...base, "Content-Length": String(info.size) } });
  } catch (e) {
    return errorResponse(e);
  }
}

export const DELETE = authed<{ id: string }>(async ({ t, params }) => {
  const f = await t.files.get(params.id);
  if (!f) return Response.json({ error: "文件不存在" }, { status: 404 });

  await t.files.remove(f.id);
  await unlink(join(store(), f.storageKey)).catch(() => {});
  return Response.json({ ok: true });
});
