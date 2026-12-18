/**
 * 全自动发信（L3）先要有信任：用户亲手确认过足够多封信，才允许 AI 不经确认直接发。
 * sohobot 也是“确认满 10 封后解锁”。AUTOSEND_MIN_CONFIRMED=0 可关掉这道门。
 */
import { and, inArray, ne } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";

export function autoSendMinConfirmed() {
  const n = Number(process.env.AUTOSEND_MIN_CONFIRMED ?? 10);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 10;
}

/** 用户确认过（已排队或已发出）的开发信数。定时任务自动排的信不算。 */
export async function confirmedLetters(t: TenantRepos) {
  return t.emails.count(
    and(inArray(schema.emails.status, ["queued", "sending", "sent", "unknown"]), ne(schema.emails.origin, "scheduled"))!,
  );
}

export async function autoSendGate(t: TenantRepos) {
  const need = autoSendMinConfirmed();
  const have = need ? await confirmedLetters(t) : 0;
  const unlocked = have >= need;
  return {
    need,
    have,
    unlocked,
    message: unlocked ? "" : `全自动发信要先确认满 ${need} 封开发信（你已确认 ${have} 封）。先用“写信待确认”跑一段，看过 AI 写的信再放手。`,
  };
}
