import { and, desc, eq } from "drizzle-orm";
import { inTenant } from "./tenancy";
import { chatRuns, chatCallProgress } from "./db/schema";

export type Progress = { stage: string; companies: { name: string; website: string }[]; verified: number };
export type Card = Progress & { callId: string; startedAt: number; elapsed: number };
export const emptyProgress = (stage: string): Progress => ({ stage, companies: [], verified: 0 });
export const card = (callId: string, start: number, p: Progress): Card => ({
  ...p,
  callId,
  startedAt: start,
  elapsed: Math.floor((Date.now() - start) / 1000),
});

// Next bundles routes separately. Share immediate stop within one process; the DB flag covers other instances.
const glob = globalThis as typeof globalThis & { chatControllers?: Map<string, AbortController> };
export const controllers = (glob.chatControllers ??= new Map<string, AbortController>());

export const claimCall = (uid: string, runId: string, id: string, snapshot: Card) =>
  inTenant(
    uid,
    async (tx) =>
      (
        await tx
          .insert(chatCallProgress)
          .values({ id, userId: uid, runId, snapshot, startedAt: new Date(snapshot.startedAt) })
          .onConflictDoNothing()
          .returning()
      ).length === 1,
  );
export const saveCard = (uid: string, snapshot: Card) =>
  inTenant(uid, (tx) => tx.update(chatCallProgress).set({ snapshot }).where(eq(chatCallProgress.id, snapshot.callId)));
export const touch = (uid: string, id: string) =>
  inTenant(
    uid,
    async (tx) =>
      (
        await tx
          .update(chatRuns)
          .set({ updatedAt: new Date() })
          .where(eq(chatRuns.id, id))
          .returning({ stop: chatRuns.stopRequested })
      )[0]?.stop ?? true,
  );
export const finish = (uid: string, id: string, status: "failed" | "stopped" | "done", detail: string) =>
  inTenant(uid, (tx) => tx.update(chatRuns).set({ status, detail, updatedAt: new Date() }).where(eq(chatRuns.id, id)));
export const stopRun = (uid: string, id: string) =>
  inTenant(uid, async (tx) => {
    const rows = await tx
      .update(chatRuns)
      .set({ stopRequested: true })
      .where(and(eq(chatRuns.id, id), eq(chatRuns.status, "running")))
      .returning();
    if (rows.length) controllers.get(id)?.abort();
    return !!rows.length;
  });
export const readRun = (uid: string, id: string | null, conv: string | null) =>
  inTenant(uid, async (tx) => {
    const [r] = await tx
      .select()
      .from(chatRuns)
      .where(id ? eq(chatRuns.id, id) : eq(chatRuns.conversationId, conv!))
      .orderBy(desc(chatRuns.startedAt))
      .limit(1);
    if (!r) return null;
    const [c] = await tx
      .select()
      .from(chatCallProgress)
      .where(eq(chatCallProgress.runId, r.id))
      .orderBy(desc(chatCallProgress.startedAt))
      .limit(1);
    const stale = r.status === "running" && Date.now() - r.updatedAt.getTime() > 90_000;
    return {
      runId: r.id,
      conversationId: r.conversationId,
      status: stale ? "failed" : r.status,
      completed: stale || r.status !== "running",
      detail: stale ? "任务心跳已停止，请检查已保存的结果。" : r.detail,
      progress: c ? card(c.id, c.startedAt.getTime(), c.snapshot) : null,
    };
  });
