import { and, eq, desc, sql } from "drizzle-orm";
import { isTavilyOnly, needsBatch } from "./tavily-mode-guard";
import { tenant, schema, httpError, isInternalError } from "./tenancy";
import { crawlSite, robotsStoreFor, type CrawlItem } from "./actors/self-crawl";
import { planCall, executePlan, refreshActorRun } from "./actors/runs";
import { TERMINAL } from "./actors/provider";
import { isCompanySite, registrableDomain } from "./actors/leads";
import { publicUrlError } from "./actors/catalog";
import { countryLocation } from "./markets";
import { researchIdentityKey, type ResearchScope } from "./research";
import { CUSTOMER_RESEARCH_CAP_USD, CUSTOMER_RESEARCH_SEARCHES, type CustomerResearchReport, type ResearchOutcome, type ResearchStep } from "./customer-research-types";

const ACTOR = "apify/google-search-scraper";
const LEASE_MS = 4 * 60_000;
type Lead = typeof schema.customers.$inferSelect;
type SearchAttempt = { callId: string; runId: string; query: string; budgetUsd: number; consumed: boolean };
type State = {
  version: 1; key: string; revision: string; originalWebsite: string; verifiedWebsite: string; sourceRunId: string;
  phase: "crawl" | "search" | "poll" | "candidate" | "ready" | "complete";
  outcome: ResearchOutcome; reason: string; lease: string; busyUntil: number; reservedUsd: number;
  attempts: SearchAttempt[]; candidates: string[]; visited: string[]; ambiguous: boolean;
  searchSucceeded: boolean; searchErrors: number;
  sources: { url: string; title: string }[]; steps: ResearchStep[]; updatedAt: string; opportunity?: string;
  shortcut?: boolean;
};
export const customerResearchIO = { crawl: crawlSite, plan: planCall, execute: executePlan, refresh: refreshActorRun };
const obj = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return null; } };
const host = (s: string) => { try { return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase(); } catch { return ""; } };
const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const freeDomain = (domain: string) => /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|aol|icloud|qq|163|126|gmx|mail|protonmail|proton|yandex)\./.test(domain);
const inputKey = researchIdentityKey;
const stateRunId = (companyId: string) => `customer-research:v1:${companyId}`;
function step(s: State, action: string, result: string, url?: string) {
  s.steps.push({ at: new Date().toISOString(), action, result, ...(url ? { url } : {}) });
  s.steps = s.steps.slice(-40);
}
function fresh(lead: Lead, companyId: string): State {
  const revision = crypto.randomUUID();
  return { version: 1, key: inputKey(lead), revision, originalWebsite: lead.website, verifiedWebsite: "", sourceRunId: `customer-pages:${companyId}:${revision}`,
    phase: "crawl", outcome: "processing", reason: "准备读取官网", lease: "", busyUntil: 0, reservedUsd: 0,
    attempts: [], candidates: [], visited: [], ambiguous: false, searchSucceeded: false, searchErrors: 0, sources: [], steps: [], updatedAt: new Date().toISOString() };
}
function report(s: State): CustomerResearchReport {
  return { outcome: s.outcome, reason: s.reason, sources: s.sources, steps: s.steps, reservedUsd: s.reservedUsd,
    capUsd: CUSTOMER_RESEARCH_CAP_USD, actorRunIds: s.attempts.map(a => a.runId).filter(Boolean), checkedAt: s.updatedAt, ...(s.opportunity ? { opportunity: s.opportunity } : {}) };
}
async function locked<T>(userId: string, customerId: string, companyId: string, fn: (state: State, lead: Lead) => Promise<T> | T) {
  return tenant(userId).atomic(async (t, tx) => {
    await tx.execute(sql`select id from customers where id=${customerId} and user_id=${userId} for update`);
    const lead = await t.customers.get(customerId);
    if (!lead || !(await t.companies.get(companyId))) throw httpError(404, "客户或品牌不存在");
    const link = await t.customerCompanyLinks.find(and(eq(schema.customerCompanyLinks.customerId, customerId), eq(schema.customerCompanyLinks.companyId, companyId))!);
    if (!link) throw httpError(409, "客户不在当前品牌中，请刷新后重选");
    const row = await t.leadSources.find(and(eq(schema.leadSources.customerId, customerId), eq(schema.leadSources.runId, stateRunId(companyId)))!);
    const stored = row ? obj(parse(row.evidence)) as unknown as State : null;
    const state = stored?.version === 1 ? stored : fresh(lead, companyId);
    const result = await fn(state, lead);
    state.updatedAt = new Date().toISOString();
    const evidence = JSON.stringify(state);
    if (row) await t.leadSources.update(row.id, { evidence, createdAt: new Date() });
    else await t.leadSources.insert({ id: crypto.randomUUID(), customerId, runId: stateRunId(companyId), actorId: "manual/website-apify-research", channel: "manual_research",
      sourceUrl: "", evidence, fields: "[]", confidence: "medium", createdAt: new Date() });
    return result;
  });
}

/** 搜索命中不等于身份一致：候选官网须有公司名称及国家/邮箱/电话的交叉依据。 */
export function websiteIdentity(lead: Pick<Lead, "companyName" | "country" | "email" | "phone">, pages: CrawlItem[], suppliedWebsite: boolean) {
  const text = pages.map(p => `${p.metadata.title}\n${p.text}`).join("\n");
  const corpus = normalize(text);
  const common = new Set(["co", "company", "ltd", "limited", "inc", "llc", "corp", "corporation", "group", "international", "trading", "supply", "supplies", "products", "the", "and"]);
  const words = normalize(lead.companyName).split(" ").filter(w => w.length >= 3 && !common.has(w));
  const name = words.length > 0 && words.filter(w => (` ${corpus} `).includes(` ${w} `)).length / words.length >= 0.8;
  const email = lead.email.trim().toLowerCase();
  const directEmail = Boolean(email) && pages.some(p => p.emails?.some(e => e.toLowerCase() === email));
  const domain = registrableDomain(email.split("@")[1] || "");
  const free = freeDomain(domain);
  const sameDomain = Boolean(domain && !free) && pages.some(p => registrableDomain(host(p.url)) === domain);
  const phone = lead.phone.replace(/\D/g, "");
  const samePhone = phone.length >= 8 && pages.some(p => `${p.phone} ${p.text}`.replace(/\D/g, "").includes(phone));
  const country = normalize(countryLocation(lead.country));
  const aliases = country === "united states" ? ["united states", "usa", "u s a"] : country === "united kingdom" ? ["united kingdom", "uk"] : [country];
  const sameCountry = aliases.some(c => c.length > 1 && (` ${corpus} `).includes(` ${c} `));
  // 仅同名同国仍可能有多家公司；候选地址还需要邮箱域名或电话这一层独立对应。
  const ok = directEmail || name && (suppliedWebsite || sameDomain || samePhone);
  return { ok, reason: directEmail ? "网页公开邮箱与客户记录一致" : ok ? `公司名称与${sameDomain ? "邮箱域名" : samePhone ? "电话" : sameCountry ? "国家" : "已填官网"}对应` : "网页身份依据不足，不能确认是这家公司" };
}

/** 网页可用作证据不等于它就是官网，行业文章和目录不得填进官网字段。 */
function officialWebsite(lead: Lead, pages: CrawlItem[], supplied: boolean) {
  const first = pages[0];
  if (!first || !isCompanySite(host(first.url))) return "";
  const site = registrableDomain(host(first.url));
  const mail = registrableDomain(lead.email.split("@")[1] || "");
  const domainMatches = Boolean(mail && !freeDomain(mail) && mail === site);
  const generic = /^(company|limited|ltd|inc|group|trading|international|supply|supplies|products)$/;
  const brandWords = normalize(lead.companyName).split(" ").filter(w => w.length >= 4 && !generic.test(w));
  const title = normalize(first.metadata.title);
  const branded = brandWords.some(w => site.split(".")[0].includes(w) && title.includes(w));
  const path = new URL(first.url).pathname;
  const companyPage = path === "/" || /^\/(?:about|contact|products?)(?:[-/]|$)/i.test(path);
  return supplied || domainMatches || branded && companyPage ? new URL(first.url).origin : "";
}

export function searchCandidateUrls(rows: unknown[], lead: Pick<Lead, "companyName" | "email">) {
  const hits: { url: string; score: number }[] = [];
  const domain = registrableDomain(lead.email.split("@")[1] || "");
  for (const raw of rows) {
    const r = obj(raw);
    for (const item of Array.isArray(r.organicResults) ? r.organicResults : []) {
      const hit = obj(item); const url = String(hit.url || "");
      if (!url || publicUrlError(url) || /\.(?:pdf|jpg|png|zip)(?:[?#]|$)/i.test(url)) continue;
      const text = normalize(`${hit.title || ""} ${hit.description || ""}`);
      const nameWords = normalize(lead.companyName).split(" ").filter(w => w.length >= 3);
      const score = nameWords.filter(w => text.includes(w)).length + (domain && registrableDomain(host(url)) === domain ? 10 : 0) + (isCompanySite(host(url)) ? 1 : 0);
      hits.push({ url, score });
    }
  }
  return [...new Set(hits.sort((a, b) => b.score - a.score).map(h => h.url))].slice(0, 8);
}

async function savePages(userId: string, customerId: string, companyId: string, token: string, s: State, pages: CrawlItem[], site: string) {
  const t = tenant(userId);
  await t.atomic(async (txRepo, tx) => {
    await tx.execute(sql`select id from customers where id=${customerId} and user_id=${userId} for update`);
    const row = await txRepo.leadSources.find(and(eq(schema.leadSources.customerId, customerId), eq(schema.leadSources.runId, stateRunId(companyId)))!);
    const current = row ? obj(parse(row.evidence)) as unknown as State : null;
    if (current?.lease !== token) throw httpError(409, "背调已由另一次请求接管，请刷新查看结果");
    const currentLead = await txRepo.customers.get(customerId);
    if (!currentLead || inputKey(currentLead) !== s.key || currentLead.website !== s.originalWebsite && currentLead.website !== s.verifiedWebsite) throw httpError(409, "读取期间客户资料已变化，请重新核对");
    for (const page of pages) await txRepo.leadSources.insert({ id: crypto.randomUUID(), customerId, runId: s.sourceRunId,
      actorId: "self/website-crawler", channel: "content", sourceUrl: page.url, evidence: JSON.stringify({ ...page, text: page.text.slice(0, 24000), identityChecked: true, fetchedAt: new Date().toISOString() }),
      fields: JSON.stringify(["business"]), confidence: "medium", createdAt: new Date() });
    if (site) {
      const lead = await txRepo.customers.get(customerId);
      if (lead && !lead.website.trim()) await txRepo.customers.update(customerId, { website: site, updatedAt: new Date() });
    }
  });
}

export type PreparedResearch = { status: "pending" | "ready" | "terminal"; report: CustomerResearchReport; scope?: ResearchScope; token?: string };
export async function prepareCustomerResearch(userId: string, customerId: string, companyId: string): Promise<PreparedResearch> {
  // Task5：专用批次成员不得进入普通背调/补邮箱
  if (await isTavilyOnly(tenant(userId) as never, customerId, companyId)) throw needsBatch();
  const token = crypto.randomUUID();
  const claim = await locked(userId, customerId, companyId, (s, lead) => {
    if (s.lease && s.busyUntil > Date.now()) return { busy: true as const, state: structuredClone(s), lead };
    if (s.shortcut) {
      const next = fresh(lead, companyId);
      Object.assign(s, next, { attempts: s.attempts, reservedUsd: s.reservedUsd, shortcut: false });
    }
    if (s.key !== inputKey(lead) || lead.website !== s.originalWebsite && lead.website !== s.verifiedWebsite) {
      if (s.phase === "poll") { s.outcome = "needs_review"; s.reason = "补查期间客户资料已变化，请先核对平台运行与客户身份"; s.phase = "complete"; }
      else {
        const next = fresh(lead, companyId);
        Object.assign(s, next, { attempts: s.attempts, reservedUsd: s.reservedUsd });
        step(s, "资料变更", "重新核对网页，已使用的搜索机会和预算仍保留");
      }
    }
    s.lease = token; s.busyUntil = Date.now() + LEASE_MS;
    return { busy: false as const, state: structuredClone(s), lead };
  });
  if (claim.busy) return { status: "pending", report: { ...report(claim.state), reason: "这家公司正在处理中，稍后继续查看" } };
  const s = claim.state; const lead = claim.lead;
  const finish = async (keepLease = false): Promise<PreparedResearch> => {
    s.updatedAt = new Date().toISOString();
    if (!keepLease) { s.lease = ""; s.busyUntil = 0; }
    await locked(userId, customerId, companyId, current => { if (current.lease === token) Object.assign(current, s); });
    return { status: s.phase === "ready" ? "ready" : s.phase === "complete" ? "terminal" : "pending", report: report(s),
      ...(s.phase === "ready" ? { scope: { runId: s.sourceRunId, website: s.verifiedWebsite, customerKey: s.key, inputWebsite: s.originalWebsite }, token } : {}) };
  };
  const terminal = (outcome: ResearchOutcome, reason: string) => { s.phase = "complete"; s.outcome = outcome; s.reason = reason; };
  try {
    if (s.phase === "ready") return finish(true);
    if (s.phase === "complete") return finish();
    if (s.phase === "crawl" || s.phase === "candidate") {
      const supplied = s.phase === "crawl";
      const rawUrl = supplied ? lead.website.trim() : s.candidates.shift() || "";
      const url = rawUrl && !/^https?:\/\//i.test(rawUrl) ? `https://${rawUrl}` : rawUrl;
      if (url && !s.visited.includes(url) && s.visited.length < 5) {
        s.visited.push(url);
        const result = await customerResearchIO.crawl(url, robotsStoreFor(userId));
        if (result.ok) {
          const identity = websiteIdentity(lead, result.items, supplied);
          step(s, supplied ? "自建抓取官网" : "核对搜索候选", identity.reason, url);
          if (identity.ok) {
            s.verifiedWebsite = officialWebsite(lead, result.items, supplied);
            s.sources = result.items.map(p => ({ url: p.url, title: p.metadata.title || p.url }));
            await savePages(userId, customerId, companyId, token, s, result.items, s.verifiedWebsite);
            s.phase = "ready"; s.outcome = "verified"; s.reason = "已读取并核对经营资料，准备沿用现有评分和写信流程";
            return finish(true);
          }
          s.ambiguous = true;
        } else step(s, supplied ? "自建抓取官网" : "读取搜索候选", result.reason || result.code, url);
      } else if (supplied && !url) step(s, "检查官网", "客户没有官网，转入按公司名定向补查");
      if (!supplied && s.candidates.length && s.visited.length < 5) { s.reason = "继续读取其他候选页面"; return finish(); }
      s.phase = "search";
    }
    if (s.phase === "poll") {
      const attempt = s.attempts.at(-1)!;
      if (!attempt.runId) {
        const rows = await tenant(userId).actorRuns.list({ where: eq(schema.actorRuns.callId, attempt.callId), orderBy: desc(schema.actorRuns.createdAt), limit: 1 });
        attempt.runId = rows[0]?.id || "";
        if (!attempt.runId) { terminal("needs_review", "搜索启动结果未确认，已保留预算，未自动重开；请核对采集记录"); return finish(); }
      }
      const refreshed = await customerResearchIO.refresh(userId, attempt.runId, 0);
      if (!refreshed) { terminal("needs_review", "找不到已启动的搜索记录，请核对后再处理"); return finish(); }
      const run = refreshed.row;
      if (["LOST", "STARTING"].includes(run.status) && !run.providerRunId) { terminal("needs_review", "平台是否已启动不明确，已保留预算，未重复发起搜索"); return finish(); }
      if (!TERMINAL.has(run.status) && run.status !== "START_FAILED") {
        if (Date.now() - new Date(run.createdAt).getTime() > 15 * 60_000) {
          terminal("needs_review", "平台运行超过 15 分钟仍未完成，预算与原运行已保留，请核对平台结果；未自动重开"); return finish();
        }
        s.reason = "Apify 补查正在运行，稍后继续读取同一个运行，不会重复启动"; return finish();
      }
      if (run.providerRunId && !run.imported) { s.reason = "正在保存平台搜索结果，稍后继续查看"; return finish(); }
      attempt.consumed = true;
      if (run.status === "SUCCEEDED") s.searchSucceeded = true;
      else s.searchErrors = (s.searchErrors || 0) + 1;
      const raw = parse(run.rawSample);
      s.candidates = searchCandidateUrls(Array.isArray(raw) ? raw : [], lead).filter(u => !s.visited.includes(u)).slice(0, 2);
      step(s, "Apify 定向补查", s.candidates.length ? `找到 ${s.candidates.length} 个待核对页面；搜索摘要不当成背调证据` : run.status === "SUCCEEDED" ? "没有可核对的页面" : "搜索未成功，未取得可核对资料");
      s.phase = s.candidates.length && s.visited.length < 5 ? "candidate" : "search";
      s.reason = s.phase === "candidate" ? "已找到候选页面，准备自建抓取并核对身份" : "本轮没有可靠资料，检查剩余搜索机会";
      return finish();
    }
    if (s.phase === "search") {
      if (!lead.companyName.trim()) terminal("needs_review", "缺少公司名，不能准确发起公司定向搜索");
      else if (s.attempts.length >= CUSTOMER_RESEARCH_SEARCHES || s.reservedUsd >= CUSTOMER_RESEARCH_CAP_USD || s.visited.length >= 5) {
        const allSearchFailed = s.searchErrors > 0 && !s.searchSucceeded;
        terminal(s.ambiguous ? "needs_review" : allSearchFailed ? "failed" : "no_evidence", s.ambiguous ? "补查已达到上限，网页身份仍有歧义，请人工核对；未强行写信" : allSearchFailed ? "限定次数内的补查均未成功，请核对服务状态；不能据此认定公司没有资料" : "已完成限定次数的官网读取与公司名补查，仍无可靠经营资料；未强行写信");
      } else {
        const round = s.attempts.length;
        const name = lead.companyName.replace(/[\r\n"<>]/g, " ").trim().slice(0, 200);
        const detail = round ? [lead.email || lead.phone, "company products contact"].filter(Boolean).join(" ") : "official website products";
        const query = `"${name}" ${countryLocation(lead.country)} ${detail}`.replace(/[\r\n\t]+/g, " ").trim();
        const plan = await customerResearchIO.plan(userId, { actorId: ACTOR, channel: "search", input: { queries: query, maxPagesPerQuery: 1, mobileResults: false }, budgetUsd: Math.min(0.5, CUSTOMER_RESEARCH_CAP_USD - s.reservedUsd) });
        if (!plan.ok) {
          const reuse = String(plan.data?.reuseRunId || "");
          if (reuse) {
            s.attempts.push({ callId: "", runId: reuse, query, budgetUsd: 0, consumed: false }); s.phase = "poll"; s.reason = "复用已有同参数搜索结果，不重复付费";
          } else terminal("needs_review", `本次补查未启动：${plan.error}`);
        } else if (plan.data.actorId.toLowerCase() !== ACTOR || plan.data.budgetUsd + s.reservedUsd > CUSTOMER_RESEARCH_CAP_USD + 1e-9 || !(plan.data.budgetUsd > 0)) {
          terminal("needs_review", "搜索计划超出本公司预算或不是指定搜索服务，未启动");
        } else {
          const attempt: SearchAttempt = { callId: `customer-search:${companyId}:${customerId}:${crypto.randomUUID()}`, runId: "", query, budgetUsd: plan.data.budgetUsd, consumed: false };
          s.attempts.push(attempt); s.reservedUsd += attempt.budgetUsd; s.phase = "poll";
          step(s, "预占搜索预算", `第 ${s.attempts.length} 轮，仅查询本公司；本次上限 $${attempt.budgetUsd.toFixed(2)}`);
          // 先持久化预占和 callId，进程中断、响应丢失时不得重新消费同一轮机会。
          await locked(userId, customerId, companyId, current => { if (current.lease !== token) throw httpError(409, "背调已被其他请求接管"); Object.assign(current, s); });
          const started = await customerResearchIO.execute(userId, { ...plan.data, params: null }, { origin: "manual", callId: attempt.callId, waitSecs: 0, researchCustomerId: customerId });
          attempt.runId = started.ok ? started.data.runId : String(started.data?.runId || "");
          if (!started.ok && !attempt.runId) terminal("needs_review", `补查未能确认启动：${started.error}；已保留本轮机会，请核对采集记录`);
          else s.reason = "已启动 Apify 公司名补查，等待同一运行的结果";
        }
      }
    }
    return finish();
  } catch (e) {
    const uncertainSearch = s.phase === "poll" && s.reservedUsd > 0;
    terminal(uncertainSearch ? "needs_review" : "failed", isInternalError(e) ? "背调记录暂时无法保存，请稍后核对" : uncertainSearch ? "搜索是否已启动或结果是否已保存尚不明确，预算已保留；请核对采集记录，不会自动重开" : "本次网页读取或搜索处理未完成，请稍后核对记录；不会自动重开付费搜索");
    step(s, "处理异常", s.reason);
    return finish();
  }
}

/** 无需付费的提前跳过也留下可恢复回执，不覆盖正在运行的另一请求。 */
export async function recordCustomerResearchSkip(userId: string, customerId: string, companyId: string, outcome: ResearchOutcome, reason: string) {
  return locked(userId, customerId, companyId, s => {
    if (!s.lease || s.busyUntil <= Date.now()) {
      s.phase = "complete"; s.shortcut = true; s.outcome = outcome; s.reason = reason; s.lease = ""; s.busyUntil = 0; s.updatedAt = new Date().toISOString();
      if (s.steps.at(-1)?.result !== reason) step(s, "提前核对", reason);
    }
    return { ...report(s), reason };
  });
}

/** 写信也持有同一公司租约，避免多标签页并发重复调用模型；事实与回执持久化。 */
export async function finishCustomerResearch(userId: string, customerId: string, companyId: string, token: string,
  outcome: ResearchOutcome, reason: string, opportunity?: string) {
  return locked(userId, customerId, companyId, s => {
    if (s.lease === token) {
      s.phase = "ready"; s.outcome = outcome; s.reason = reason; s.lease = ""; s.busyUntil = 0;
      s.updatedAt = new Date().toISOString();
      s.opportunity = opportunity || ""; step(s, "背调与起草回执", reason);
    }
    return report(s);
  });
}
