/** 引擎按邮箱做增量收信。没有 IMAP 授权码的账号直接跳过。 */
import { db, schema } from "@/lib/db";
import { log } from "@/lib/logger";
import { secretOf, syncInbox } from "@/lib/mail";

export const INBOX_SYNC_MS = 12 * 60_000;
/** Without a schema migration, failed attempts throttle this worker only, never the timestamp shown as synchronized. */
const attempts = new Map<string, Date>();
const inFlight = new Set<string>();

export function inboxSyncDue(last: Date | null | undefined, now: Date, intervalMs = INBOX_SYNC_MS) {
  if (!last) return true;
  return now.getTime() - last.getTime() >= intervalMs;
}

export async function syncDueInboxes(now = new Date()) {
  const boxes = await db.select().from(schema.imapAccounts);
  let tried = 0;
  for (const [id, attempted] of attempts) {
    if (inboxSyncDue(attempted, now)) attempts.delete(id);
  }
  for (const box of boxes) {
    if (!inboxSyncDue(box.lastSyncedAt, now) || attempts.has(box.id) || inFlight.has(box.id)) continue;
    if (!secretOf(box)) continue;
    tried++;
    attempts.set(box.id, now);
    inFlight.add(box.id);
    try {
      await syncInbox(box.userId, box.id);
    } catch (e) {
      log.error("inbox sync failed", {
        mailboxId: box.id, attemptedAt: now.toISOString(), lastSuccessfulSync: box.lastSyncedAt?.toISOString() ?? null, message: (e as Error).message,
      });
    } finally {
      inFlight.delete(box.id);
    }
  }
  return tried;
}
