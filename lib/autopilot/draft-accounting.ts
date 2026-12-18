import { and, eq, gte } from "drizzle-orm";
import { schema, type TenantRepos } from "@/lib/tenancy";
import { creditsForDrafts } from "./budget";
import { resolveUserTimezone, startOfZonedDay } from "./send-time";

/** 成功草稿首次计费事件是唯一口径；重写已付费信不再新增该事件。 */
export async function campaignCreditsToday(t: TenantRepos, campaignId: string, now = new Date(), timeZone?: string | null) {
  const drafts = await t.campaignEvents.count(and(eq(schema.campaignEvents.campaignId, campaignId),
    eq(schema.campaignEvents.type, "lead_drafted"), gte(schema.campaignEvents.createdAt, startOfZonedDay(now, resolveUserTimezone(timeZone)))));
  return creditsForDrafts(drafts);
}
