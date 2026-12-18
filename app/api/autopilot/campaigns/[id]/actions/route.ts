import { authed } from "@/lib/tenancy";
import { campaignActionInput as Body } from "@/lib/autopilot/action-input";
import { applyCampaignAction, type CampaignAction } from "@/lib/autopilot/actions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = authed<{ id: string }>(async ({ t, uid, req, params }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });
  const result = await applyCampaignAction(t, uid, params.id, parsed.data.action as CampaignAction, parsed.data, parsed.data);
  return Response.json(result.body, { status: result.status });
});
