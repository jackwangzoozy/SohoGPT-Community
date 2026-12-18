import { authed } from "@/lib/tenancy";
import { runDetail } from "@/lib/actors/views";
import { refreshActorRun } from "@/lib/actors/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 一次采集运行的追溯信息：actor、参数、原始数据快照、产出的线索。别人的运行一律 404。 */
export const GET = authed<{ id: string }>(async ({ uid, params }) => {
  const d = await runDetail(uid, params.id);
  if (!d) return Response.json({ error: "运行记录不存在" }, { status: 404 });
  return Response.json(d);
});

/** 手动刷新状态；已结束未导入的会导入。不会启动新的付费运行（降级重试除外，且不超过原预算）。 */
export const POST = authed<{ id: string }>(async ({ uid, params }) => {
  const r = await refreshActorRun(uid, params.id);
  if (!r) return Response.json({ error: "运行记录不存在" }, { status: 404 });
  const d = await runDetail(uid, params.id);
  return Response.json({ ok: !r.error, error: r.error, ...d });
});
