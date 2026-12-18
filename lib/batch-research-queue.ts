/**
 * 批量背调 worker（0059）：挂在 engine tick 上推进。
 *
 * 规则：
 *   · 只推进该 job 里 pending / 到期的 waiting，**不按 sourceBatch 扫未选客户**；
 *   · claim/settle 走 `researchMemberOnce`（内部复用 tavily 正式 claim，冷却与次数一致）；
 *   · cooling → waiting + nextAttemptAt，不当失败、不立即重跑；
 *   · running 超过 10 分钟视为进程中断 → unknown（attempts 保留，不重扣）；
 *   · stop 置 stopping 后，若无 in-flight 立即 stopped，否则等在途结算。
 */
import { and, eq, inArray, or } from "drizzle-orm";
import { db, schema } from "./db";
import { tenant, type Tenant, type TenantRepos } from "./tenancy";
import { researchMemberOnce } from "./tavily-batch";
import { batchDraftCustomer } from "./customer-batch-draft";
import { isPendingApproval } from "./email-workflow";
import type { completeChat } from "./ai";
import { log } from "./logger";

const ROUND_SIZE = 2;
const STALE_RUNNING_MS = 10 * 60_000;

/** 所有还有活跃任务的用户（engine 无参调用入口） */
export async function kickBatchResearchWorkers() {
  const rows = await db
    .selectDistinct({ userId: schema.batchResearchJobs.userId })
    .from(schema.batchResearchJobs)
    .where(inArray(schema.batchResearchJobs.status, ["running", "stopping"]));
  for (const r of rows) {
    await processUser(r.userId).catch((e) => log.error("batch-research", "worker error", { userId: r.userId, msg: String(e) }));
  }
}

export async function processUser(userId: string, deps: { complete?: typeof completeChat; search?: unknown } = {}) {
  const t = tenant(userId);
  const jobs = await t.batchResearchJobs.list({ where: inArray(schema.batchResearchJobs.status, ["running", "stopping"]) });

  for (const job of jobs) {
    const all = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, job.id) });
    const inFlight = all.filter((i) => i.status === "running" || i.status === "drafting");
    const queued = all.filter((i) => i.status === "pending" || i.status === "waiting" || (job.draftOptIn === true && i.status === "researched"));

    if (job.status === "stopping") {
      const staleInFlight = inFlight.filter((i) => Date.now() - new Date(i.updatedAt).getTime() > STALE_RUNNING_MS);
      for (const i of staleInFlight) {
        await foldStale(t, i, job.companyId);
      }
      await t.batchResearchItems.updateWhere(
        and(eq(schema.batchResearchItems.jobId, job.id), inArray(schema.batchResearchItems.status, ["pending", "waiting", "researched"]))!,
        { status: "cancelled", updatedAt: new Date() } as never,
      );
      await finalizeJob(t, job.id);
      continue; // stopping 不再启动新 item
    }
    if (!queued.length && !inFlight.length) {
      await finalizeJob(t, job.id);
      continue;
    }

    // 陈旧 running 折叠为 unknown（进程中断），保留 attempts，不自动重扣
    const stale = inFlight.filter((i) => Date.now() - new Date(i.updatedAt).getTime() > STALE_RUNNING_MS);
    for (const i of stale) await foldStale(t, i, job.companyId);

    const due = all
      .filter((i) => i.status === "pending"
        || (i.status === "waiting" && (!i.nextAttemptAt || new Date(i.nextAttemptAt).getTime() <= Date.now()))
        || (job.draftOptIn === true && i.status === "researched"))
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      .slice(0, ROUND_SIZE);
    if (!due.length) continue;

    for (const item of due) {
      const runToken = new Date();
      const claimed = await t.atomic(async (s2, tx) => {
        // 锁 job 行：stop 已把 job 改成 stopping 时，这里必须拒绝启动新请求
        const locked = await tx
          .select({ status: schema.batchResearchJobs.status })
          .from(schema.batchResearchJobs)
          .where(eq(schema.batchResearchJobs.id, job.id))
          .for("update");
        if (!locked[0] || locked[0].status !== "running") return false;
        const live = await s2.batchResearchItems.list({ where: eq(schema.batchResearchItems.id, item.id) });
        const cur = live[0];
        if (!cur) return false;
        const draftPhase = cur.status === "researched";
        if (cur.status !== "pending" && cur.status !== "waiting" && !draftPhase) return false;
        if (cur.status === "waiting" && cur.nextAttemptAt && new Date(cur.nextAttemptAt).getTime() > Date.now()) return false;
        // fencing：只有仍是刚才读到的那一版才允许领（旧 worker 晚到不能覆盖）
        return s2.batchResearchItems.updateWhere(
          and(
            eq(schema.batchResearchItems.id, item.id),
            eq(schema.batchResearchItems.status, cur.status),
            eq(schema.batchResearchItems.revision, cur.revision),
          )!,
          { status: draftPhase ? "drafting" : "running", revision: cur.revision + 1, updatedAt: runToken } as never,
        );
      });
      if (!claimed) continue;
      const draftPhase = item.status === "researched";
      try {
        if (draftPhase) {
          // 起草：只读已有研究缓存，不重跑研究、不新增 Tavily
          const out = await batchDraftCustomer(userId, item.customerId, job.companyId, deps.complete);
          const status = out.status === "drafted" ? "drafted" : out.status === "failed" ? "failed" : "skipped";
          await t.batchResearchItems.updateWhere(
            and(eq(schema.batchResearchItems.id, item.id), eq(schema.batchResearchItems.status, "drafting"), eq(schema.batchResearchItems.revision, item.revision + 1))!,
            {
              status, reason: out.reason ?? "", emailId: out.status === "drafted" ? (out.id ?? null) : null,
              attempts: item.attempts + 1, updatedAt: new Date(),
            } as never,
          );
        } else {
          const r = await researchMemberOnce(t, { userId, companyId: job.companyId, membershipId: item.membershipId ?? "", deps: deps.search ? ({ search: deps.search } as never) : undefined });
          const status =
            r.outcome === "ok" ? (job.draftOptIn ? "researched" : "succeeded")
              : r.outcome === "cached" ? (job.draftOptIn ? "researched" : "reused")
                : r.outcome === "insufficient" ? "insufficient"
                  : r.outcome === "cooling" ? "waiting"
                    : r.outcome === "held" ? "held" : "failed";
          await t.batchResearchItems.updateWhere(
            and(eq(schema.batchResearchItems.id, item.id), eq(schema.batchResearchItems.status, "running"), eq(schema.batchResearchItems.revision, item.revision + 1))!,
            {
              status, reason: r.note ?? "", reused: status === "reused", attempts: item.attempts + 1,
              nextAttemptAt: r.outcome === "cooling" ? new Date(Date.now() + (r.cooldownMs ?? 30 * 60_000)) : null,
              updatedAt: new Date(),
            } as never,
          );
        }
      } catch (e) {
        await t.batchResearchItems.updateWhere(
          and(eq(schema.batchResearchItems.id, item.id), inArray(schema.batchResearchItems.status, ["running", "drafting"]), eq(schema.batchResearchItems.revision, item.revision + 1))!,
          { status: "unknown", reason: "外部服务异常，结果未知（可人工重试）", attempts: item.attempts + 1, updatedAt: new Date() } as never,
        );
        log.error("batch-research", "item unknown", { item: item.id, msg: String(e) });
      }
    }
    // 轮末统一收尾：不再等下一 tick
    await finalizeJob(t, job.id);
  }
}


/**
 * 统一收尾（幂等）：锁 job 行读实时状态，绝不用旧 snapshot 覆盖。
 *   · stopping：取消 pending/waiting，在途清空 → stopped
 *   · running ：没有 pending/waiting/running → done
 */
/** 陈旧在途（进程中断）折叠：起草已有 emailId 的恢复为 drafted，其余 unknown；全部带 fence */
async function foldStale(t: TenantRepos, i: { id: string; status: string; updatedAt: unknown; emailId?: string | null; customerId: string; membershipId?: string | null }, companyId: string) {
  // 崩溃窗口：saveTavilyDraft 已原子写 member.emailId，但 queue 还没回写 item.emailId。
  // 先找真实草稿（同 tenant/brand/customer/membership），复核可待批，再带 fence 恢复。
  let recovered = i.status === "drafting" ? (i.emailId ?? "") : "";
  if (i.status === "drafting" && !recovered && i.membershipId) {
    const member = await t.batchMemberships.get(i.membershipId).catch(() => undefined);
    if (member && member.customerId === i.customerId && member.emailId) {
      const mail = await t.emails.get(member.emailId).catch(() => undefined);
      if (mail && mail.companyId === companyId && isPendingApproval(mail as never)) recovered = mail.id;
    }
  }
  const next = recovered
    ? { status: "drafted", reason: "中断前已保存草稿，按已起草恢复", emailId: recovered }
    : { status: "unknown", reason: "进程中断，结果未知，需人工重试" };
  await t.batchResearchItems.updateWhere(
    and(eq(schema.batchResearchItems.id, i.id), eq(schema.batchResearchItems.status, i.status as never), eq(schema.batchResearchItems.revision, (i as { revision?: number }).revision ?? 0))!,
    { ...next, updatedAt: new Date() } as never,
  );
}

export async function finalizeJob(t: Tenant, jobId: string): Promise<"running" | "stopping" | "stopped" | "done" | null> {
  return t.atomic(async (s, tx) => {
    const locked = await tx
      .select({ status: schema.batchResearchJobs.status })
      .from(schema.batchResearchJobs)
      .where(eq(schema.batchResearchJobs.id, jobId))
      .for("update");
    const status = locked[0]?.status;
    if (!status) return null;

    if (status === "stopping") {
      await s.batchResearchItems.updateWhere(
        and(eq(schema.batchResearchItems.jobId, jobId), inArray(schema.batchResearchItems.status, ["pending", "waiting", "researched"]))!,
        { status: "cancelled", updatedAt: new Date() } as never,
      );
      const rest = await s.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
      if (!rest.some((i) => i.status === "running" || i.status === "drafting")) {
        await s.batchResearchJobs.update(jobId, { status: "stopped", updatedAt: new Date() } as never);
        return "stopped";
      }
      return "stopping";
    }

    if (status === "running") {
      const items = await s.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
      const busy = items.some((i) => ["running", "pending", "waiting", "researched", "drafting"].includes(i.status));
      if (!busy) {
        await s.batchResearchJobs.update(jobId, { status: "done", updatedAt: new Date() } as never);
        return "done";
      }
    }
    return status as "running" | "stopping" | "stopped" | "done";
  });
}

/** stop：品牌校验 → stopping → 取消 pending/waiting；无 in-flight 立即 stopped */
export async function stopResearchJob(t: Tenant, companyId: string, jobId: string) {
  const job = await t.batchResearchJobs.get(jobId);
  if (!job || job.companyId !== companyId) return false;
  await t.batchResearchJobs.update(jobId, { status: "stopping", updatedAt: new Date() } as never);
  await t.batchResearchItems.updateWhere(
    and(eq(schema.batchResearchItems.jobId, jobId), inArray(schema.batchResearchItems.status, ["pending", "waiting", "researched"]))!,
    { status: "cancelled", updatedAt: new Date() } as never,
  );
  await finalizeJob(t, jobId);
  return true;
}
