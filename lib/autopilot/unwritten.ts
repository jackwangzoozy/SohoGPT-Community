/**
 * 合格但还没有开发信的线索：为什么没写、要不要再写。纯函数，不依赖数据库，前后端都能用。
 *
 * 背景（0049）：以前合格时任务行先被标成 "drafted"，再去写信。写信失败（AI 出错、同一品牌已给这个邮箱写过、
 * 进程中断）时任务行留在 "drafted" 却没有信，页面看起来“合格 28、只写了 20”，而且这些线索以后永远不会再写。
 */

export type UnwrittenReason = "finding_email" | "finding_person" | "no_email" | "email_hold" | "other_brand" | "duplicate" | "failed" | "waiting";

/**
 * 还会写的（pending）：排队等写、还在补邮箱。
 * 已结束、不会再写的（closed）：各渠道都查不到邮箱、**邮箱查询反复服务故障被挂起（待核查）**、
 * 归其他品牌、这个邮箱同品牌写过、写信失败 3 次。
 * 以前两类混在一起叫“还有 N 家没写信”，追加预算后又找到新的查不到邮箱的公司，看起来永远写不完（0058）。
 *
 * `email_hold` 为什么算 closed、又不等于 no_email（2026-11-29 复核）：
 * 挂起的线索已经不会再自动查询了（重试用尽），所以不能算 pending —— 否则任务永远收不了尾；
 * 但我们也**不知道**这家有没有邮箱，所以不能算 no_email。它单独一档，页面上写「待核查」，
 * 并给一个「继续补这 N 家」的入口（`retry_email`）。
 */
export const PENDING_REASONS: UnwrittenReason[] = ["waiting", "finding_email", "finding_person"];
export const isPendingReason = (r: UnwrittenReason) => PENDING_REASONS.includes(r);

export const UNWRITTEN_LABEL: Record<UnwrittenReason, string> = {
  finding_email: "在补邮箱",
  finding_person: "在找负责人",
  no_email: "查不到邮箱",
  email_hold: "待核查（查询故障）",
  other_brand: "归其他品牌",
  duplicate: "这个邮箱已写过",
  failed: "写信失败",
  waiting: "排队等写信",
};

type JobLike = { qualified: boolean | null; emailId: string; status: string; error?: string | null; generationFailed?: boolean; held?: boolean };

/** 写信失败最多自动重试几次（第几次失败记在 error 里：“写信失败（第 N 次）：…”） */
export const MAX_WRITE_ATTEMPTS = 3;

export function writeAttempts(error: string | null | undefined) {
  const m = /写信失败（第\s*(\d+)\s*次）/.exec(error || "");
  return m ? Number(m[1]) : 0;
}

export function failedWriteError(previous: string | null | undefined, message: string) {
  return `写信失败（第 ${writeAttempts(previous) + 1} 次）：${message}`.slice(0, 200);
}

/** 合格却没有信的原因；不是“合格没信”就返回 null */
export function unwrittenReason(job: JobLike, email: string): UnwrittenReason | null {
  if (job.qualified !== true) return null;
  if (job.generationFailed || job.status === "generation_failed") return "failed";
  if (job.emailId) return null;
  if (!email.trim()) {
    // 挂起 = 已经不再自动查了，不能继续冒充「正在补邮箱」；但也不是「确认没有」
    if (job.status === "need_contact" && job.held) return "email_hold";
    return job.status === "need_contact" ? "finding_email" : "no_email";
  }
  // 先找负责人再写（0065）：找完或超时由托管改回 writing
  if (job.status === "need_person") return "finding_person";
  if (job.status === "owned_elsewhere") return "other_brand";
  if (job.status === "duplicate") return "duplicate";
  if (job.status === "write_failed") return writeAttempts(job.error) >= MAX_WRITE_ATTEMPTS ? "failed" : "waiting";
  return "waiting";
}

/** 托管下一轮要不要把这条线索拿回来写信（有邮箱、合格、还没信、不是永久性原因） */
export function shouldResumeWriting(job: JobLike | null | undefined, email: string) {
  if (!job) return false;
  return unwrittenReason(job, email) === "waiting";
}

export function summarizeUnwritten(rows: { job: JobLike; email: string }[]) {
  const out: Record<UnwrittenReason, number> & { total: number; pending: number; closed: number } = {
    total: 0, pending: 0, closed: 0, finding_email: 0, finding_person: 0, no_email: 0, email_hold: 0, other_brand: 0, duplicate: 0, failed: 0, waiting: 0,
  };
  for (const { job, email } of rows) {
    const r = unwrittenReason(job, email);
    if (!r) continue;
    out[r]++;
    out.total++;
    if (isPendingReason(r)) out.pending++;
    else out.closed++;
  }
  return out;
}

/**
 * 预算有限时先写完已经合格的，再找新公司（0058）。
 * lettersLeft：剩下的预算还能写几封；waiting：合格有邮箱等着写的；findingEmail：合格在补邮箱的。
 * - 等着写的已经把预算占满：不找新公司，也不再花钱补邮箱
 * - 等着写的 + 在补邮箱的占满：不找新公司，补邮箱照常（补到就能写）
 */
export function backlogPlan(input: { lettersLeft: number; waiting: number; findingEmail: number }) {
  const left = Math.max(0, Math.floor(input.lettersLeft));
  return {
    prospect: left > input.waiting + input.findingEmail,
    contact: left > input.waiting,
  };
}
