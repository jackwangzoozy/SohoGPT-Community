/** 公告（任务 11）：在当前用户的租户事务里读取（announcements 只读、dismissals 走 RLS） */
import { and, desc, eq, notExists } from "drizzle-orm";
import { schema } from "@/lib/db";
import { inTenant } from "@/lib/tenancy";

export type AnnouncementView = { id: string; title: string; body: string; level: "info" | "warning" | "critical"; createdAt: string };

const LEVELS = new Set(["info", "warning", "critical"]);

/** 当前用户可见：active 且该用户没有关闭过；critical 优先，其余按时间倒序，最多 5 条 */
export async function visibleAnnouncements(userId: string): Promise<AnnouncementView[]> {
  const A = schema.announcements;
  const D = schema.announcementDismissals;
  const rows = await inTenant(userId, (tx) =>
    tx
      .select()
      .from(A)
      .where(
        and(
          eq(A.active, true),
          notExists(tx.select({ x: D.id }).from(D).where(and(eq(D.announcementId, A.id), eq(D.userId, userId)))),
        ),
      )
      .orderBy(desc(A.createdAt))
      .limit(20),
  );
  const rank = (l: string) => (l === "critical" ? 0 : l === "warning" ? 1 : 2);
  return rows
    .map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      level: (LEVELS.has(r.level) ? r.level : "info") as AnnouncementView["level"],
      createdAt: r.createdAt.toISOString(),
    }))
    .sort((a, b) => rank(a.level) - rank(b.level) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, 5);
}

/** 关闭公告；公告不存在或已下线返回 false。重复关闭幂等 */
export async function dismissAnnouncement(userId: string, announcementId: string): Promise<boolean> {
  return inTenant(userId, async (tx) => {
    const [a] = await tx
      .select({ id: schema.announcements.id })
      .from(schema.announcements)
      .where(and(eq(schema.announcements.id, announcementId), eq(schema.announcements.active, true)))
      .limit(1);
    if (!a) return false;
    await tx
      .insert(schema.announcementDismissals)
      .values({ id: crypto.randomUUID(), announcementId, userId, createdAt: new Date() })
      .onConflictDoNothing();
    return true;
  });
}
