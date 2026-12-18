import { authed, schema } from "@/lib/tenancy";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { dashboard } from "@/lib/actors/views";
import { channelById } from "@/lib/actors/catalog";
import { displayActorId, getActorDetail, normalizeActorId, providerConfigured, ProviderError } from "@/lib/actors/provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 采集渠道目录 + 我的 actor + 成本看板 + 最近运行 */
export const GET = authed(async ({ uid }) => Response.json(await dashboard(uid)));

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add_actor"),
    actorId: z.string().min(3).max(120),
    channel: z.string().max(20).optional(),
    label: z.string().max(80).optional(),
    note: z.string().max(500).optional(),
    inputTemplate: z.record(z.string(), z.unknown()).optional(),
    unitUsd: z.number().min(0).max(10).optional(),
  }),
  z.object({ action: z.literal("remove_actor"), id: z.string().min(1) }),
]);

export const POST = authed(async ({ t, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const b = parsed.data;

  if (b.action === "remove_actor") {
    if (!(await t.userActors.remove(b.id))) return Response.json({ error: "不存在" }, { status: 404 });
    return Response.json({ ok: true });
  }

  const norm = normalizeActorId(b.actorId);
  if (!norm) return Response.json({ error: "actor id 格式应为 作者/名称" }, { status: 400 });
  const actorId = displayActorId(norm);
  const channel = b.channel && channelById(b.channel) ? b.channel : "custom";
  if (await t.userActors.find(eq(schema.userActors.actorId, actorId))) {
    return Response.json({ error: "这个 actor 已在你的目录里" }, { status: 409 });
  }
  let label = b.label?.trim() ?? "";
  // 配置了平台密钥时先确认 actor 真实存在，避免把拼错的 id 加进目录
  if (providerConfigured()) {
    try {
      const d = await getActorDetail(actorId);
      label ||= d.title;
    } catch (e) {
      const msg = e instanceof ProviderError ? e.message : "无法校验该 actor";
      return Response.json({ error: msg }, { status: e instanceof ProviderError && e.code === "not_found" ? 404 : 502 });
    }
  }
  const row = {
    id: crypto.randomUUID(),
    actorId,
    channel,
    label: label || actorId,
    note: b.note?.trim() ?? "",
    inputTemplate: JSON.stringify(b.inputTemplate ?? {}),
    unitUsd: b.unitUsd ?? 0,
    createdAt: new Date(),
  };
  await t.userActors.insert(row);
  return Response.json({ ok: true, actor: { ...row, createdAt: row.createdAt.toISOString() } });
});
