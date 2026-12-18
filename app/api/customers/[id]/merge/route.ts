import { z } from "zod";
import { authed } from "@/lib/tenancy";
import { mergeCustomers } from "@/lib/customers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({ sourceId: z.string().min(1) });

/**
 * 把 sourceId 合并进 {id}（主客户保留，副客户的数据并入后删除）。
 * 幂等：重复提交同一合并返回 { ok: true, already: true }。
 */
export const POST = authed<{ id: string }>(async ({ uid, req, params }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "缺少 sourceId" }, { status: 400 });
  const r = await mergeCustomers(uid, params.id, parsed.data.sourceId);
  return Response.json(r);
});
