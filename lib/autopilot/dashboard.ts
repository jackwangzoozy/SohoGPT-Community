import { campaignMailStage, isPendingApproval } from "../email-workflow";
import { emailContactView } from "../email-contact-review";
import { campaignCreditsToday } from "./draft-accounting";
import { campaignStats } from "./campaign-stats";
import { summarizeCampaignOutcome } from "./review-outcome";
import { campaignReviewSample, isCampaignDeliveryAccepted, summarizeCampaignReview } from "./review-funnel";
import { normalizeEmail } from "@/lib/email-kind";
import { buyerContactReview } from "@/lib/buyer-contact-candidates";
import { isDemoFeedBrand, demofeedBuyerResearch, demofeedV7ResearchBlock } from "@/lib/demofeed-v7";
import { effectiveProduct } from "@/lib/product-lines";
import { persistedOfficialBuyerEvidence } from "@/lib/research";
import { degradeText } from "./degrade";
/** 单个托管任务的详情：统计、线索资格、轮次、待确认草稿、积分。 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";
import {
  CREDIT_PER_LEAD,
  PAUSE_TEXT,
  endText,
  jsonStringList,
  normalizePace,
  resolveAutonomy,
  resolveBudget,
  resolveEndCode,
  spendableCredits,
  type PauseReason,
} from "./budget";
import { resolveUserTimezone, startOfZonedDay } from "./send-time";
import { citiesFor, parseCityPlan, roundsFor } from "./city-plan";
import { countryIso } from "@/lib/markets";
import { expandTerms } from "@/lib/lead-fit";
import { splitCustomerNotes } from "@/lib/research-report";
import { endEvents } from "./end-reason";
import { writingLessons } from "@/lib/writing-lessons";
import { UNWRITTEN_LABEL, unwrittenReason } from "./unwritten";
import { readContactHolds } from "./contact-search-state";
import { subjectVariantStats } from "@/lib/subject-stats";

const MODE_LABEL: Record<string, string> = {
  reserve: "保留余额",
  keep_balance: "保留余额",
  fixed: "固定预算",
  fixed_credits: "固定预算",
  goal: "合格目标",
  qualified_leads: "合格目标",
};

const LEVEL_LABEL: Record<string, string> = {
  research: "只背调",
  draft: "只生成草稿",
  send: "全托管",
};

type UsageRow = { channel: string; actorId: string; status: string; actualUsd: number | null; budgetUsd: number; itemCount: number };

/**
 * 采集器对账：每个渠道跑了几次、拿回多少条、平台回报实际花了多少钱。
 * 实际花费未知（还在跑或平台没回报）的单独计数，不拿预算上限冒充实际。
 */
export function summarizeCollectorUsage(rows: UsageRow[]) {
  const by = new Map<string, { channel: string; runs: number; items: number; actualUsd: number; unknown: number; actors: string[] }>();
  for (const row of rows) {
    const key = row.channel || "custom";
    const cur = by.get(key) ?? { channel: key, runs: 0, items: 0, actualUsd: 0, unknown: 0, actors: [] };
    cur.runs++;
    cur.items += row.itemCount || 0;
    if (row.actualUsd == null) cur.unknown++;
    else cur.actualUsd += row.actualUsd;
    if (!cur.actors.includes(row.actorId)) cur.actors.push(row.actorId);
    by.set(key, cur);
  }
  const channels = [...by.values()]
    .map((c) => ({ ...c, actualUsd: Math.round(c.actualUsd * 1000) / 1000 }))
    .sort((a, b) => b.actualUsd - a.actualUsd);
  const totalUsd = Math.round(channels.reduce((n, c) => n + c.actualUsd, 0) * 1000) / 1000;
  return { channels, totalUsd, runs: rows.length, unknown: channels.reduce((n, c) => n + c.unknown, 0) };
}

export async function buildCampaignDetail(t: TenantRepos, id: string) {
  const c = await t.campaigns.get(id);
  if (!c) return null;
  const user = await t.me();
  const company = c.companyId ? await t.companies.get(c.companyId) : null;
  const isDemoFeed = !!company && isDemoFeedBrand(company);
  const productScope = effectiveProduct(c.product, company?.product);
  const zone = resolveUserTimezone(user?.timezone);
  const day = startOfZonedDay(new Date(), zone);
  const budget = resolveBudget(c);
  const autonomy = resolveAutonomy(c);
  const events = await t.campaignEvents.list({
    where: eq(schema.campaignEvents.campaignId, id),
    orderBy: desc(schema.campaignEvents.seq),
    limit: 400,
  });
  const creditsToday = await campaignCreditsToday(t, id, new Date(), zone);
  const units = await t.campaignUnits.list({ where: eq(schema.campaignUnits.campaignId, id) });
  const jobs = await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, id) });
  const runEvents = await t.campaignEvents.list({ where: and(
    eq(schema.campaignEvents.campaignId, id),
    inArray(schema.campaignEvents.type, ["prospect_started", "contact_lookup_started", "person_lookup_started"]),
  )! });
  const actorIds = [...new Set(runEvents.flatMap(event => {
    try { const runId = JSON.parse(event.payload)?.runId; return typeof runId === "string" && runId ? [runId] : []; }
    catch { return []; }
  }))];
  // A date and an "autopilot" origin cannot tell two overlapping campaigns apart.
  const usageRows = actorIds.length ? await t.actorRuns.list({ where: inArray(schema.actorRuns.id, actorIds) }) : [];
  const collectors = summarizeCollectorUsage(usageRows);
  // 只取这个任务自己的客户。以前取整个账号前 300 个客户，统计会混进别的任务和手动加的客户。
  const customerIds = [...new Set(jobs.map((j) => j.customerId))];
  const customers = customerIds.length ? await t.customers.list({ where: inArray(schema.customers.id, customerIds) }) : [];
  const unitOf = new Map(units.map((u) => [u.id, u]));
  const byId = new Map(customers.map((row) => [row.id, row]));
  const assessmentIds = jobs.map(j => j.assessmentId).filter((id): id is string => Boolean(id));
  const assessments = new Map((assessmentIds.length ? await t.leadAssessments.list({ where: inArray(schema.leadAssessments.id, assessmentIds) }) : []).map(a => [a.id, a]));
  const leads = jobs.map((job) => {
    const lead = byId.get(job.customerId);
    const state = job.qualified === true ? "合格" : job.qualified === false ? "不合格" : "背调中";
    return {
      id: job.customerId,
      companyName: lead?.companyName || "",
      email: lead?.email || "",
      /** 邮箱来源可信度 + 人工确认时间：待确认页据此提示「网页搜到的，确认后继续」 */
      emailConfidence: lead?.emailConfidence || "",
      /** 邮箱是谁给的（hunter / tavily / website）：待确认页据此写「本次由 Tavily 网页兜底」 */
      emailProvider: lead?.emailProvider || "",
      emailConfirmedAt: lead?.emailConfirmedAt ? lead.emailConfirmedAt.toISOString() : "",
      /** 0130：待确认页要拿它比对「信里称呼的人」和「这个收件箱」对不对得上 */
      contactName: lead?.contactName || "",
      country: lead?.country || "",
      state,
      low: job.qualified === false && job.reason.startsWith("低分"),
      assessmentId: job.assessmentId,
      assessmentContext: job.assessmentId ? assessments.get(job.assessmentId) ? { product: assessments.get(job.assessmentId)!.product, threshold: assessments.get(job.assessmentId)!.threshold, at: assessments.get(job.assessmentId)!.createdAt.toISOString() } : null : null,
      score: job.score,
      reason: job.reason,
      status: job.status,
      emailId: job.emailId,
      jobError: job.error || "",
      writeRevision: job.writeRevision,
      writeStartedAt: job.writeStartedAt?.toISOString() || "",
      updatedAt: (lead?.updatedAt ?? c.createdAt).toISOString(),
      /** 进入这个任务的时间：详情页按它排序，新找到的排最上面 */
      foundAt: job.createdAt.toISOString(),
      website: lead?.website || "",
      buyerType: unitOf.get(job.unitId)?.buyerType || "",
      report: job.assessmentId && assessments.has(job.assessmentId)
        ? assessmentReport(assessments.get(job.assessmentId)!)
        : "历史任务快照（证据版本未留存；以下为现有客户资料）\n\n" + splitCustomerNotes(lead?.notes || "").report.slice(0, 8000),
      replyIntent: lead?.replyIntent || "",
    };
  });
  const emailIds = jobs.map((j) => j.emailId).filter(Boolean);
  const mails = emailIds.length
    ? await t.emails.list({ where: inArray(schema.emails.id, emailIds) })
    : [];
  const mailOf = new Map(mails.map((m) => [m.id, m]));
  // Keep historical first attempts even after a replacement draft or archived bounce.
  const campaignMails = await t.emails.list({ where: and(eq(schema.emails.campaignId, id), eq(schema.emails.from, ""), eq(schema.emails.followUpN, 0))! });
  const firstIds = campaignMails.map(m => m.id);
  const campaignReplies = firstIds.length ? await t.emails.list({ where: and(
    inArray(schema.emails.parentId, firstIds), eq(schema.emails.status, "received"),
  )! }) : [];
  const outcome = summarizeCampaignOutcome(campaignMails, campaignReplies);
  const firstAddresses = new Set<string>();
  const repliesByParent = new Map<string, typeof campaignReplies>();
  for (const r of campaignReplies) {
    const group = repliesByParent.get(r.parentId) ?? [];
    group.push(r);
    repliesByParent.set(r.parentId, group);
  }
  const cohort = [...campaignMails].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
    .filter(m => {
      const address = normalizeEmail(m.to);
      if (!address || firstAddresses.has(address) || !isCampaignDeliveryAccepted(m.status, m.messageId, m.deliveryHistory)) return false;
      firstAddresses.add(address);
      return true;
    });
  const contactSources = customerIds.length ? await t.leadSources.list({ where: inArray(schema.leadSources.customerId, customerIds), orderBy: desc(schema.leadSources.createdAt), limit: 5000 }) : [];
  const sourcesByLead = new Map<string, typeof contactSources>();
  for (const source of contactSources) sourcesByLead.set(source.customerId, [...(sourcesByLead.get(source.customerId) || []), source]);
  const leadsOut = leads.map((l) => {
    const m = l.emailId ? mailOf.get(l.emailId) : undefined;
    const mailStage = campaignMailStage({ qualified: l.state === "合格", status: l.status }, m, l.email);
    const lead = byId.get(l.id), sources = sourcesByLead.get(l.id);
    const selectedContact = l.email ? emailContactView(lead, l.email, sources) : null;
    const handedOff = m && !m.deletedAt ? m : undefined;
    const strategy = handedOff?.salesStrategy;
    const card = strategy?.evidenceCard;
    const buyerUrl = safePublicLink(card?.buyerUrl);
    const proofUrl = safePublicLink(strategy?.corroboration?.web.url);
    const productDraft = !!(isDemoFeed && company && handedOff && !demofeedV7ResearchBlock(company, strategy, {
      recipient: handedOff.to, subject: handedOff.subject, body: handedOff.text,
      companyId: c.companyId, campaignId: id, customerId: l.id, tenantId: c.userId,
    }));
    const review = {
      autoContact: selectedContact?.coldRecipient?.autoEligible === true,
      buyerUrl: isDemoFeed ? buyerUrl : safePublicLink(strategy?.customerEvidence?.sourceUrl),
      buyerExcerpt: isDemoFeed ? (buyerUrl ? card?.buyerExcerpt || "" : "") : strategy?.customerEvidence?.excerpt || "",
      buyerCapturedAt: card?.capturedAt || "",
      sku: card?.sku || "",
      catalogPage: card?.catalogPage || null,
      productUrl: proofUrl,
      productVerified: productDraft,
      demofeedBrand: isDemoFeed,
      evidenceReady: !!handedOff && isPendingApproval(handedOff) && selectedContact?.coldRecipient?.autoEligible === true
        && selectedContact.address === handedOff.to.trim().toLowerCase() && (isDemoFeed ? productDraft : !!safePublicLink(strategy?.customerEvidence?.sourceUrl)),
      buyerResearch: isDemoFeed ? demofeedBuyerResearch(productScope, l.website,
        (sources || []).flatMap(source => {
          const evidence = persistedOfficialBuyerEvidence(source);
          return evidence ? [evidence] : [];
        })) : strategy?.buyerResearch ?? null,
      contact: selectedContact,
      candidates: lead ? buyerContactReview(lead, sources || []).candidates : [],
    };
    return {
      ...l,
      review,
      mailStage,
      unwritten: !!unwrittenReason({qualified:l.state === "合格", status:l.status, emailId:l.emailId, error:l.jobError, generationFailed:!!m?.degraded && !m.deletedAt},l.email),
      progress: m?.deletedAt ? "邮件已删除" : mailStage === "problem" ? `问题邮件 · ${m?.deliveryIssue === "unknown" ? "结果未知" : m?.deliveryIssue === "failed" ? "发送失败" : m?.deliveryIssue ? "被拦截" : m?.degraded ? "生成失败" : !l.email ? "缺少收件邮箱" : "写信失败"}` : progressLabel(l.state, l.status, m?.status, l.replyIntent, m?.status === "rejected" ? m.error || "" : "", l.email, l.emailId, l.jobError, m?.degraded),
      mail: m && !m.deletedAt ? { to: m.to, emailContact: emailContactView(byId.get(l.id), m.to, sourcesByLead.get(l.id)), deliveryIssue: m.deliveryIssue, deliveryRevision: m.deliveryRevision, deletedAt: null, degraded: m.degraded, id: m.id, subject: m.subject, text: m.text, signatureText: m.signatureText, signatureImageId: m.signatureImageId, recipientRisk: m.recipientRisk, status: m.status, error: m.error || "" } : null,
    };
  });
  const sample = new Set(campaignReviewSample(leadsOut));
  const counts = campaignStats(jobs, mails, customers, new Set((await readContactHolds(t, id)).keys()));
  const pending = mails.filter(isPendingApproval);
  // 口径统一：找到 = 这个任务名下的线索数（和列表页、线索页同一个数），今日 = 今天进入这个任务的线索
  const { leads: newLeads, qualified, researched } = counts;
  const newToday = jobs.filter((j) => j.createdAt >= day).length;
  const spendable = user
    ? spendableCredits({
        mode: budget.mode,
        balance: user.credits,
        reserveCredits: budget.reserveCredits,
        capCredits: budget.capCredits,
        creditsSpent: c.creditsSpent,
      })
    : 0;
  const perQualified = qualified > 0 ? Math.round((c.creditsSpent / qualified) * 10) / 10 : null;
  const dailyCap = budget.dailyCapCredits || 0;
  const roundsLeft = Math.floor(spendable / CREDIT_PER_LEAD);
  // 每日上限是积分，roundsLeft 是信数：先把上限换成每天能写几封
  const pacePerDay = dailyCap > 0 ? Math.max(1, Math.floor(dailyCap / CREDIT_PER_LEAD)) : normalizePace(c.pace) === "sprint" ? 3 : 1;
  const daysLeft = pacePerDay > 0 ? Math.ceil(roundsLeft / pacePerDay) : null;
  const pauseCode = (c.pauseReason || "") as PauseReason | string;
  const pauseText = c.status === "paused" ? PAUSE_TEXT[pauseCode as PauseReason] || (c.pauseReason === "user" ? "你手动暂停了这个任务" : c.pauseReason) : "";
  const rounds = await t.campaignRounds.list({
    where: eq(schema.campaignRounds.campaignId, id),
    orderBy: desc(schema.campaignRounds.startedAt),
    limit: 30,
  });
  const endCode = resolveEndCode({
    status: c.status,
    pauseReason: c.pauseReason || "",
    events: c.status === "done" ? (await endEvents(t, [id])).get(id) : undefined,
    mode: budget.mode,
    capCredits: budget.capCredits,
    creditsSpent: c.creditsSpent,
  });
  const started = c.startedAt ?? events.find((e) => e.type === "started")?.createdAt ?? c.createdAt;
  const unitOutcome = (cellJobs: typeof jobs) => {
    const ids = new Set(cellJobs.map(j => j.emailId));
    const result = summarizeCampaignOutcome(cohort.filter(m => ids.has(m.id)), campaignReplies);
    return { sent: result.accepted, replied: result.human, interested: result.positive };
  };
  const grid = units.map((u) => {
    const inUnit = leads.filter((l) => {
      const job = jobs.find((j) => j.customerId === l.id);
      return job?.unitId === u.id || (l.country === u.country && !job?.unitId);
    });
    const cellLeads = jobs.filter((j) => j.unitId === u.id);
    const qualifiedN = campaignStats(cellLeads, mails, customers).qualified;
    const total = cellLeads.length || inUnit.length;
    const outcome = unitOutcome(cellLeads);
    return {
      id: u.id,
      country: u.country,
      buyerType: u.buyerType,
      status: u.status,
      boost: u.boost || 0,
      qualified: qualifiedN,
      total,
      ...outcome,
    };
  });
  return {
    settings: {
      level: LEVEL_LABEL[autonomy] || autonomy,
      autonomy,
      budgetMode: MODE_LABEL[c.budgetMode] || MODE_LABEL[budget.mode] || c.budgetMode,
      mode: budget.mode,
      reserve: budget.reserveCredits,
      cap: budget.capCredits,
      goal: budget.goalQualifiedLeads,
      pace: normalizePace(c.pace) === "sprint" ? "冲刺" : "均衡",
      paceId: normalizePace(c.pace),
      startedAt: started.toISOString(),
      runtimeMs: Date.now() - started.getTime(),
      dailyCap: c.dailyCap,
      dailyCapCredits: budget.dailyCapCredits,
      budgetValue: c.budgetValue,
      scoreThreshold: c.scoreThreshold ?? 70,
      firstRoundMaps: c.firstRoundMaps,
      /** 本任务只推哪条产品线（0044）；空串 = 全部产品线 */
      product: c.product || "",
    },
    pause: pauseText
      ? { reason: pauseText, code: c.pauseReason, creditsToday, dailyCap }
      : null,
    /**
     * 补邮箱降级（0050）：任务照常在跑，但这一期间补到的邮箱都要人工确认。
     * 单独给一份，前端才能在任务页顶上说清「为什么我的信都没发出去」。
     */
    degrade: c.emailDegradeReason
      ? {
          code: c.emailDegradeReason,
          reason: degradeText(c.emailDegradeReason),
          at: c.emailDegradedAt ? c.emailDegradedAt.toISOString() : "",
        }
      : null,
    status: c.status,
    title: `${jsonStringList(c.countries).join(" / ")} · ${jsonStringList(c.buyerTypes).join(" / ")}`,
    endCode,
    ended: endText(endCode, c.budgetValue),
    stats: {
      newLeads,
      newToday,
      researched,
      qualified,
      draftsPending: counts.pending,
      draftsConfirmed: counts.queued,
      draftsSent: counts.sent,
      /** 合格却还没有信的，按原因拆开（0050）；口径见 lib/autopilot/unwritten.ts */
      unwritten: counts.unwritten,
      replied: outcome.human,
      creditsUsed: c.creditsSpent,
      creditsToday,
      costPerQualified: perQualified,
    },
    filterCounts: counts.filters,
    reviewFunnel: summarizeCampaignReview(leadsOut),
    sampleCount: sample.size,
    outcome,
    leads: leadsOut.map(l => ({ ...l, reviewSample: sample.has(l.id) })),
    /** 审信时退回的原因，AI 之后写信会避开（同一品牌） */
    lessons: await writingLessons(t, c.companyId || ""),
    /**
     * 城市清单：这个任务每个市场国这轮按哪份城市表翻。
     * planned = 按产品生成/用户手改过的条数；source = generated 表示按产品生成过，static 表示还在用静态表兜底。
     * rounds = `1 + ceil(词数/2) × 城市数`，改完城市这个数立刻变 —— 界面上要让用户看到「还能翻几轮」。
     */
    cities: (() => {
      const plan = parseCityPlan(c.cityPlan);
      const words = expandTerms(
        String(c.keywords || "").split(/[\n,，;；]+/).map((x) => x.trim()).filter(Boolean).slice(0, 5),
      ).slice(0, 8);
      return jsonStringList(c.countries).map((country) => {
        const iso = countryIso(country);
        const used = citiesFor(country, plan);
        return {
          country,
          iso,
          cities: used,
          planned: plan[iso]?.length ?? 0,
          source: plan[iso]?.length ? ("generated" as const) : ("static" as const),
          rounds: roundsFor(used.length, words.length || 1),
        };
      });
    })(),
    units: grid,
    /** 按客户类型汇总（跨国家），复盘时比较哪类客户回复率高 */
    byBuyerType: [...new Set(grid.map((g) => g.buyerType))].map((buyerType) => {
      const cells = grid.filter((g) => g.buyerType === buyerType);
      const sum = (k: "total" | "qualified" | "sent" | "replied" | "interested") => cells.reduce((n, g) => n + g[k], 0);
      const sentN = sum("sent");
      return {
        buyerType,
        total: sum("total"),
        qualified: sum("qualified"),
        sent: sentN,
        replied: sum("replied"),
        interested: sum("interested"),
        replyRate: sentN ? Math.round((sum("replied") / sentN) * 1000) / 10 : null,
      };
    }),
    /**
     * 按「实际发出的第几个标题」比较回复率（0112）。三个标题现在轮换着用，
     * 这里才有东西可比较；分母只算真发出去的，样本不足 100 封标 lowSample，界面要说明。
     */
    bySubjectVariant: subjectVariantStats(cohort.map(m => {
      const result = summarizeCampaignOutcome([m], repliesByParent.get(m.id) ?? []);
      return { variant: m.subjectVariant, subject: m.subject, sent: true, replied: result.human > 0, interested: result.positive > 0 };
    })),
    rounds: rounds.map((r) => ({
      id: r.id,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
      leads: r.leads,
      researched: r.researched,
      drafted: r.drafted,
      queued: r.queued,
      credits: r.credits,
      outcome: r.outcome,
      summary: r.summary,
    })),
    pending: pending.map((m) => ({
      id: m.id,
      to: m.to,
      subject: m.subject,
      degraded: m.degraded,
      personalization: m.personalization,
    })),
    credits: {
      balance: user?.credits ?? 0,
      roundsLeft,
      daysLeft,
      creditsToday,
      dailyCap,
      perLetter: CREDIT_PER_LEAD,
    },
    collectors,
    countries: jsonStringList(c.countries),
    buyerTypes: jsonStringList(c.buyerTypes),
  };
}

/** 线索在流水线上走到哪一步，用一句大白话说清楚（参照 sohobot 的“已写信·待确认”）。 */
export function progressLabel(state: string, jobStatus: string, mailStatus: string | undefined, replyIntent: string, mailNote = "", email = "", emailId = "", jobError = "", degraded = false) {
  if (jobStatus === "rewriting") return "正在重写";
  if (degraded || jobStatus === "generation_failed") return "生成失败";
  if (replyIntent && !["自动回复", "退订"].includes(replyIntent)) return `客户已回复·${replyIntent}`;
  if (replyIntent === "退订") return "客户退订";
  if (mailStatus === "sent") return "已发送";
  if (mailStatus === "unknown") return "问题邮件 · 结果未知";
  if (mailStatus === "queued" || mailStatus === "sending") return "已确认·排队发送";
  if (mailStatus === "draft") return "已写信·待确认";
  if (mailStatus === "blocked") return "未能发送";
  // 退回的信不会发；不加这一行会掉回“合格·待写信”，看起来像还没写
  if (mailStatus === "rejected") return mailNote ? `已退回·${mailNote.slice(0, 40)}` : "已退回";
  if (mailStatus === "cancelled") return "已撤销";
  if (jobStatus === "need_contact") return "合格·在补邮箱";
  if (jobStatus === "need_person") return "合格·在找负责人";
  if (jobStatus === "owned_elsewhere") return "归其他品牌跟进";
  if (state === "合格" && !mailStatus) {
    const why = unwrittenReason({ qualified: true, emailId, status: jobStatus, error: jobError }, email);
    if (why === "no_email") return "合格·查不到邮箱";
    if (why === "duplicate") return `合格·${UNWRITTEN_LABEL.duplicate}`;
    if (why === "failed") return "合格·写信失败";
    if (jobStatus === "writing") return "合格·写信中";
  }
  if (state === "不合格") return "不合格";
  if (state === "合格") return "合格·待写信";
  return "背调中";
}

function assessmentReport(a: typeof schema.leadAssessments.$inferSelect) {
  const research = JSON.parse(a.researchSnapshot) as { business?: string; fitReasons?: string[]; evidence?: { sourceUrl?: string; excerpt?: string }[] };
  return [`客户匹配 ${a.score} · ${a.qualified ? "合格" : "不合格"} · 合格线 ${a.threshold}`,
    `产品：${a.product}；客户类型：${JSON.parse(a.buyerTypes).join("、")}`,
    `评估时间：${a.createdAt.toISOString()}；规则：${a.ruleVersion}；证据版本：${a.evidenceVersion}`,
    a.reason, research.business || "", ...(research.fitReasons || []),
    ...(research.evidence || []).map(e => [e.sourceUrl, e.excerpt].filter(Boolean).join("\n"))].filter(Boolean).join("\n\n").slice(0, 10000);
}

function safePublicLink(value: string | undefined) {
  if (!value) return "";
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
