import { authed, schema } from "@/lib/tenancy";
import { asc, desc, eq } from "drizzle-orm";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ t, req }) => {
  const id = new URL(req.url).searchParams.get("id");
  if (id) {
    const conv = await t.conversations.get(id);
    if (!conv) return Response.json({ error: "对话不存在" }, { status: 404 });
    const msgs = (
      await t.messages.list({
        where: eq(schema.messages.conversationId, id),
        orderBy: asc(schema.messages.createdAt),
      })
    ).map((m) => ({ ...m, meta: JSON.parse(m.meta) as unknown }));
    return Response.json({ conversation: conv, messages: msgs });
  }

  const rows = await t.conversations.list({ orderBy: desc(schema.conversations.createdAt) });
  return Response.json({ conversations: rows });
});

const Body = z.object({
  action: z.enum(["create", "rename", "delete"]).default("create"),
  id: z.string().optional(),
  title: z.string().trim().max(60).optional(),
  skill: z.string().optional(),
  companyId: z.string().optional(),
});

export const POST = authed(async ({ t, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });
  const b = parsed.data;

  if (b.action === "create") {
    if (b.companyId && !(await t.companies.get(b.companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });
    const id = crypto.randomUUID();
    await t.conversations.insert({
      id,
      companyId: b.companyId ?? "",
      skill: b.skill ?? "",
      title: b.title || "新对话",
      createdAt: new Date(),
    });
    return Response.json({ ok: true, id });
  }

  if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
  const convId = b.id;

  if (b.action === "rename") {
    if (!(await t.conversations.update(convId, { title: b.title || "新对话" }))) {
      return Response.json({ error: "对话不存在" }, { status: 404 });
    }
    return Response.json({ ok: true });
  }

  // 先确认归属再删消息。原实现先按 conversation_id 删 messages、不校验归属，可以删掉别人的聊天记录
  return t.atomic(async (s) => {
    if (!(await s.conversations.get(convId))) return Response.json({ error: "对话不存在" }, { status: 404 });
    await s.messages.removeWhere(eq(schema.messages.conversationId, convId));
    await s.conversations.remove(convId);
    return Response.json({ ok: true });
  });
});
