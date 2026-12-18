/**
 * 人工“批量背调”的资格判定与任务创建（0059）。
 *
 * 与旧提案的区别（按 Codex r53 意见）：
 *   1. 资格不依赖“已有 Tavily-only 成员”：普通导入客户只要满足
 *      租户 + 本品牌关联 + 阶段新线索 + import 证据，就能被选中；
 *   2. create 在**用户行锁**内复用同品牌同选择的活跃任务，两次并发点击得到同一个 job；
 *   3. job 保存**全部选中** item（含 skipped/reused/insufficient），total = items 数，
 *      可执行数由 summary.runnable 表示；
 *   4. 品牌隔离：任何 job 读取/停止都要求 job.companyId 与请求一致。
 */
import { createHash } from "node:crypto";
import type { Tenant } from "./tenancy";
import { and, eq, inArray, sql } from "drizzle-orm";
import { schema, type TenantRepos } from "./tenancy";
import { addBatchMembers } from "./tavily-batch";
import type { ResearchItemStatus } from "./customer-batch-research-types";

/** 手动背调成员使用的批次标记（按品牌隔离，可被后续手动任务复用） */
export const MANUAL_RESEARCH_BATCH = "manual-research";

export type SelectionVerdict = {
  customerId: string;
  companyName: string;
  status: Extract<ResearchItemStatus, "pending" | "reused" | "researched" | "insufficient" | "skipped">;
  reason: string;
  membershipId?: string;
};

const selectionKeyOf = (companyId: string, ids: string[], draftOptIn: boolean) =>
  createHash("sha256").update(companyId + "|" + (draftOptIn ? "autodraft" : "research") + "|" + [...ids].sort().join(",")).digest("hex").slice(0, 32);

/** 只读判定：不建成员、不写库、不调用外部服务。 */
export async function evaluateSelection(t: TenantRepos, companyId: string, ids: string[], opts: { draftOptIn?: boolean } = {}): Promise<SelectionVerdict[]> {
  if (!ids.length) return [];
  const customers = await t.customers.list({ where: inArray(schema.customers.id, ids) });
  const links = await t.customerCompanyLinks.list({
    where: and(eq(schema.customerCompanyLinks.companyId, companyId), inArray(schema.customerCompanyLinks.customerId, ids))!,
  });
  const linked = new Set(links.map((l) => l.customerId));
  // 品牌导入证据：客户 source=import，或该客户有 'created'+{"source":"import"} 事件
  // （正式 import 遇已存在客户只关联品牌、不改 source，这类也必须能入选；不泛取其它品牌来源）
  const events = await t.customerEvents.list({ where: inArray(schema.customerEvents.customerId, ids) });
  const marker = `"companyId":"${companyId}"`;
  const importedByEvent = new Set(
    events
      .filter((e) =>
        (e.type === "created" && String(e.payload ?? "").includes('"source":"import"')) ||
        // 本品牌导入关联（已有 manual 客户被正式导入时写的事件，带 companyId，不会跨品牌误判）
        (e.type === "import_linked" && String(e.payload ?? "").includes(marker)))
      .map((e) => e.customerId),
  );
  const members = await t.batchMemberships.list({ where: inArray(schema.batchMemberships.customerId, ids) });
  const brandMembers = members.filter((m) => m.companyId === companyId);
  const rank = (m: { stage: string; batchId: string }) =>
    (m.stage === "researched" || m.stage === "drafted" ? 0 : m.stage === "insufficient" ? 2 : m.stage === "held" ? 4 : 1) +
    (m.batchId === MANUAL_RESEARCH_BATCH ? 0.5 : 0);
  const memberOf = new Map<string, (typeof brandMembers)[number]>();
  for (const m of brandMembers) {
    const cur = memberOf.get(m.customerId);
    if (!cur || rank(m) < rank(cur)) memberOf.set(m.customerId, m);
  }

  return ids.map((id) => {
    const c = customers.find((x) => x.id === id);
    if (!c) return { customerId: id, companyName: "", status: "skipped", reason: "客户不存在或不属于当前账号" };
    if (!linked.has(id)) return { customerId: id, companyName: c.companyName, status: "skipped", reason: "未关联当前品牌" };
    if (c.stage !== "新线索") return { customerId: id, companyName: c.companyName, status: "skipped", reason: `阶段是「${c.stage}」，只背调新线索` };
    if (c.source !== "import" && !importedByEvent.has(id)) {
      return { customerId: id, companyName: c.companyName, status: "skipped", reason: "没有可核查的导入来源" };
    }
    const m = memberOf.get(id);
    if (m?.stage === "researched" || m?.stage === "drafted") {
      // 自动起草模式：研究缓存复用后仍要进入起草阶段（不重复付费，但必须执行写信）
      return opts.draftOptIn
        ? { customerId: id, companyName: c.companyName, status: "researched", reason: "已有研究缓存，进入起草", membershipId: m.id }
        : { customerId: id, companyName: c.companyName, status: "reused", reason: "已有成功研究缓存，复用不重复付费", membershipId: m.id };
    }
    if (m?.stage === "held") {
      return { customerId: id, companyName: c.companyName, status: "skipped", reason: "该客户研究机会已用尽（held），不自动重试", membershipId: m.id };
    }
    if (m?.stage === "insufficient") {
      return { customerId: id, companyName: c.companyName, status: "insufficient", reason: "上次证据不足（缓存），需显式重试才会再检索", membershipId: m.id };
    }
    return { customerId: id, companyName: c.companyName, status: "pending", reason: "", membershipId: m?.id };
  });
}

/** 用户行锁内创建或复用任务；同品牌 + 相同选中集合的活跃任务会被复用。 */
export async function createResearchJob(
  t: Tenant,
  input: { userId: string; companyId: string; customerIds: string[]; draftOptIn?: boolean },
): Promise<{ jobId: string; reused: boolean }> {
  const ids = [...new Set(input.customerIds)].filter(Boolean);
  if (!ids.length) throw new Error("没有选择客户");
  if (ids.length > 50) throw new Error("一次最多 50 家");
  const draftOptIn = input.draftOptIn === true;
  const selectionKey = selectionKeyOf(input.companyId, ids, draftOptIn);

  return t.atomic(async (s, tx) => {
    await tx.execute(sql`select id from users where id = ${input.userId} for update`);

    const existing = await s.batchResearchJobs.list({
      where: and(
        eq(schema.batchResearchJobs.companyId, input.companyId),
        eq(schema.batchResearchJobs.selectionKey, selectionKey),
        inArray(schema.batchResearchJobs.status, ["running", "stopping"]),
      )!,
    });
    if (existing[0]) return { jobId: existing[0].id, reused: true };

    const verdicts = await evaluateSelection(s, input.companyId, ids, { draftOptIn });
    const runnable = verdicts.filter((v) => v.status === "pending");
    // 全部缓存/无 runnable：复用同一 selection 的已结束任务，避免并发各建一条 done（stopped 不复用，用户可重新开）
    if (!runnable.length) {
      const done = await s.batchResearchJobs.list({
        where: and(
          eq(schema.batchResearchJobs.companyId, input.companyId),
          eq(schema.batchResearchJobs.selectionKey, selectionKey),
          eq(schema.batchResearchJobs.status, "done"),
        )!,
      });
      if (done[0]) return { jobId: done[0].id, reused: true };
    }
    // 只给**没有本品牌任何成员**的普通导入客户建成员；已有成员（new/researching/held/insufficient）
    // 一律复用原 id、原预算 key、原 cutpoint/候选/来源，绝不新造成员绕过上限
    const orphan = runnable.filter((v) => !v.membershipId);
    if (orphan.length) {
      const customers = await s.customers.list({ where: inArray(schema.customers.id, orphan.map((v) => v.customerId)) });
      const notesOf = new Map(customers.map((c) => [c.id, String((c.notes ?? "") as string)]));
      // 普通导入客户：把已有有效主邮箱/备用邮箱**持久化**成候选，后续缓存起草才有收件人
      const candOf = new Map(customers.map((c) => {
        let alt: string[] = [];
        try { alt = JSON.parse(String(c.altEmails || "[]")) as string[]; } catch { alt = []; }
        const list = [c.email, ...alt].filter(Boolean).map((e) => String(e).trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e));
        return [c.id, [...new Set(list)]];
      }));
      await addBatchMembers(s, {
        userId: input.userId,
        companyId: input.companyId,
        batchId: MANUAL_RESEARCH_BATCH,
        members: orphan.map((v) => ({
          customerId: v.customerId,
          // 切入点候选来自导入资料 notes，不当作品牌事实
          cutpoint: notesOf.get(v.customerId) ?? "",
          platformId: "", sourceRow: "", sourceFile: MANUAL_RESEARCH_BATCH,
          relevance: "", emailCandidates: candOf.get(v.customerId) ?? [], riskFlags: [], sourceMeta: { manual: true, createdAt: new Date().toISOString() },
        })),
      });
    }

    const refreshed = await evaluateSelection(s, input.companyId, ids, { draftOptIn });
    const now = new Date();
    const jobId = crypto.randomUUID();
    await s.batchResearchJobs.insert({
      id: jobId, companyId: input.companyId, selectionKey, status: "running",
      total: refreshed.length, draftOptIn, createdAt: now, updatedAt: now,
    } as never);

    // 全部为 skipped/reused/insufficient 时没有可执行项：直接 done，不假装 running
    if (!refreshed.some((v) => v.status === "pending" || v.status === "researched")) {
      await s.batchResearchJobs.update(jobId, { status: "done", updatedAt: new Date() } as never);
    }
    for (const v of refreshed) {
      await s.batchResearchItems.insert({
        id: crypto.randomUUID(), companyId: input.companyId, jobId, customerId: v.customerId,
        membershipId: v.membershipId ?? null, status: v.status, reason: v.reason,
        reused: v.status === "reused", attempts: 0, createdAt: now, updatedAt: now,
      } as never, { onConflictDoNothing: true });
    }
    return { jobId, reused: false };
  });
}

/** 读取任务：必须同时匹配 tenant（由 t 保证）与 companyId。 */
export async function loadResearchJob(t: TenantRepos, companyId: string, jobId: string) {
  const job = await t.batchResearchJobs.get(jobId);
  if (!job || job.companyId !== companyId) return null;
  const items = await t.batchResearchItems.list({ where: eq(schema.batchResearchItems.jobId, jobId) });
  return { job, items };
}
