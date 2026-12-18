import { authed, schema } from "@/lib/tenancy";
import { asc, eq } from "drizzle-orm";
import { campaignActionInput as Body } from "@/lib/autopilot/action-input";
import { applyCampaignAction, type CampaignAction } from "@/lib/autopilot/actions";
import { buildCampaignDetail } from "@/lib/autopilot/dashboard";
import { parseCityPlan } from "@/lib/autopilot/city-plan";
import { parseChannelMix } from "@/lib/markets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed<{ id: string }>(async ({ t, params }) => {
  const { id } = params;
  const c = await t.campaigns.get(id);
  if (!c) return Response.json({ error: "任务不存在" }, { status: 404 });

  const events = (
    await t.campaignEvents.list({
      where: eq(schema.campaignEvents.campaignId, id),
      orderBy: asc(schema.campaignEvents.createdAt),
    })
  ).map((e) => ({ ...e, payload: JSON.parse(e.payload) as unknown }));

  const units = await t.campaignUnits.list({ where: eq(schema.campaignUnits.campaignId, id) });
  const stats = {
    drafted: events.filter((e) => e.type === "lead_drafted").length,
    queued: events.filter((e) => e.type === "email_queued").length,
  };
  const detail = await buildCampaignDetail(t, id);

  return Response.json({
    campaign: {
      ...c,
      countries: JSON.parse(c.countries) as unknown,
      buyerTypes: JSON.parse(c.buyerTypes) as unknown,
      channels: parseChannelMix(c.channels),
      // 每个国家按哪份城市表在翻、还能翻几轮，看 detail.cities（同一份数据，那边带上轮次和来源）
      cityPlan: parseCityPlan(c.cityPlan),
    },
    events,
    units,
    stats,
    detail,
  });
});

export const POST = authed<{ id: string }>(async ({ t, uid, req, params }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });
  const result = await applyCampaignAction(t, uid, params.id, parsed.data.action as CampaignAction, parsed.data, parsed.data);
  return Response.json(result.body, { status: result.status });
});
