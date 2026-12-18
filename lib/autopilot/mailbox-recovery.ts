/**
 * 自动恢复被健康线停用的发件邮箱。
 *
 * 背景：`checkMailboxHealth` 在退信超标时把邮箱 `paused = true`，然后**没有任何东西会把它打开** ——
 * 只能人工去设置页点恢复。结果是：一封硬退（或者预热期 20 封里退 1 封）就能让整个发件队列停一整天，
 * 托管任务跟着一起停。2026-11-24 上线后连着停了几次，每次都要人守着点。
 *
 * 这里补上「自动恢复」，但**不是无条件复活**，判据全部来自真实数据：
 *
 *  1. 只碰 `pauseReason` 以「自动停用」开头的；「手动停用」和其它原因一律不碰（用户按停就是按停）。
 *  2. 24 小时内的退信数必须已经低于阈值 —— 还在连续退信就不该恢复，那说明名单还在出问题。
 *  3. 冷却期从**最后一次退信**算起，不是从「现在」算起，并按 24 小时内的退信数翻倍：
 *     1 封 6h、2 封 12h、3 封以上 24h。刻意不看 7 天退信数 —— 7 天的量只能说明「历史上名单差」，
 *     挡不挡该不该现在恢复要看最近一天有没有还在退信；拿 7 天的量当冷却期会把邮箱一停一整天，
 *     队列里的信跟着全停，跟「自动恢复、把队列跑完」的目的正好相反。
 *  4. 7 天退信达到硬上限（默认 6 封）就**不再自动恢复**，只留一条 warn：这种情况该换名单或换邮箱，
 *     反复自动复活只会把域名信誉拖垮。
 *
 * 为什么「冷却期 + 24 小时无新退信」就够安全：退信率是滚动的 7 天窗口，坏地址已经被标成
 * `delivery_issue` 不再重发，所以旧退信会随窗口滚出（分母变大 / 分子掉出），健康线自然恢复。
 * 不需要为了等一个虚高的比率而停满 7 天。
 */
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { log } from "@/lib/logger";
import { tenant } from "@/lib/tenancy";
import { mailSafetyConfig } from "@/lib/mail-safety";
import { mailboxStats } from "./mailbox-pool";

/** 自动停用的原因前缀。人工停用写的是「手动停用」，两者必须区分开。 */
export const AUTO_PAUSE_PREFIX = "自动停用";

/** 冷却期（小时）。可用 `MAIL_AUTO_RESUME_COOLDOWN_H` 调。 */
const BASE_COOLDOWN_H = (() => {
  const n = Number(process.env.MAIL_AUTO_RESUME_COOLDOWN_H);
  return Number.isFinite(n) && n > 0 && n <= 168 ? n : 2;
})();

/** 7 天内退到这个数就不再自动恢复（交给人工）。可用 `MAIL_AUTO_RESUME_MAX_BOUNCES_7D` 调。 */
const HARD_LIMIT = (() => {
  const n = Number(process.env.MAIL_AUTO_RESUME_MAX_BOUNCES_7D);
  return Number.isFinite(n) && n >= 3 && n <= 100 ? Math.floor(n) : 6;
})();

/**
 * 冷却期：从最后一次退信起等这么久，**固定时长，不按退信数放大**。
 *
 * 曾经按「24 小时退信数」翻倍（2 封 12h、3 封 24h），2026-11-25 早上被真实数据打脸：
 * 15:06 退一封 → 停用，20:12 又来一封 → 冷却期从 20:12 重新算 12 小时，
 * 于是 20:12 到次日 08:12 一封都发不出去，队列干等 —— 越退越停、越停越久，
 * 与「自动恢复、把队列跑完」正好相反。
 *
 * 退信多本身就由上面两条判据管：24 小时内到 3 封直接不恢复，7 天到 6 封交人工。
 * 冷却期只负责「别在退信爆发的那一阵继续硬发」，两小时足够，不该承担限流职责。
 */
export function cooldownMs(_bouncedDay?: number) {
  return BASE_COOLDOWN_H * 3_600_000;
}

export type RecoveryVerdict =
  | { resume: true; reason: string }
  | { resume: false; wait?: string; hold?: string };

/**
 * 该不该把这个邮箱重新打开。纯函数，判据只有「为什么停的」+「退信统计」+「现在几点」。
 *
 * 返回值里 `wait` 表示「等一等就好了」（下次 tick 再看），`hold` 表示「别自动管」（要人工处理）。
 */
export function recoveryVerdict(input: {
  paused: boolean;
  pauseReason: string;
  stats: { sentWeek: number; bouncedWeek: number; bouncedDay: number; lastBounceAt: Date | null };
  now: Date;
}): RecoveryVerdict {
  const { paused, pauseReason, stats, now } = input;
  if (!paused) return { resume: false };
  if (!pauseReason.startsWith(AUTO_PAUSE_PREFIX)) {
    return { resume: false, hold: `停用原因是「${pauseReason || "未填写"}」，不自动恢复` };
  }
  if (stats.bouncedWeek >= HARD_LIMIT) {
    return {
      resume: false,
      hold: `7 天内退信 ${stats.bouncedWeek} 封，已达自动恢复上限 ${HARD_LIMIT} 封，请先核对名单或换发件邮箱`,
    };
  }
  if (stats.bouncedDay >= mailSafetyConfig.dailyBounces) {
    return {
      resume: false,
      wait: `24 小时内还有 ${stats.bouncedDay} 封退信（阈值 ${mailSafetyConfig.dailyBounces}），等它们滚出窗口`,
    };
  }
  // 没有退信时间戳：历史遗留的自动停用（旧版本没有写 bouncedAt），没有「还在退信」的证据，直接恢复
  if (!stats.lastBounceAt) return { resume: true, reason: "没有可核对的退信时间，按历史遗留停用处理" };

  const wait = cooldownMs(stats.bouncedDay);
  const left = stats.lastBounceAt.getTime() + wait - now.getTime();
  if (left > 0) {
    const hours = Math.ceil(left / 3_600_000);
    return {
      resume: false,
      wait: `最后一次退信在 ${Math.round((now.getTime() - stats.lastBounceAt.getTime()) / 3_600_000)} 小时前，冷却期还剩约 ${hours} 小时`,
    };
  }
  return {
    resume: true,
    // 写实际数字，不写「无新退信」这种拍脑袋的结论：24 小时内退 2 封但低于阈值也是能恢复的，
    // 一句「无新退信」会让下次排查的人以为统计口径坏了（2026-11-25 就这么绕过一次）。
    reason: `冷却期已过（最后一次退信 ${Math.round((now.getTime() - stats.lastBounceAt.getTime()) / 3_600_000)} 小时前；24 小时内退信 ${stats.bouncedDay} 封，低于阈值 ${mailSafetyConfig.dailyBounces} 封；7 天退信 ${stats.bouncedWeek} 封）`,
  };
}

/** 「还在等」的日志节流：tick 每 10 秒一次，每个邮箱最多半小时记一条，免得刷屏。 */
const waitLogAt = new Map<string, number>();
const WAIT_LOG_INTERVAL_MS = 30 * 60_000;

/**
 * 扫一遍所有被自动停用的邮箱，够条件就重新打开。由引擎 tick 每次调用（内部只处理 paused 的行，很轻）。
 *
 * 恢复后不需要额外动作：邮箱池（`poolSlots`）下一轮就会重新分配；队列里排着的信按 `scheduledAt` 继续发；
 * 因「每邮箱日额度」暂停的任务由 `resumeDailyCaps` 自己拉起。
 */
export async function recoverAutoPausedMailboxes(now = new Date()) {
  const boxes = await db.select().from(schema.smtpAccounts).where(eq(schema.smtpAccounts.paused, true));
  const recovered: string[] = [];
  for (const box of boxes) {
    const stats = await mailboxStats(tenant(box.userId), box.id, now);
    const verdict = recoveryVerdict({ paused: box.paused, pauseReason: box.pauseReason, stats, now });
    if (!verdict.resume) {
      if (verdict.hold) {
        log.warn("[mail] 发件邮箱保持停用，需要人工处理", { email: box.email, reason: verdict.hold });
      } else if (verdict.wait) {
        // 以前「等」这件事一个字都不记，出事时日志一片空白，只能靠人猜是没跑还是在等。
        const last = waitLogAt.get(box.id) ?? 0;
        if (now.getTime() - last >= WAIT_LOG_INTERVAL_MS) {
          waitLogAt.set(box.id, now.getTime());
          log.info("[mail] 发件邮箱暂不恢复，还在等", { email: box.email, wait: verdict.wait });
        }
      }
      continue;
    }
    // 带条件更新：万一用户在这两步之间手动点了「停用」，pauseReason 已经改成「手动停用」，
    // 这次更新就会落空，不会把人工停用悄悄覆盖掉。
    const changed = await tenant(box.userId).smtpAccounts.updateWhere(
      and(
        eq(schema.smtpAccounts.id, box.id),
        eq(schema.smtpAccounts.paused, true),
        eq(schema.smtpAccounts.pauseReason, box.pauseReason),
      )!,
      { paused: false, pauseReason: "" },
    );
    if (!changed) continue;
    recovered.push(box.email);
    log.info("[mail] 发件邮箱已自动恢复", { email: box.email, reason: verdict.reason, sentWeek: stats.sentWeek, bouncedWeek: stats.bouncedWeek });
  }
  return recovered;
}
