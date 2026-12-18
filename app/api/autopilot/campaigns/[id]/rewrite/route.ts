import { z } from "zod";
import { authed } from "@/lib/tenancy";
import { rewriteFailedDraft } from "@/lib/autopilot/rewrite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const Body = z.object({ customerId: z.string().min(1), emailId: z.string().min(1), revision: z.number().int().min(0) });

export const POST = authed<{ id: string }>(async ({ uid, req, params }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });
  const result = await rewriteFailedDraft(uid, params.id, parsed.data.customerId, parsed.data.emailId, parsed.data.revision);
  return Response.json({ ok: !result.degraded, ...result,
    message: result.degraded ? `生成失败：${result.reason}。未扣写信积分，可以再试。` : "已重写，留在待确认；这家客户不会重复收取写信积分。" });
});
