/**
 * 12 步链路第 4 步的后半段：海关（ImportYeti）线索**入库即补官网域名**。
 *
 * 为什么单独一个文件：这一步的调用点是「采集结果入库」（`lib/actors/runs.ts` 的
 * `finalizeRun`），而那个文件 → `self-crawl.ts` → 又 import `finalizeRun`，直接引
 * `website-contact.ts`（它要 import self-crawl 拿爬虫）会绕成一个环。这里只依赖
 * schema / tenant 类型 / `lib/search` 的池化入口，是叶子模块，任何一个入口都能安全调用。
 *
 * 业务口径（2026-11-29 老板定的 12 步表，第 4 步）：
 *   海关提单里只有买家公司名，**没有 website**（0114 起全部没有）。没有域名，
 *   后面抓联系页、按域名找人、写个性化正文全都走不动。所以入库后的下一件事就是
 *   用**公开网页证据**（搜索结果正文里的官网/主页字段）按公司名反查官网。
 *   只填空，不覆盖已有官网；查不到就留空，绝不用搜索结果去猜域名
 *   （猜错一个域名，等于把后面所有动作都做到了别家公司头上）。
 *
 * ⚠️ 措辞更正（2026-11-29）：这里以前写「Tavily 公司知识库」，证据 `via` 也写成
 * `tavily-company-knowledge`。0121 把 `searchCompanyWebsite()` 换成真实普通网页搜索之后，
 * 「知识库」这个名字是错的 —— 实际机制是**网页搜索 + 只认公司官网结构的正文**。
 * 新写入统一用 `via: "web-evidence"`；历史行的 `tavily-company-knowledge` 不改不删，只做兼容展示。
 *
 * ⚠️ 花钱的三个约束（2026-11-29 复核后重做，全部持久化在数据库里）：
 *   1. **同一家同一时刻只能有一个付费调用**：`domain-fill:<customerId>` 行 + 唯一索引兜底，
 *      两个进程同时补同一家时只有一个拿到 `pending` 预占；
 *   2. **冷却 30 分钟 / 最多 3 次**（只数「真的发出去了」或「结果未知」的请求）：
 *      普通 tick、进程重启、换个入口都不会清零 —— 状态在 `lead_sources` 里，不在内存；
 *   3. **证据不足（unverified）不是「查无此司」**：它算一次已发请求，3 次用完落
 *      `domain-hold:<customerId>` **挂起待核查**，既不落 miss、也不再自动重试。
 *      只有**合法零结果**（`searchCompanyWebsite` 返回 null）才落 `tavily-miss:` 永久跳过。
 *
 * 崩溃恢复：预占后进程挂掉，那条 `pending` 记录会随时间变成「结果未知」——
 * 冷却期内不重放（避免重复扣费），冷却期后按「未知」计入 3 次上限继续走；
 * 所以既不立刻重放，也不会永久锁死。
 */
import { and, eq, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import { log } from "@/lib/logger";
import { companyWebsiteAvailable, CompanyWebsiteError, searchCompanyWebsite } from "@/lib/search";
import type { CompanyProfile } from "@/lib/search/tavily";
import type { Tenant, TenantRepos } from "@/lib/tenancy";

/** 一次最多补几家：按次计费，宁少不滥。 */
export const DOMAIN_FILL_BATCH = 10;
/** 同一家两次尝试之间的冷却：普通 tick 太密时不会反复撞同一家。 */
export const DOMAIN_FILL_COOLDOWN_MS = 30 * 60_000;
/** 最多几次「真的发出去 / 结果未知」的请求；用完挂起待核查。 */
export const DOMAIN_FILL_MAX_ATTEMPTS = 3;
/** 预占后超过这么久还没结算，按「结果未知」处理（进程崩溃 / 超时）。 */
export const DOMAIN_FILL_LEASE_MS = 10 * 60_000;

/** 查过但**合法零结果**（确实没有这家）→ 永久跳过。历史标记，必须继续认。 */
const DOMAIN_MISS = "tavily-miss:";
/** 证据不足/反复失败用尽 → 挂起待核查，不再自动重试。 */
const DOMAIN_HOLD = "domain-hold:";
/** 每家的尝试记录都落在这一行里（run_id 固定，靠唯一索引保证「一家一行」）。 */
const DOMAIN_ATTEMPT = "domain-fill:";

/** 一次尝试的结果。pending/unknown 都是「钱可能已经花了」。 */
type AttemptOutcome = "pending" | "found" | "miss" | "unverified" | "error" | "unknown" | "blocked";
type Attempt = { at: number; token: string; outcome: AttemptOutcome; kind?: string; note?: string };

/** 已经花掉一次机会的结果（blocked 不算：那是渠道级不可用，不是这家的问题）。 */
const CHARGED: AttemptOutcome[] = ["pending", "unverified", "error", "unknown"];

/**
 * 「按公司名反查官网」的唯一出口 —— **账号池接入点**。
 *
 * 语义约定（两条，缺一不可）：
 *   - 返回 `null` = **合法零结果**（确实没有这家）→ 可以落永久 miss，别再重复花钱；
 *   - 抛异常（`CompanyWebsiteError`）= 没问成：`unverified`（有结果但证据不足，已计费）、
 *     `rate_limit` / `quota` / `timeout` / `upstream` / `not_configured` / `auth` / `forbidden`
 *     —— **一律不落 miss**，按下面的次数/冷却规则重试或挂起。
 */
export type CompanyWebsiteLookup = (companyName: string) => Promise<CompanyProfile | null>;

/** 绑定租户的默认查询：tenantId 决定账号池能用哪些账户、账记在谁头上 */
export function lookupCompanyWebsite(t: Tenant): CompanyWebsiteLookup {
  return (companyName) => searchCompanyWebsite({ companyName, country: "US" }, { tenantId: t.userId, stepId: "补公司官网" });
}

/**
 * 补一批海关线索的官网域名，返回补到的家数。
 *
 * 调用点有两处（都是「入库之后」，与补邮箱车道无关）：
 *   ① `finalizeRun`：海关 run 刚把买家导进客户表 —— 正经的「入库即补」；
 *   ② `runCampaigns`：每个 tick 给每个租户补一批，兜住入库那一刻搜索抖动没补上的。
 */
export function fillCustomsWebsites(t: Tenant, lookup?: CompanyWebsiteLookup): Promise<number> {
  const ask = lookup ?? lookupCompanyWebsite(t);
  const running = inflight.get(t.userId);
  if (running) return running;
  const job = fillCustomsWebsiteBatch(t, ask).catch((e: unknown) => {
    log.error("fill customs websites failed", e);
    return 0;
  });
  inflight.set(t.userId, job);
  void job.finally(() => inflight.delete(t.userId)).catch(() => null);
  return job;
}

/** 进程内单飞只为省重复查询；**真正的互斥在数据库里**（`claimDomainFill`）。 */
const inflight = new Map<string, Promise<number>>();

/**
 * 跑一批（不做进程内单飞）。导出给「两个独立执行上下文」的用例直接调：
 * 它们模拟的是两个进程同时补同一家，进程内 Map 帮不上忙，只能靠数据库预占。
 */
export async function fillCustomsWebsiteBatch(t: Tenant, lookup: CompanyWebsiteLookup, now = Date.now()): Promise<number> {
  // 账户或环境变量任一有货就算可用（只看环境变量会把「在管理中心配了 Key」误判成没配置）
  if (!companyWebsiteAvailable()) return 0;
  const leads = schema.customers;
  const sources = schema.leadSources;
  /**
   * 先排除、再 limit 10 —— 顺序不能反。
   *
   * 旧写法「取最旧的 40 家 → 内存里过滤 → 取前 10」有三个洞：前 40 家都 miss 时第 41 家永远轮不到；
   * miss 只读最近 500 条会重复收费；现在还要再加一个更隐蔽的：**证据不足的前 10 家会一直占位**。
   * 所以冷却、挂起、已 miss、已有官网全部做进 SQL，剩下的才 limit 10。
   */
  const notMarked = (prefix: string) => sql`not exists (
    select 1 from ${sources}
    where ${sources.userId} = ${t.userId}
      and ${sources.customerId} = ${leads.id}
      and ${sources.sourceUrl} = ${prefix} || ${leads.id}
  )`;
  const cooling = sql`not exists (
    select 1 from ${sources}
    where ${sources.userId} = ${t.userId}
      and ${sources.customerId} = ${leads.id}
      and ${sources.runId} = ${DOMAIN_ATTEMPT} || ${leads.id}
      and ${sources.createdAt} > ${new Date(now - DOMAIN_FILL_COOLDOWN_MS)}
  )`;
  const pending = await t.customers.list({
    where: and(eq(leads.channel, "customs"), eq(leads.website, ""), notMarked(DOMAIN_MISS), notMarked(DOMAIN_HOLD), cooling),
    orderBy: leads.updatedAt,
    limit: DOMAIN_FILL_BATCH,
  });
  if (!pending.length) return 0;

  let filled = 0;
  for (const lead of pending) {
    /**
     * 数据库预占：两个进程同时补同一家时只有一个能拿到，另一个按「冷却中」跳过。
     * 这一步同时负责「次数用完 → 挂起」，见 `claimDomainFill`。
     */
    const claim = await claimDomainFill(t, lead.id, now);
    if (!claim.ok) {
      // exhausted 时 claim 已经落了挂起标记；其余（冷却/已结束/不存在）静默跳过
      if (claim.reason === "exhausted") log.warn("[customs] 补域名证据不足次数用尽，挂起待核查", { leadId: lead.id });
      continue;
    }
    let profile: Awaited<ReturnType<CompanyWebsiteLookup>> = null;
    try {
      profile = await lookup(lead.companyName);
    } catch (e) {
      const kind = e instanceof CompanyWebsiteError ? e.kind : "upstream";
      /**
       * 渠道级不可用（没配 / 额度 / 鉴权 / 无权限）：这一批**直接收工**，不要拿下一家再撞一次；
       * 也不能记成「这家查不到」。这类不算这家的一次机会（不是这家的错）。
       */
      if (kind === "not_configured" || kind === "quota" || kind === "auth" || kind === "forbidden") {
        await settleDomainFill(t, lead.id, claim.token, "blocked", { kind, note: String((e as Error)?.message ?? e).slice(0, 160) }, now);
        log.warn("[customs] 补域名渠道不可用，本批收工", { leadId: lead.id, kind });
        break;
      }
      /**
       * 单家失败：`unverified`（有结果但证据不足，钱已经花了）、限流、超时、上游 5xx。
       * 都是「没问成」，记一次已发请求；下次要等冷却，最多 3 次。
       */
      await settleDomainFill(t, lead.id, claim.token, kind === "unverified" ? "unverified" : "error", { kind, note: String((e as Error)?.message ?? e).slice(0, 160) }, now);
      log.warn("[customs] 补域名没问成，等冷却后重试", { leadId: lead.id, kind, message: String((e as Error)?.message ?? e).slice(0, 160) });
      continue;
    }
    if (!profile) {
      // 合法零结果：这才是「确认没有」，永久跳过
      await settleDomainFill(t, lead.id, claim.token, "miss", {}, now);
      await t.leadSources.insert({
        id: crypto.randomUUID(),
        customerId: lead.id,
        runId: `domain-miss-${crypto.randomUUID()}`,
        actorId: "tavily/web-evidence",
        channel: "customs",
        sourceUrl: `${DOMAIN_MISS}${lead.id}`,
        evidence: JSON.stringify({ via: "web-evidence", found: false }),
        fields: JSON.stringify([]),
        confidence: "low",
        tags: JSON.stringify(["未找到官网"]),
        createdAt: new Date(now),
      });
      continue;
    }
    // 只补空位：并发下别把别处刚填好的官网盖掉
    const updated = await t.customers.updateWhere(and(eq(leads.id, lead.id), eq(leads.website, ""))!, {
      website: profile.website,
      updatedAt: new Date(now),
    });
    await settleDomainFill(t, lead.id, claim.token, "found", {}, now);
    if (!updated) continue;
    filled++;
    await t.leadSources.insert({
      id: crypto.randomUUID(),
      customerId: lead.id,
      runId: `domain-found-${crypto.randomUUID()}`,
      actorId: "tavily/web-evidence",
      channel: "customs",
      sourceUrl: profile.sourceUrl,
      evidence: JSON.stringify({ via: "web-evidence", domain: profile.domain, name: profile.name, location: profile.location, linkedin: profile.linkedin }),
      fields: JSON.stringify(["website"]),
      confidence: "medium",
      tags: JSON.stringify(["网页证据补域名"]),
      createdAt: new Date(now),
    });
  }
  return filled;
}

export type DomainFillClaim =
  | { ok: true; token: string; used: number }
  | { ok: false; reason: "cooling" | "terminal" | "exhausted" | "no_lead" };

/**
 * 在数据库里预占一次补域名机会。
 *
 * 三件事必须在同一个事务里做完（顺序不能换）：
 *   ① 行锁 / 唯一索引 → 同一家同时只有一个执行上下文能进；
 *   ② 把过期的 `pending` 折叠成 `unknown`（崩溃恢复：不立刻重放，也不永久锁死）；
 *   ③ 判断冷却、次数上限、是否已结束（found/miss/hold）→ 需要时顺手落挂起标记。
 */
export async function claimDomainFill(t: Tenant, leadId: string, now = Date.now()): Promise<DomainFillClaim> {
  const runId = `${DOMAIN_ATTEMPT}${leadId}`;
  return t.atomic(async (s, tx) => {
    const [row] = await tx
      .select({ id: schema.leadSources.id, evidence: schema.leadSources.evidence })
      .from(schema.leadSources)
      .where(and(eq(schema.leadSources.customerId, leadId), eq(schema.leadSources.runId, runId))!)
      .for("update");
    const attempts = foldExpired(parseAttempts(row?.evidence), now);
    const state = attemptState(attempts, now);
    if (state.kind !== "ok") {
      if (state.kind === "exhausted") await holdDomainFill(s, leadId, state.used, now);
      return { ok: false, reason: state.kind };
    }
    const token = crypto.randomUUID();
    const next = [...attempts, { at: now, token, outcome: "pending" as const }];
    const evidence = JSON.stringify({ attempts: next });
    if (row) await s.leadSources.update(row.id, { evidence, createdAt: new Date(now) });
    else {
      /**
       * 两个进程同时插同一家：唯一索引 (user, customer, run_id, source_url) 只放一个过去。
       * 撞上说明别人刚预占了 —— 直接按「冷却中」返回，绝不再花一次钱。
       */
      try {
        await s.leadSources.insert({
          id: crypto.randomUUID(), customerId: leadId, runId, actorId: "", channel: "customs",
          sourceUrl: "", evidence, fields: "[]", confidence: "low", createdAt: new Date(now),
        });
      } catch {
        return { ok: false, reason: "cooling" as const };
      }
    }
    return { ok: true, token, used: attempts.filter((a) => CHARGED.includes(a.outcome)).length + 1 };
  });
}

/** 结算一次预占。token 对不上（被别人结算 / 已折叠成 unknown）就什么都不改。 */
export async function settleDomainFill(
  t: Tenant,
  leadId: string,
  token: string,
  outcome: AttemptOutcome,
  extra: { kind?: string; note?: string } = {},
  now = Date.now(),
) {
  const runId = `${DOMAIN_ATTEMPT}${leadId}`;
  await t.atomic(async (s, tx) => {
    const [row] = await tx
      .select({ id: schema.leadSources.id, evidence: schema.leadSources.evidence })
      .from(schema.leadSources)
      .where(and(eq(schema.leadSources.customerId, leadId), eq(schema.leadSources.runId, runId))!)
      .for("update");
    if (!row) return;
    const attempts = parseAttempts(row.evidence);
    const hit = attempts.find((a) => a.token === token);
    if (!hit) return;
    hit.outcome = outcome;
    hit.kind = extra.kind;
    hit.note = extra.note;
    // createdAt 记的是「最后一次尝试时间」，冷却就是按它算的
    await s.leadSources.update(row.id, { evidence: JSON.stringify({ attempts }), createdAt: new Date(now) });
    const used = attempts.filter((a) => CHARGED.includes(a.outcome)).length;
    if (used >= DOMAIN_FILL_MAX_ATTEMPTS && !attempts.some((a) => a.outcome === "found" || a.outcome === "miss")) {
      await holdDomainFill(s, leadId, used, now);
    }
  });
}

export type DomainFillState =
  | { kind: "ok"; used: number }
  | { kind: "cooling" }
  | { kind: "terminal" }
  | { kind: "exhausted"; used: number };

/** 纯函数：根据尝试记录判断「现在还能不能花这一次钱」。 */
export function attemptState(attempts: Attempt[], now = Date.now()): DomainFillState {
  if (attempts.some((a) => a.outcome === "found" || a.outcome === "miss")) return { kind: "terminal" };
  const used = attempts.filter((a) => CHARGED.includes(a.outcome)).length;
  if (used >= DOMAIN_FILL_MAX_ATTEMPTS) return { kind: "exhausted", used };
  const last = attempts.at(-1);
  if (last && now - last.at < DOMAIN_FILL_COOLDOWN_MS) return { kind: "cooling" };
  return { kind: "ok", used };
}

/** 预占后超过租约还没结算（进程崩了 / 超时）→ 折叠成「结果未知」，钱可能已经花了。 */
function foldExpired(attempts: Attempt[], now: number): Attempt[] {
  return attempts.map((a) => (a.outcome === "pending" && now - a.at >= DOMAIN_FILL_LEASE_MS ? { ...a, outcome: "unknown" as const, note: "结果未知（进程中断或超时）" } : a));
}

function parseAttempts(evidence: string | undefined): Attempt[] {
  try {
    const value = JSON.parse(evidence || "{}") as { attempts?: Attempt[] };
    return Array.isArray(value.attempts) ? value.attempts : [];
  } catch {
    return [];
  }
}

/** 挂起待核查：写一条标记行（幂等），之后 SQL 选候选时会排除它。 */
async function holdDomainFill(s: TenantRepos, leadId: string, used: number, now: number) {
  const sourceUrl = `${DOMAIN_HOLD}${leadId}`;
  const old = await s.leadSources.find(and(eq(schema.leadSources.customerId, leadId), eq(schema.leadSources.sourceUrl, sourceUrl))!);
  if (old) return;
  try {
    await s.leadSources.insert({
      id: crypto.randomUUID(), customerId: leadId, runId: `domain-hold-${crypto.randomUUID()}`, actorId: "tavily/web-evidence",
      channel: "customs", sourceUrl, evidence: JSON.stringify({ via: "web-evidence", held: true, used, reason: "unverified_exhausted" }),
      fields: "[]", confidence: "low", tags: JSON.stringify(["待核查", "官网证据不足"]), createdAt: new Date(now),
    });
  } catch {
    /* 并发下另一个执行上下文已经写过，等价于挂起成功 */
  }
}
