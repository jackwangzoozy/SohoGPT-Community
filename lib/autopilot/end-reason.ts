/** 读取任务的结束事件（completed / stopped），给 0034 之前结束、没记 pause_reason 的任务推断结束原因。 */
import { and, desc, inArray } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";

export async function endEvents(t: TenantRepos, campaignIds: string[]) {
  const out = new Map<string, { type: string; payload: string }[]>();
  if (!campaignIds.length) return out;
  const rows = await t.campaignEvents.list({
    where: and(inArray(schema.campaignEvents.campaignId, campaignIds), inArray(schema.campaignEvents.type, ["completed", "stopped"]))!,
    orderBy: desc(schema.campaignEvents.seq),
  });
  for (const r of rows) {
    const list = out.get(r.campaignId) ?? [];
    list.push({ type: r.type, payload: r.payload });
    out.set(r.campaignId, list);
  }
  return out;
}
