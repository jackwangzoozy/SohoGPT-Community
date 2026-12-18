/**
 * 专用批次：Tavily-only 背调 → 只出草稿（0124 / Task5，第二轮返工）。
 *
 * 隔离模型（Codex 2026-11-30 第 3 条）：**不是客户行上的全局 flag**，而是
 * `batch_memberships(company_id, batch_id, customer_id)` 唯一键 —— 同一家公司在 A 品牌
 * 属于专用批次时，B 品牌照常跑；普通托管只排除「当前品牌 + 该批次」的成员。
 *
 * 状态机在成员行上（`stage`），按阶段推进：
 *   · 研究成功 → `researched` 并保存证据（重启复用，**草稿失败不再重新付费搜索**）；
 *   · 草稿成功 → `drafted` + `email_id`（幂等）；
 *   · 3 次失败 → `held`；证据不足 → `insufficient`。
 *
 * 预占键是**成员行 id**（行一定存在，`FOR UPDATE` 才锁得住），attempts 存在
 * `lead_sources.run_id = tavily-research:<membershipId>`；`token` 做 fencing：
 * 只有「最新且仍是 pending 的 token」能结算，晚到的旧 token 一律丢弃。
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { Tenant, TenantRepos } from "@/lib/tenancy";
import { runAccountRequest } from "@/lib/api-center/request-pool";
import { tavilySearch } from "@/lib/search/tavily";
import { providerOf } from "@/lib/api-center/providers";
import { MARKETS, countryIso } from "@/lib/markets";
import { normalizeEmail, rankEmails } from "@/lib/email-kind";
import { isDeliveryProblem } from "@/lib/email-workflow";
import { generateBatchFirstTouch } from "@/lib/write-email";
import type { OutreachStrategy } from "@/lib/outreach-strategy";
import { hostOf } from "@/lib/customers";

export const TAVILY_ONLY_MODE = "tavily_only";
export const TAVILY_COOLDOWN_MS = 30 * 60_000;
export const TAVILY_MAX_ATTEMPTS = 3;
export const TAVILY_LEASE_MS = 10 * 60_000;

export type ResearchOutcome = "pending" | "ok" | "insufficient" | "failed" | "unknown";
export type MemberStage = "new" | "researched" | "drafted" | "insufficient" | "held";

const attemptsRunId = (membershipId: string, phase: "research" | "draft" = "research") => "tavily-" + phase + ":" + membershipId;
const CHARGED: ResearchOutcome[] = ["pending", "failed", "unknown"];

type Attempt = { at: number; token: string; outcome: ResearchOutcome; kind?: string; note?: string };

function parse(evidence: string | undefined): Attempt[] {
  try {
    const v = JSON.parse(evidence || "{}") as { attempts?: Attempt[] };
    return Array.isArray(v.attempts) ? v.attempts : [];
  } catch {
    return [];
  }
}

/** 只排除「本品牌」的批次成员；其它品牌完全不受影响 */
export function batchMemberExclusion(companyId: string) {
  return sql`not exists (
    select 1 from ${schema.batchMemberships} m
    where m.customer_id = ${schema.customers.id}
      and m.company_id = ${companyId}
      and m.mode = ${TAVILY_ONLY_MODE}
  )`;
}

export type TavilyState = { kind: "ok" } | { kind: "cooling" } | { kind: "terminal" } | { kind: "exhausted"; used: number };

export function tavilyState(attempts: Attempt[], now = Date.now()): TavilyState {
  const used = attempts.filter((a) => CHARGED.includes(a.outcome)).length;
  if (used >= TAVILY_MAX_ATTEMPTS) return { kind: "exhausted", used };
  const last = attempts.at(-1);
  if (last && now - last.at < TAVILY_COOLDOWN_MS) return { kind: "cooling" };
  return { kind: "ok" };
}

function foldExpired(attempts: Attempt[], now: number): { list: Attempt[]; changed: boolean } {
  let changed = false;
  const list = attempts.map((a) => {
    if (a.outcome === "pending" && now - a.at >= TAVILY_LEASE_MS) {
      changed = true;
      return { ...a, outcome: "unknown" as const, note: "结果未知（进程中断或超时）" };
    }
    return a;
  });
  return { list, changed };
}

export type ClaimResult =
  | { ok: true; token: string; used: number }
  | { ok: false; reason: "cooling" | "terminal" | "exhausted" };

export async function claimTavilyResearch(t: Tenant, input: { membershipId: string; phase?: "research" | "draft"; now?: number }): Promise<ClaimResult> {
  const phase = input.phase ?? "research";
  const now = input.now ?? Date.now();
  return t.atomic(async (s, tx) => {
    // 锁**成员行**（一定存在）：上一版在可能不存在的 lead_sources 行上 for update，锁不住任何东西
    const [member] = await tx
      .select({ id: schema.batchMemberships.id, stage: schema.batchMemberships.stage, customerId: schema.batchMemberships.customerId, userId: schema.batchMemberships.userId })
      .from(schema.batchMemberships)
      .where(eq(schema.batchMemberships.id, input.membershipId))
      .for("update");
    if (!member) return { ok: false, reason: "terminal" } as ClaimResult;
    // 跨租户：成员不属于当前租户，直接拒绝（RLS 之外的业务层兜底）
    if (member.userId !== s.userId) return { ok: false, reason: "terminal" } as ClaimResult;
    if (member.stage === "drafted" || member.stage === "insufficient" || member.stage === "held") {
      return { ok: false, reason: member.stage === "held" ? "exhausted" : "terminal" } as ClaimResult;
    }
    // 草稿阶段：必须在 research 成功之后；**不再消耗研究机会**
    if (phase === "draft" && member.stage !== "researched") return { ok: false, reason: "terminal" } as ClaimResult;
    const runId = attemptsRunId(input.membershipId, phase);
    const [row] = await tx
      .select({ id: schema.leadSources.id, evidence: schema.leadSources.evidence })
      .from(schema.leadSources)
      .where(and(eq(schema.leadSources.runId, runId), eq(schema.leadSources.sourceUrl, ""))!)
      .for("update");
    const folded = foldExpired(parse(row?.evidence), now);
    const attempts = folded.list;
    if (folded.changed && row) {
      // 过期 pending 必须**真落库**成 unknown（上一版直接 return，库里还是 pending）
      await s.leadSources.update(row.id, { evidence: JSON.stringify({ attempts }) });
    }
    const state = tavilyState(attempts, now);
    if (state.kind !== "ok") {
      if (state.kind === "exhausted") await s.batchMemberships.update(member.id, { stage: "held", updatedAt: new Date(now) });
      return { ok: false, reason: state.kind } as ClaimResult;
    }
    const token = crypto.randomUUID();
    const next = [...attempts, { at: now, token, outcome: "pending" as const }];
    const evidence = JSON.stringify({ attempts: next });
    if (row) await s.leadSources.update(row.id, { evidence, createdAt: new Date(now) });
    else {
      await s.leadSources.insert({
        id: crypto.randomUUID(), customerId: member.customerId, runId,
        actorId: "tavily/research", channel: "batch_research", sourceUrl: "", evidence, fields: "[]", confidence: "low",
        createdAt: new Date(now),
      });
    }
    return { ok: true, token, used: next.length } as ClaimResult;
  });
}

/** 结算：token 必须是**最新一条且仍是 pending**（fencing），晚到的旧 token 丢弃 */
export async function settleTavilyResearch(
  t: Tenant,
  input: { membershipId: string; token: string; outcome: ResearchOutcome; kind?: string; note?: string; evidence?: string; phase?: "research" | "draft"; now?: number },
) {
  const now = input.now ?? Date.now();
  const phase = input.phase ?? "research";
  return t.atomic(async (s, tx) => {
    const runId = attemptsRunId(input.membershipId, phase);
    const [row] = await tx
      .select({ id: schema.leadSources.id, evidence: schema.leadSources.evidence })
      .from(schema.leadSources)
      .where(and(eq(schema.leadSources.runId, runId), eq(schema.leadSources.sourceUrl, ""))!)
      .for("update");
    if (!row) return false;
    const [member] = await tx.select({ userId: schema.batchMemberships.userId }).from(schema.batchMemberships).where(eq(schema.batchMemberships.id, input.membershipId));
    if (!member || member.userId !== s.userId) return false;
    const attempts = parse(row.evidence);
    const last = attempts.at(-1);
    if (!last || last.token !== input.token || last.outcome !== "pending") return false;
    last.outcome = input.outcome;
    last.kind = input.kind;
    last.note = input.note;
    await s.leadSources.update(row.id, { evidence: JSON.stringify({ attempts }) });
    const used = attempts.filter((a) => CHARGED.includes(a.outcome)).length;
    if (used >= TAVILY_MAX_ATTEMPTS && input.outcome === "failed") {
      await s.batchMemberships.update(input.membershipId, { stage: "held", updatedAt: new Date(now) });
    }
    // 证据与阶段**和 token 结算同一个事务**：旧上下文无法用过期 token 覆盖新证据
    if (input.outcome === "ok" && input.evidence) {
      /**
       * 证据必须**可读**：成员行里保存 summary + sources + 结构化 customerEvidence，
       * 不能只把 URL 塞给生成侧就宣称“已存证据”。
       */
      let payload = input.evidence;
      try {
        const parsed = JSON.parse(input.evidence) as { summary?: string; sources?: string[] };
        const first = (parsed.sources ?? [])[0] ?? "";
        payload = JSON.stringify({
          summary: parsed.summary ?? "",
          sources: parsed.sources ?? [],
          customerEvidence: first ? { channel: "tavily", sourceUrl: first, excerpt: String(parsed.summary ?? "").slice(0, 200) } : null,
        });
      } catch { /* 非 JSON 证据原样保存 */ }
      await s.batchMemberships.update(input.membershipId, { stage: "researched", evidence: payload, updatedAt: new Date(now) });
    }
    // 不足：阶段必须在**同一 token 事务**里落，旧 token 晚到改不了新结果
    if (phase === "research" && input.outcome === "insufficient") {
      await s.batchMemberships.update(input.membershipId, { stage: "insufficient", updatedAt: new Date(now) });
    }
    return true;
  });
}

export type BatchMemberInput = {
  customerId: string;
  cutpoint: string;
  platformId?: string;
  sourceRow?: string;
  sourceSheet?: string;
  /** 原始 xlsx 文件（含 sha），不能拿派生的 sheet1.json 名冒充来源 */
  sourceFile?: string;
  relevance?: string;
  emailCandidates?: string[];
  riskFlags?: string[];
  /** 来源细节：原表/工作表/实际行/原表行/派生文件/两处哈希 */
  sourceMeta?: Record<string, unknown>;
};

/** 建批次成员：来源与切入点在这里持久化（草稿阶段直接读它，不再从 tags 里猜） */
export async function addBatchMembers(t: TenantRepos, input: { userId: string; companyId: string; batchId: string; members: BatchMemberInput[] }) {
  let added = 0;
  // 先校验：这些客户必须真的关联到该品牌，否则拒绝整批（不制造跨品牌脏关联）
  if (input.members.length) {
    const links = await t.customerCompanyLinks.list({ where: eq(schema.customerCompanyLinks.companyId, input.companyId) });
    const linked = new Set(links.map((l) => l.customerId));
    const orphan = input.members.filter((m) => !linked.has(m.customerId));
    if (orphan.length) throw new Error("客户未关联该品牌：" + orphan.slice(0, 3).map((m) => m.customerId).join(","));
  }
  for (const m of input.members) {
    // 先查再插：唯一冲突会让整个事务进入 aborted 状态，catch 吞掉也救不回来
    const old = await t.batchMemberships.find(and(
      eq(schema.batchMemberships.companyId, input.companyId),
      eq(schema.batchMemberships.batchId, input.batchId),
      eq(schema.batchMemberships.customerId, m.customerId),
    )!);
    if (old) {
      // 已有成员：原子合并。来源条目必须是**扁平**的原始来源，不能把聚合 metadata（含 sources）再嵌一层。
      const parseList = (raw: string) => { try { const v = JSON.parse(raw || "[]"); return Array.isArray(v) ? (v as string[]) : []; } catch { return [] as string[]; } };
      const parseObj = (raw: string) => { try { const v = JSON.parse(raw || "{}"); return v && typeof v === "object" ? (v as Record<string, unknown>) : {}; } catch { return {} as Record<string, unknown>; } };
      const flat = (src: { platformId?: string; sourceRow?: string; sourceSheet?: string; sourceFile?: string; cutpoint?: string; riskFlags?: string[]; sourceMeta?: Record<string, unknown> }) => ({
        platformId: src.platformId ?? "",
        sourceRow: src.sourceRow ?? "",
        sheet: src.sourceSheet ?? "",
        sourceFile: src.sourceFile ?? "",
        sourceSha256: String(src.sourceMeta?.sourceXlsxSha256 ?? ""),
        actualWorksheetRow: String(src.sourceMeta?.actualWorksheetRow ?? ""),
        cutpoint: src.cutpoint ?? "",
        riskFlags: src.riskFlags ?? [],
      });
      const sameSource = (a: Record<string, unknown>, b: Record<string, unknown>) =>
        ["platformId", "sourceRow", "sheet", "sourceFile", "sourceSha256", "actualWorksheetRow"].every((k) => String(a[k] ?? "") === String(b[k] ?? ""));

      const prevMeta = parseObj(old.sourceMeta);
      const sources: Record<string, unknown>[] = Array.isArray(prevMeta.sources)
        ? (prevMeta.sources as Record<string, unknown>[]).map((x) => ({ ...x }))
        : [];
      if (!sources.length) {
        // 第一次：用旧行自身字段 seed 一条扁平来源（不含 sources 聚合）
        sources.push(flat({
          platformId: old.platformId, sourceRow: old.sourceRow, sourceSheet: old.sourceSheet,
          sourceFile: old.sourceFile, cutpoint: old.cutpoint, riskFlags: parseList(old.riskFlags), sourceMeta: prevMeta,
        }));
      }
      const entry = flat({ ...m });
      if (!sources.some((x) => sameSource(x, entry))) sources.push(entry);
      const merged = [...new Set([...parseList(old.emailCandidates), ...(m.emailCandidates ?? [])].map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
      const cutpoints = [...new Set([...sources.map((x) => String(x.cutpoint ?? "")), m.cutpoint ?? ""].filter(Boolean))];
      await t.batchMemberships.update(old.id, {
        emailCandidates: JSON.stringify(merged),
        sourceMeta: JSON.stringify({ ...prevMeta, sources }),
        cutpoint: cutpoints.join("；"),
        updatedAt: new Date(),
      } as never);
      continue;
    }
    // 未显式给候选时，退回该客户已保存的地址（导入路径总是显式给）
    let candidates = m.emailCandidates ?? [];
    if (!candidates.length) {
      const c = await t.customers.get(m.customerId);
      if (c) candidates = [c.email, ...(() => { try { const v = JSON.parse(c.altEmails || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } })()].filter(Boolean) as string[];
    }
    {
      const newId = crypto.randomUUID();
      await t.batchMemberships.insert({
        id: newId, companyId: input.companyId, batchId: input.batchId,
        customerId: m.customerId, mode: TAVILY_ONLY_MODE, stage: "new", cutpoint: m.cutpoint,
        platformId: m.platformId ?? "", sourceRow: m.sourceRow ?? "", sourceSheet: m.sourceSheet ?? "",
        sourceFile: m.sourceFile ?? "", relevance: m.relevance ?? "",
        emailCandidates: JSON.stringify(candidates), riskFlags: JSON.stringify(m.riskFlags ?? []),
        sourceMeta: JSON.stringify(m.sourceMeta ?? {}),
        evidence: "", emailId: "", createdAt: new Date(), updatedAt: new Date(),
      }, { onConflictDoNothing: true });
      const persisted = await t.batchMemberships.find(and(
        eq(schema.batchMemberships.companyId, input.companyId),
        eq(schema.batchMemberships.batchId, input.batchId),
        eq(schema.batchMemberships.customerId, m.customerId),
      )!);
      if (persisted?.id === newId) added++;
    }
  }
  return added;
}

/** 取一批待办：**先排除已完成/挂起**再 limit —— 不会因为前 50 家都做完而永远只看到 already */
export async function pickBatchMembers(t: TenantRepos, input: { companyId: string; batchId: string; limit: number; afterId?: string; now?: number }) {
  const now = input.now ?? Date.now();
  /**
   * 冷却/在途的也要先排除再 limit —— 否则「前 50 家都在冷却」会一直占满名额，第 51 家永远轮不到。
   * 判定沿用一个事实：attempts 行的 created_at 是最后一次 claim/settle 的时间。
   */
  /**
   * 两种冷却分开算（Codex 2026-11-30）：
   *   · stage=new 只受 **research** 冷却约束；
   *   · stage=researched 只受 **draft** 冷却约束 —— 研究已经成功，旧的研究冷却不该再挡它。
   * 否则「前 50 家都在草稿冷却」会一直占满名额，第 51 家永远轮不到。
   */
  const cutoff = new Date(now - TAVILY_COOLDOWN_MS);
  const notCooling = sql`not (
    (batch_memberships.stage = 'new' and exists (
      select 1 from ${schema.leadSources} ls
      where ls.run_id = ('tavily-research:' || batch_memberships.id) and ls.created_at > ${cutoff}
    ))
    or
    (batch_memberships.stage = 'researched' and exists (
      select 1 from ${schema.leadSources} ls
      where ls.run_id = ('tavily-draft:' || batch_memberships.id) and ls.created_at > ${cutoff}
    ))
  )`;
  return t.batchMemberships.list({
    where: and(
      eq(schema.batchMemberships.companyId, input.companyId),
      eq(schema.batchMemberships.batchId, input.batchId),
      inArray(schema.batchMemberships.stage, ["new", "researched"]),
      notCooling,
      input.afterId ? sql`${schema.batchMemberships.id} > ${input.afterId}` : sql`true`,
    )!,
    orderBy: schema.batchMemberships.id,
    limit: input.limit,
  });
}

/** 只允许通过有效 token 结算来写证据；独立写证据已废弃 */
export async function saveEvidence(t: Tenant, input: { membershipId: string; token: string; evidence: string; now?: number }) {
  const ok = await settleTavilyResearch(t, { membershipId: input.membershipId, token: input.token, outcome: "ok", evidence: input.evidence, now: input.now });
  if (!ok) throw new Error("证据写入被拒：token 已过期或不是最新一次预占");
}

/** 幂等写草稿：成员行锁内「有 email_id 就返回」，写入成功后同一事务落 id */
export async function saveTavilyDraft(t: Tenant, input: {
  userId: string; companyId: string; batchId: string; membershipId: string; customerId: string;
  /** 必须是**最新一次且仍 pending** 的 draft token（fencing） */
  token: string;
  to: string; subject: string; text: string; signatureText?: string;
  subjectVariant?: number; salesStrategy?: string; qualityScore?: number; language?: string;
  subjects?: string[]; qualityReport?: unknown; personalization?: string; customerEvidence?: unknown; signatureImageId?: string;
}): Promise<{ emailId: string; created: boolean; outcome?: "existing" | "skipped" | "needs_review"; status?: string }> {
  if (!input.companyId) throw new Error("company_id 必填");
  const to = normalizeEmail(input.to);
  return t.atomic(async (s, tx) => {
    const [member] = await tx
      .select()
      .from(schema.batchMemberships)
      .where(eq(schema.batchMemberships.id, input.membershipId))
      .for("update");
    if (!member) throw new Error("批次成员不存在");
    // 归属：成员行的 user/company/batch/customer 必须与入参完全一致（防同租户串写）
    if (member.userId !== input.userId) throw new Error("成员不属于当前租户");
    if (member.companyId !== input.companyId) throw new Error("成员不属于该品牌");
    if (member.batchId !== input.batchId) throw new Error("成员不属于该批次");
    if (member.customerId !== input.customerId) throw new Error("成员不属于该客户");

    const customer = await tx.select().from(schema.customers).where(eq(schema.customers.id, member.customerId)).for("update");
    const lead = customer[0];
    if (!lead) throw new Error("客户不存在");
    // 客户必须真的在这个品牌下
    const links = await tx.select().from(schema.customerCompanyLinks).where(and(
      eq(schema.customerCompanyLinks.customerId, lead.id),
      eq(schema.customerCompanyLinks.companyId, input.companyId),
    )!);
    if (!links.length && lead.ownerCompanyId !== input.companyId) throw new Error("客户未关联该品牌");
    // 收件人必须是该客户已保存的候选地址
    const alts = String(lead.altEmails || "[]");
    const altList = (() => { try { const v = JSON.parse(alts); return Array.isArray(v) ? v : []; } catch { return []; } })();
    // 收件人必须是**本批次成员登记过的候选地址**（已有客户的原主邮箱不在此列，不能沿用）
    let candidates: string[] = [];
    try { candidates = JSON.parse(member.emailCandidates || "[]") as string[]; } catch { candidates = []; }
    const allowed = new Set([...candidates, ...altList].map((x) => normalizeEmail(String(x))).filter(Boolean));
    if (!allowed.has(to)) throw new Error("收件人不是该批次登记的候选邮箱");

    // 已写过：幂等返回，但仍要过上面的归属/收件人校验（不能拿旧成员串写）
    if (member.emailId) {
      const [mail] = await tx.select({ id: schema.emails.id, to: schema.emails.to, companyId: schema.emails.companyId, userId: schema.emails.userId })
        .from(schema.emails).where(eq(schema.emails.id, member.emailId));
      if (!mail) throw new Error("成员回执指向的草稿不存在");
      if (normalizeEmail(mail.to) !== to) throw new Error("已有草稿的收件人与本次不一致");
      // 回执指向的邮件必须同品牌、同租户（防串写）
      if (mail.companyId !== input.companyId) throw new Error("已有草稿不属于该品牌");
      if (mail.userId && mail.userId !== input.userId) throw new Error("已有草稿不属于该租户");
      return { emailId: member.emailId, created: false };
    }

    // token 必须是「最新一条且仍 pending」的 draft 预占（旧 token / 错客户都不能结算）
    const [attemptRow] = await tx
      .select({ id: schema.leadSources.id, evidence: schema.leadSources.evidence })
      .from(schema.leadSources)
      .where(and(eq(schema.leadSources.runId, attemptsRunId(member.id, "draft")), eq(schema.leadSources.sourceUrl, ""))!)
      .for("update");
    if (!attemptRow) throw new Error("没有草稿预占");
    const attempts = parse(attemptRow.evidence);
    const last = attempts.at(-1);
    if (!last || last.token !== input.token || last.outcome !== "pending") throw new Error("草稿 token 已失效（旧 token 或已被结算）");

    /**
     * 已有邮件按**真实状态**处理（Codex 2026-11-30 第 2 条）：同一品牌同一收件地址的历史，
     * 不能一律当成“本次起草成功”。
     *   · 未删除的有效草稿 → 幂等复用（existing）
     *   · 已排队/发送中/已发/结果未知 → skip（带状态，不生成第二封）
     *   · 失败占位/投递问题 → needs_review（交人工）
     *   · 已隐藏（deletedAt）→ skip（不绕过查重）
     */
    const history = await tx
      .select({ id: schema.emails.id, status: schema.emails.status, deliveryIssue: schema.emails.deliveryIssue, deletedAt: schema.emails.deletedAt })
      .from(schema.emails)
      .where(and(eq(schema.emails.companyId, input.companyId), eq(schema.emails.to, to))!)
      .orderBy(schema.emails.createdAt);
    const live = history.filter((m) => !m.deletedAt);
    const reusable = live.find((m) => m.status === "draft" && !isDeliveryProblem(m as never));
    if (reusable) {
      await s.batchMemberships.update(member.id, { stage: "drafted", emailId: reusable.id, updatedAt: new Date() });
      last.outcome = "ok";
      await s.leadSources.update(attemptRow.id, { evidence: JSON.stringify({ attempts }) });
      return { emailId: reusable.id, created: false, outcome: "existing" as const, status: reusable.status };
    }
    const blocking = live.find((m) => ["queued", "sending", "sent", "unknown"].includes(m.status));
    if (blocking || history.some((m) => m.deletedAt)) {
      const why = blocking ? blocking.status : "deleted";
      await s.batchMemberships.update(member.id, { stage: "held", evidence: JSON.stringify({ reason: "existing_email", status: why }), updatedAt: new Date() });
      last.outcome = "failed";
      last.kind = "existing_email";
      last.note = why;
      await s.leadSources.update(attemptRow.id, { evidence: JSON.stringify({ attempts }) });
      return { emailId: blocking?.id ?? "", created: false, outcome: "skipped" as const, status: why };
    }
    const broken = live.find((m) => isDeliveryProblem(m as never));
    if (broken) {
      await s.batchMemberships.update(member.id, { stage: "held", evidence: JSON.stringify({ reason: "existing_email", status: "delivery_problem" }), updatedAt: new Date() });
      last.outcome = "failed";
      last.kind = "existing_email";
      last.note = "delivery_problem";
      await s.leadSources.update(attemptRow.id, { evidence: JSON.stringify({ attempts }) });
      return { emailId: broken.id, created: false, outcome: "needs_review" as const, status: broken.status };
    }
    const id = crypto.randomUUID();
    await s.emails.insert({
      id, companyId: input.companyId, campaignId: "", to,
      subject: input.subject, text: input.text, status: "draft", scheduledAt: null,
      signatureText: input.signatureText ?? "", signatureImageId: input.signatureImageId ?? "",
      subjectVariant: input.subjectVariant ?? 0,
      subjects: JSON.stringify(input.subjects ?? []),
      qualityScore: input.qualityScore ?? null,
      qualityReport: JSON.stringify(input.qualityReport ?? {}),
      personalization: input.personalization ?? input.salesStrategy ?? "",
      language: input.language ?? "", createdAt: new Date(),
    });
    await s.batchMemberships.update(member.id, { stage: "drafted", emailId: id, updatedAt: new Date() });
    // 同一事务里结算 draft token，避免「草稿写成功但 token 还挂着」被并发重放
    last.outcome = "ok";
    await s.leadSources.update(attemptRow.id, { evidence: JSON.stringify({ attempts }) });
    return { emailId: id, created: true };
  });
}

export type EvidenceReject = "unknown_country" | "country_mismatch" | "weak_name_or_domain" | "domain_mismatch" | "empty_summary";
export type EvidenceDecision = {
  rawCount: number;
  acceptedCount: number;
  rejectedCounts: Partial<Record<EvidenceReject | "raw_empty", number>>;
  reason: "ok" | "raw_empty" | EvidenceReject;
  candidates: { url: string; title: string; excerpt: string; decision: "accepted" | EvidenceReject }[];
};

export type BatchSearch = (input: {
  companyName: string;
  userId: string;
  customerId: string;
  country?: string;
  website?: string;
  /** 诊断回调：只给计数与候选摘要，不含 headers/key/prompt */
  onEvidenceDecision?: (d: EvidenceDecision) => void;
}) => Promise<{ summary: string; sources: string[] } | null>;

const nameTokens = (name: string) =>
  String(name || "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2);

/**
 * 生产默认搜索：**只走 Tavily**（`runAccountRequest` 的账号池与账本，显式 provider=tavily，无 fallback）。
 *
 * 证据判定（Codex 2026-11-30 第 1 条）：
 *   · 检索词绑定公司名 + 国家 + 已有官网（有官网时用 includeDomains 限定）；
 *   · 只收「域名里含公司名关键词」或「等于客户已有官网」的结果，同名/无关站不算客户证据；
 *   · 返回 `null` = 合法零结果；抛错 = 故障/未知（两者分开，调用方据此记 insufficient 还是 failed）。
 */
/** 国家别名：ISO2 + 中文名 + 英文名（未知国家返回空 → 不采信弱名称证据） */
export function countryAliases(country: string): string[] {
  const idx = regionIndex();
  const raw = String(country || "").replace(/https?:\/\/\S+/gi, " ").replace(/www\.\S+/gi, " ").trim();
  if (!raw) return [];
  const cleaned = raw
    .replace(/^(?:数据由.*?提供|数据来源[:：].*)$/i, "")
    .replace(/(?:数据由.*?提供|数据来源[:：].*)$/i, "")
    .replace(/[\s,，、;；]+$/g, "")
    .trim();
  const watermark = raw.split(/数据由|数据来源/)[0]!.trim();
  const candidates = [cleaned, cleaned.replace(/[（(].*?[)）]/g, "").trim(), watermark, raw];
  let iso = "";
  for (const c of candidates) {
    if (!c) continue;
    const hit = idx.byName.get(c.toLowerCase()) || idx.byName.get(c);
    if (hit) { iso = hit; break; }
  }
  const usVariants = new Set(["usa", "united states of america", "america", "the united states", "u.s.", "u.s.a."]);
  iso = iso || countryIso(cleaned) || (usVariants.has(cleaned.toLowerCase()) ? "US" : "");
  // countryIso 对任意两字母可能原样返回；必须确属 Intl 有效地区才采信
  if (!iso || !idx.names.has(iso.toUpperCase())) return [];
  const out = new Set<string>([iso.toLowerCase(), ...(idx.names.get(iso) ?? [])]);
  for (const [zh, m] of Object.entries(MARKETS)) {
    if (String(m.iso).toUpperCase() === iso.toUpperCase()) {
      out.add(zh.toLowerCase());
      out.add(String(m.en).toLowerCase());
    }
  }
  return [...out].filter(Boolean);
}

/** 通用国家名索引（Intl.DisplayNames 全 ISO-3166 代码，不依赖产品 MARKETS 的 39 国） */
let regionCache: { byName: Map<string, string>; names: Map<string, string[]> } | null = null;
function regionIndex() {
  if (regionCache) return regionCache;
  const en = new Intl.DisplayNames(["en"], { type: "region" });
  const zh = new Intl.DisplayNames(["zh"], { type: "region" });
  const byName = new Map<string, string>();
  const names = new Map<string, string[]>();
  const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const x of a) for (const y of a) {
    const code = x + y;
    if (code === "ZZ") continue;
    try {
      const e = en.of(code); const z = zh.of(code);
      if (!e || e === code) continue; // 无效代码返回 code 本身
      const list = new Set<string>([e.toLowerCase(), String(z || "")].filter(Boolean));
      names.set(code, [...list]);
      for (const n of list) byName.set(n.toLowerCase(), code);
      byName.set(code.toLowerCase(), code);
    } catch { /* 非法代码 */ }
  }
  regionCache = { byName, names };
  return regionCache;
}

const CJK = /[\u3400-\u9fff]/;
const tokenize = (v: string) => ` ${v.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, " ").trim()} `;

/** CJK 用包含；ASCII 先切词再比，避免 business 里的 us 命中 */
export function aliasHit(text: string, alias: string): boolean {
  if (!alias) return false;
  if (CJK.test(alias)) return text.toLowerCase().includes(alias.toLowerCase());
  return tokenize(text).includes(tokenize(alias));
}

export const countryMatches = (country: string, text: string) => countryAliases(country).some((a) => aliasHit(text, a));

export const defaultBatchSearch: BatchSearch = async (input) => {
  const tokens = nameTokens(input.companyName);
  const domain = input.website ? hostOf(input.website).replace(/^www\./, "") : "";
  const query = [input.companyName, input.country, "official website distributor"].filter(Boolean).join(" ");
  const def = providerOf("tavily");
  const unit = def?.unit ?? "request";
  let usd = def?.unitPriceUsd ?? 0;
  const rows = await runAccountRequest(
    "tavily",
    { operation: "批次背调", units: 1, unit, usd, paid: true, ttlMs: 90_000, tenantId: input.userId },
    (cand) => {
      // 账号自己的单价优先（额度组/独立账户可能不同）
      const cost = (cand as { unitCostUsd?: number }).unitCostUsd;
      if (typeof cost === "number") usd = cost;
      return tavilySearch({
        query,
        count: 5,
        includeDomains: domain ? [domain] : undefined,
        apiKey: (cand as { key?: string }).key,
      });
    },
  );
  const list = Array.isArray(rows) ? rows : [];
  /**
   * 证据采信（Codex 2026-11-30 第 4 条）：太松会把 Global Trading / International 这类通用词
   * 错认成别的公司。只认两种：
   *   ① 域名 == 客户已有官网（最强）；
   *   ② 域名里含**公司名里足够长的词**（≥5 字符）**且**结果正文/标题出现国家名。
   * 其余一律不算客户证据，宁可返回 null（empty）。
   */
  const generic = new Set(["global", "international", "trading", "group", "company", "limited", "supply", "supplies", "import", "export", "enterprises"]);
  const strong = tokens.filter((t) => t.length >= 5 && !generic.has(t));
  const aliases = countryAliases(input.country || "");
  const rejectedCounts: Partial<Record<EvidenceReject | "raw_empty", number>> = {};
  const decisions: EvidenceDecision["candidates"] = [];
  const accepted: typeof list = [];
  for (const r of list) {
    const host = hostOf(r.url).replace(/^www\./, "");
    const text = (r.title + " " + r.content).toLowerCase();
    let decision: "accepted" | EvidenceReject;
    if (!host) decision = "domain_mismatch";
    else if (domain && host === domain) decision = "accepted";
    else if (!aliases.length) decision = "unknown_country";
    else if (!countryMatches(input.country || "", text)) decision = "country_mismatch";
    else if (!strong.some((t) => host.includes(t))) decision = "weak_name_or_domain";
    else decision = "accepted";
    if (decision === "accepted") accepted.push(r);
    else rejectedCounts[decision] = (rejectedCounts[decision] ?? 0) + 1;
    if (decisions.length < 5) {
      decisions.push({ url: sanitizeUrl(r.url), title: String(r.title || "").slice(0, 150), excerpt: String(r.content || "").slice(0, 400), decision });
    }
  }
  const summary = accepted.map((r) => r.content).filter(Boolean).join(String.fromCharCode(10)).slice(0, 2000).trim();
  const reason: EvidenceDecision["reason"] = list.length === 0 ? "raw_empty" : accepted.length === 0 ? (Object.keys(rejectedCounts)[0] as EvidenceReject) : summary ? "ok" : "empty_summary";
  const diag: EvidenceDecision = { rawCount: list.length, acceptedCount: accepted.length, rejectedCounts, reason, candidates: decisions };
  input.onEvidenceDecision?.(diag);
  if (!accepted.length) return null;
  if (!summary) return null;
  return { summary, sources: accepted.map((r) => r.url).slice(0, 5) };
};

/** 诊断里的 URL：去掉 userinfo 与敏感 query/fragment，限长 */
function sanitizeUrl(raw: string): string {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.username = ""; u.password = "";
    const sensitive = /key|token|secret|auth|signature|password/i;
    for (const k of [...u.searchParams.keys()]) if (sensitive.test(k)) u.searchParams.delete(k);
    u.hash = "";
    return (u.origin + u.pathname + (u.search ? u.search : "")).slice(0, 1000);
  } catch { return ""; }
}

export type BatchDraftInput = {
  companyName: string; country: string; cutpoint: string; evidence: string;
  evidenceSources?: { channel: string; sourceUrl: string; excerpt: string }[];
  to: string;
};

export type BatchDeps = {
  search?: BatchSearch;
  /** 仅测试注入；生产默认走真实模型 */
  complete?: unknown;
  /** 生成侧诊断（脱敏分类），不改变 null 契约 */
  onDiagnostic?: (d: { code: string; detail?: string; issues?: string[] }) => void;
  draft?: (input: BatchDraftInput) => Promise<{
    subject: string; text: string; signatureText?: string; subjectVariant?: number; salesStrategy?: string; qualityScore?: number; language?: string;
    subjects?: string[]; qualityReport?: unknown; personalization?: string; customerEvidence?: unknown; signatureImageId?: string;
  } | null>;
};

export type BatchReceipt = {
  membershipId: string; customerId: string;
  outcome: "ok" | "insufficient" | "failed" | "held" | "cooling" | "draft_failed" | "existing" | "skipped" | "needs_review";
};

/** 诊断落库：先裁候选再序列化，保证 ≤6000 且始终是合法 JSON */
function boundedNote(diag: unknown, fallback: "ok" | "insufficient"): string {
  if (!diag) return fallback;
  let d = diag as EvidenceDecision;
  let json = JSON.stringify(d);
  while (json.length > 6000 && d.candidates.length) {
    d = { ...d, candidates: d.candidates.slice(0, Math.max(0, d.candidates.length - 1)) };
    json = JSON.stringify(d);
  }
  if (json.length > 6000) {
    json = JSON.stringify({ rawCount: d.rawCount, acceptedCount: d.acceptedCount, rejectedCounts: d.rejectedCounts, reason: d.reason, candidates: [] });
  }
  return json;
}

/**
 * 只背调一个成员（r52/r53）：供人工“批量背调”任务使用。
 *
 * 与 `runTavilyBatchOnce` 的区别：
 *   · 不 pick 整批、不生成草稿、不评分、不写信 —— 只做研究这一步；
 *   · 复用正式 `claimTavilyResearch` / `settleTavilyResearch`（冷却、次数、账本语义一致）；
 *   · 已有成功缓存或“不足”结论直接返回，不再消耗额度。
 */
export async function researchMemberOnce(
  t: Tenant,
  input: { userId: string; companyId: string; membershipId: string; now?: number; deps?: BatchDeps },
): Promise<{ outcome: "ok" | "cached" | "insufficient" | "cooling" | "held" | "failed"; note?: string; cooldownMs?: number }> {
  const now = input.now ?? Date.now();
  const m = await t.batchMemberships.get(input.membershipId);
  if (!m) return { outcome: "failed", note: "membership_not_found" };
  if (m.companyId !== input.companyId) return { outcome: "failed", note: "brand_mismatch" };
  if (m.stage === "researched" || m.stage === "drafted") return { outcome: "cached", note: "already_researched" };
  if (m.stage === "insufficient") return { outcome: "insufficient", note: "cached_insufficient" };
  if (m.stage === "held") return { outcome: "held", note: "cached_held" };

  const customer = await t.customers.get(m.customerId);
  if (!customer) return { outcome: "failed", note: "customer_not_found" };

  const rc = await claimTavilyResearch(t, { membershipId: m.id, phase: "research", now });
  if (!rc.ok) {
    return rc.reason === "cooling"
      ? { outcome: "cooling", note: "cooldown", cooldownMs: 30 * 60_000 }
      : { outcome: "held", note: rc.reason };
  }

  try {
    const search = input.deps?.search ?? defaultBatchSearch;
    let diag: unknown = null;
    const found = await search({
      companyName: customer.companyName, userId: input.userId, customerId: customer.id,
      country: customer.country, website: customer.website,
      onEvidenceDecision: (d) => { diag = d; },
    });
    if (!found || !found.summary.trim() || !found.sources.length) {
      const settled = await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, phase: "research", outcome: "insufficient", note: boundedNote(diag, "insufficient"), now });
      // fencing：token 已失效（别人结算过）时不得覆盖新结果
      if (!settled) return { outcome: "failed", note: "settle_conflict" };
      return { outcome: "insufficient", note: boundedNote(diag, "insufficient") };
    }
    const evidence = JSON.stringify({ summary: found.summary, sources: found.sources, fetchedAt: now });
    const ok = await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, phase: "research", outcome: "ok", evidence, note: boundedNote(diag, "ok"), now });
    return ok ? { outcome: "ok" } : { outcome: "failed", note: "settle_failed" };
  } catch (e) {
    await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, phase: "research", outcome: "failed", kind: "upstream", note: String((e as Error)?.message ?? e).slice(0, 160), now });
    return { outcome: "failed", note: "upstream_error" };
  }
}

export async function runTavilyBatchOnce(
  t: Tenant,
  input: { userId: string; companyId: string; batchId: string; deps?: BatchDeps; now?: number; limit?: number; afterId?: string },
): Promise<BatchReceipt[]> {
  const now = input.now ?? Date.now();
  const deps = input.deps ?? {};
  const members = await pickBatchMembers(t, { companyId: input.companyId, batchId: input.batchId, limit: input.limit ?? 50, afterId: input.afterId, now });
  const receipts: BatchReceipt[] = [];
  for (const m of members) {
    const customer = await t.customers.get(m.customerId);
    if (!customer) {
      receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: "failed" });
      continue;
    }
    let evidence = m.stage === "researched" ? m.evidence : "";
    // ① 研究阶段：只有 stage=new 才 claim；已有证据的直接进草稿，**不再消耗搜索机会**
    if (!evidence) {
      const rc = await claimTavilyResearch(t, { membershipId: m.id, phase: "research", now });
      if (!rc.ok) {
        receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: rc.reason === "exhausted" ? "held" : "cooling" });
        continue;
      }
      try {
        const search = deps.search ?? defaultBatchSearch;
        let diag: unknown = null;
        const found = await search({ companyName: customer.companyName, userId: input.userId, customerId: customer.id, country: customer.country, website: customer.website, onEvidenceDecision: (d) => { diag = d; } });
        if (!found || !found.summary.trim() || !found.sources.length) {
          await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, phase: "research", outcome: "insufficient", note: boundedNote(diag, "insufficient"), now });
          receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: "insufficient" });
          continue;
        }
        evidence = JSON.stringify({ summary: found.summary, sources: found.sources, fetchedAt: now });
        const ok = await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, phase: "research", outcome: "ok", evidence, note: boundedNote(diag, "ok"), now });
        if (!ok) { receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: "failed" }); continue; }
      } catch (e) {
        await settleTavilyResearch(t, { membershipId: m.id, token: rc.token, phase: "research", outcome: "failed", kind: "upstream", note: String((e as Error)?.message ?? e).slice(0, 160), now });
        receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: "failed" });
        continue;
      }
    }
    /**
     * 收件人只从**本批 emailCandidates** 里选（Codex 2026-11-30 第 2 条）：
     * 已有客户的原主邮箱可能不在本批名单里，不能沿用旧邮箱；候选全被排除 → held + 原因。
     */
    let candidates: string[] = [];
    try { candidates = JSON.parse(m.emailCandidates || "[]") as string[]; } catch { candidates = []; }
    const ranked = rankEmails(candidates);
    if (!ranked.length) {
      await t.batchMemberships.update(m.id, { stage: "held", evidence: JSON.stringify({ reason: "no_usable_candidate", candidates }), updatedAt: new Date(now) });
      receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: "needs_review" });
      continue;
    }
    const to = ranked[0]!;

    // ② 草稿阶段：独立 claim（独立冷却与上限），不会重复消耗研究次数
    const dc = await claimTavilyResearch(t, { membershipId: m.id, phase: "draft", now });
    if (!dc.ok) {
      receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: dc.reason === "exhausted" ? "held" : "cooling" });
      continue;
    }
    let made: Awaited<ReturnType<NonNullable<BatchDeps["draft"]>>> = null;
    let diag: { code?: string; detail?: string; issues?: string[] } | null = null as { code?: string; detail?: string; issues?: string[] } | null;
    try {
      const draftFn = deps.draft ?? (async (d: BatchDraftInput) => {
        const out = await generateBatchFirstTouch(
          { userId: input.userId, companyId: input.companyId, customerId: m.customerId, membershipId: m.id, to: d.to, cutpoint: d.cutpoint, evidence: d.evidence, evidenceSources: d.evidenceSources },
          { complete: deps.complete as never, onDiagnostic: (d: { code?: string; detail?: string; issues?: string[] }) => { diag = d; deps.onDiagnostic?.(d as { code: string }); } } as never,
        );
        if (!out) return null;
        return {
          subject: out.subject, text: out.text, signatureText: out.signatureText,
          subjectVariant: out.subjectVariant, salesStrategy: out.salesStrategy, qualityScore: out.qualityScore,
          subjects: out.subjects, qualityReport: out.qualityReport, personalization: out.personalization,
          customerEvidence: out.customerEvidence, signatureImageId: out.signatureImageId, language: out.language,
        };
      });
      // 证据拆成「摘要 + 可追溯来源」，生成侧按 evidenceSources 引用 URL，不再吞整段 JSON
      let evidenceSources: { channel: string; sourceUrl: string; excerpt: string }[] = [];
      try {
        const parsed = JSON.parse(evidence) as { summary?: string; sources?: string[] };
        evidenceSources = (parsed.sources ?? []).filter(Boolean).map((u) => ({ channel: "tavily", sourceUrl: u, excerpt: String(parsed.summary ?? "").slice(0, 200) }));
      } catch { /* 老数据没有结构化证据 */ }
      made = await draftFn({ companyName: customer.companyName, country: customer.country, cutpoint: m.cutpoint, evidence, evidenceSources, to });
    } catch (e) {
      await settleTavilyResearch(t, { membershipId: m.id, token: dc.token, phase: "draft", outcome: "failed", kind: "draft_threw", note: String((e as Error)?.message ?? e).slice(0, 160), now });
      receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: "draft_failed" });
      continue;
    }
    if (!made) {
      // 诊断透传：保存脱敏分类/问题，便于复核；不存正文、prompt 或 secret
      const seen = diag as { code?: string; detail?: string; issues?: string[] } | null;
      const note = seen
        ? JSON.stringify({ code: seen.code ?? "unknown", detail: String(seen.detail ?? "").slice(0, 120), issues: (seen.issues ?? []).slice(0, 6).map((x) => String(x).slice(0, 60)) }).slice(0, 400)
        : "draft_null：生成返回 null（未提供诊断）";
      await settleTavilyResearch(t, { membershipId: m.id, token: dc.token, phase: "draft", outcome: "failed", kind: "draft_null", note, now });
      receipts.push({ membershipId: m.id, customerId: m.customerId, outcome: "draft_failed" });
      continue;
    }
    const saved = await saveTavilyDraft(t, {
      userId: input.userId, companyId: input.companyId, batchId: input.batchId, membershipId: m.id,
      customerId: customer.id, token: dc.token, to, subject: made.subject, text: made.text, signatureText: made.signatureText,
      subjectVariant: made.subjectVariant, salesStrategy: made.salesStrategy, qualityScore: made.qualityScore, language: made.language,
      subjects: made.subjects, qualityReport: made.qualityReport, personalization: made.personalization,
      customerEvidence: made.customerEvidence, signatureImageId: made.signatureImageId,
    });
    receipts.push({
      membershipId: m.id, customerId: m.customerId,
      outcome: saved.outcome === "skipped" || saved.outcome === "needs_review" ? saved.outcome : "ok",
    } as BatchReceipt);
  }
  return receipts;
}
