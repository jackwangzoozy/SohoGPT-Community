import { authed, schema } from "@/lib/tenancy";
import { and, asc, eq, gt } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 按 seq 补读历史。after=0 表示从头。 */
export const GET = authed<{ id: string }>(async ({ t, req, params }) => {
  const campaign = await t.campaigns.get(params.id);
  if (!campaign) return Response.json({ error: "任务不存在" }, { status: 404 });
  const after = Math.max(0, Number(new URL(req.url).searchParams.get("after") || 0));
  const events = (
    await t.campaignEvents.list({
      where: and(eq(schema.campaignEvents.campaignId, params.id), gt(schema.campaignEvents.seq, after)),
      orderBy: asc(schema.campaignEvents.seq),
      limit: 200,
    })
  ).map((e) => ({
    seq: e.seq,
    type: e.type,
    campaignId: e.campaignId,
    payload: JSON.parse(e.payload) as unknown,
    at: e.createdAt,
  }));
  return Response.json({ events, lastSeq: campaign.eventSeq });
});
