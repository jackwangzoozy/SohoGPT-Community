import { and, eq, sql } from "drizzle-orm";
import { schema, type Tx } from "@/lib/db";
import { tenant, type TenantRepos } from "@/lib/tenancy";

/** 写入一条带序号的托管事件。序号在 campaign 内递增，给 SSE 和 after= 补读用。 */
export async function addEvent(userId: string, campaignId: string, type: string, payload: Record<string, unknown> = {}) {
  if (!campaignId) return 0;
  return tenant(userId).atomic((s, tx) => appendEvent(s, tx, campaignId, type, payload));
}

export async function appendEvent(s: TenantRepos, tx: Tx, campaignId: string, type: string, payload: Record<string, unknown>) {
  const [row] = await tx
    .update(schema.campaigns)
    .set({ eventSeq: sql`${schema.campaigns.eventSeq} + 1` })
    .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.userId, s.userId)))
    .returning({ eventSeq: schema.campaigns.eventSeq });
  const seq = row?.eventSeq ?? 0;
  if (!seq) return 0;
  await s.campaignEvents.insert({
    id: crypto.randomUUID(),
    campaignId,
    type,
    payload: JSON.stringify(payload),
    seq,
    createdAt: new Date(),
  });
  return seq;
}
