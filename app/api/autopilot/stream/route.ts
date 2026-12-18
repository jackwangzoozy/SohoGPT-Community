import { requireUser, schema, tenant } from "@/lib/tenancy";
import { and, asc, gt, inArray } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** SSE：先发 ready.lastSeq，再按 seq 推送 after 之后的事件。 */
export async function GET(req: Request) {
  const uid = await requireUser(req).catch(() => null);
  if (!uid) return new Response("未登录", { status: 401 });
  const t = tenant(uid);

  const url = new URL(req.url);
  const campaignIds = (url.searchParams.get("campaigns") || "").split(",").filter(Boolean);
  const owned = await t.campaigns.list();
  const ownedIds = new Set(owned.map((c) => c.id));
  const watch = campaignIds.length ? campaignIds.filter((id) => ownedIds.has(id)) : [...ownedIds];
  let cursor = Math.max(0, Number(url.searchParams.get("after") || 0));
  const lastSeq = watch.length ? Math.max(...watch.map((id) => owned.find((c) => c.id === id)?.eventSeq ?? 0), 0) : 0;

  const encoder = new TextEncoder();
  let polling = false;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (p: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(p)}\n\n`));
        } catch {
          closed = true;
        }
      };
      send({ type: "ready", lastSeq });

      const timer = setInterval(() => {
        if (closed || polling) return;
        polling = true;
        void (async () => {
          try {
            const rows = watch.length
              ? await t.campaignEvents.list({
                  where: and(inArray(schema.campaignEvents.campaignId, watch), gt(schema.campaignEvents.seq, cursor)),
                  orderBy: asc(schema.campaignEvents.seq),
                  limit: 200,
                })
              : [];
            for (const e of rows) {
              send({
                type: e.type,
                seq: e.seq,
                campaignId: e.campaignId,
                payload: JSON.parse(e.payload) as unknown,
                at: e.createdAt,
              });
              cursor = Math.max(cursor, e.seq);
            }
            send({ type: "ping", at: new Date().toISOString() });
          } catch (err) {
            send({ type: "error", message: (err as Error).message });
          } finally {
            polling = false;
          }
        })();
      }, 2000);

      const stop = () => {
        closed = true;
        clearInterval(timer);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      req.signal.addEventListener("abort", stop);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
