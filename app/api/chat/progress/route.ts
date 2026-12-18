import { authed } from "@/lib/tenancy";
import { readRun, stopRun } from "@/lib/chat-progress";
export const dynamic = "force-dynamic";
export const GET = authed(async ({ uid, req }) => {
  const q = new URL(req.url).searchParams;
  if (!q.get("runId") && !q.get("conversationId")) return Response.json({ error: "缺少对话" }, { status: 400 });
  return Response.json(
    { run: await readRun(uid, q.get("runId"), q.get("conversationId")) },
    { headers: { "Cache-Control": "no-store" } },
  );
});
export const POST = authed(async ({ uid, req }) => {
  const b = await req.json().catch(() => null);
  if (typeof b?.runId !== "string") return Response.json({ error: "缺少任务" }, { status: 400 });
  return Response.json({ ok: await stopRun(uid, b.runId) });
});
