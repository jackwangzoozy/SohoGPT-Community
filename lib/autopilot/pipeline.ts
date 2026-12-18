import { parseProfileList } from "@/lib/company-profile";
import { mentionsSku } from "@/lib/product-catalog";
import { chooseOutreachStrategy } from "@/lib/outreach-strategy";
import { bindDemoFeedV7Draft, isDemoFeedBrand, demofeedBuyerResearch, demofeedResearchAllowsPaidContact, demofeedV7ResearchBlock } from "@/lib/demofeed-v7";
import { corroborateDemoFeedSkuFromKbB } from "@/lib/demofeed-kbb-mcp";
import { corroborateDemoFeedSkuFromWebsite } from "@/lib/demofeed-official-site";
import { reviewStoredOutreach, qualityIssues } from "@/lib/send-gate";
import type { QualityReview } from "@/lib/email-quality";
import { campaignStats } from "./campaign-stats";
import { checkRecipient, type RecipientCheck } from "@/lib/recipient-check";
import { poolIds } from "./mailbox-pool";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import { tenant } from "@/lib/tenancy";
import { companyForStandaloneDraft, resolveCampaignBrand } from "@/lib/company-bind";
import { loadResearchSources, saveResearch, researchIdentityKey, type ResearchDraft, type ResearchScope } from "@/lib/research";
import { assessCustomer } from "@/lib/customer-assessment";
import { clampThreshold } from "@/lib/lead-score";
import { isSuppressed } from "@/lib/mail";
import { jsonStringList, resolveAutonomy } from "@/lib/autopilot/budget";
import { effectiveProduct } from "@/lib/product-lines";
import { timezoneGuessedAsUtc } from "@/lib/autopilot/send-time";
import { STYLE_VERSION, emailNeedsHumanReview, jaccard, shouldAutoQueue, withPersonalization, writePersonalized, type WriteOutcome } from "@/lib/write-email";
import { applyCompanySignature } from "@/lib/outreach-signature";
import { emailConfidenceLabel, type EmailConfidence } from "@/lib/search/types";
import { languageOfLead } from "@/lib/mail-language";
import { log } from "@/lib/logger";
import type { completeChat } from "@/lib/ai";
import { addEvent } from "./events";
import { claimCustomer } from "@/lib/brand-claim";
import { aiEnrichLead } from "@/lib/actors/ai-discovery";
import { providerConfigured } from "@/lib/actors/provider";
import { emailKind, excludedMailboxReason, malformedEmail, normalizeEmail, sharedMailbox, namedIntoShared, rankEmails } from "@/lib/email-kind";
import { applyBetterEmail } from "./upgrade-email";
import { readEmailContactView } from "@/lib/email-contact-review";
import { rankBuyerContactCandidates } from "@/lib/buyer-contact-candidates";
import { personBelongsToLead, emailBelongsToSite, trustedSource } from "@/lib/lead-identity";
import { needsRecipientEnrichment, completedPersonLookup } from "./contact-enrichment";
import { lessonPrompt, writingLessons } from "@/lib/writing-lessons";
import { failedWriteError } from "./unwritten";

const TAKEN = ["draft", "queued", "sent", "sending", "unknown", "blocked"] as const;

/**
 * 只信公司官网或领英上的人名，第三方数据站的名字可能过时，不拿来称呼对方。
 * 0106 起规则升级为「人-公司归属校验」，实现搬到 `lib/lead-identity.ts`（可单测），这里只留引用。
 */

/** 把补到的资料记成一条线索证据，并按规则更新联系人和收件邮箱（个人公开邮箱优先于 info@）。 */
/**
 * 要不要联网补一次资料（每家最多一次）：不合格的（补完可能翻盘）、试探量、缺邮箱、缺联系人，
 * 以及合格但缺电话或 WhatsApp 的（0061：合格的公司电话和 WhatsApp 都要尽量找到，有没有邮箱都找）。
 */
export function needsEnrichment(l: { qualified: boolean; explore?: boolean; email: string; contactName: string; phone: string; whatsapp?: string }) {
  if (!l.qualified || l.explore) return true;
  // 只有 info@ 这类公共邮箱：去找个人或采购邮箱（0062）
  if (l.email.trim() && needsRecipientEnrichment(l.email)) return true;
  return !l.email.trim() || !l.contactName.trim() || !l.phone.trim() || !(l.whatsapp || "").trim();
}

export async function enrichLead(
  userId: string,
  lead: { id: string; website: string; email: string; contactName: string; companyName?: string; phone?: string; whatsapp?: string },
  info: NonNullable<Awaited<ReturnType<typeof aiEnrichLead>>>,
) {
  const t = tenant(userId);
  const peopleLines = info.people.map((p) => `${p.name} — ${p.title}${p.source ? ` (${p.source})` : ""}`);
  const text = [info.business, peopleLines.length ? `Key people: ${peopleLines.join("; ")}` : ""].filter(Boolean).join("\n");
  /**
   * 0106：人名先过「人-公司归属校验」再落库。
   *
   * 复盘里 `Monica Dennis` 同时是 4 家公司的联系人、`James Harper` 也是 4 家 —— 名字来自模型联网搜索，
   * 只要求「来源是官网或领英」根本不够（模型会把一个领英档案挂到任何公司上）。
   * 现在要求能复核：邮箱域名就是这家公司、或官网团队页、或领英档案写明这家公司。
   * 校验不过的名字仍然写进证据（以后能查为什么没用），但不写进客户档案，更不会进称呼。
   */
  const owner = { website: lead.website, companyName: lead.companyName || "" };
  const judged = info.people.map((p) => ({ person: p, verdict: personBelongsToLead(p, owner) }));
  const owned = judged.filter((x) => x.verdict.ok).map((x) => x.person);
  const rejected = judged.filter((x) => !x.verdict.ok).map((x) => `${x.person.name}（${x.verdict.reason}）`);
  const trusted = owned.find((p) => !p.email);
  const personal = owned.find((p) => p.email);
  await t.leadSources
    .insert({
      id: crypto.randomUUID(),
      customerId: lead.id,
      runId: `ai-research-${lead.id}`,
      actorId: "ai/web-search",
      channel: "ai_research",
      sourceUrl: info.sources[0] || lead.website || "",
      evidence: JSON.stringify({
        text,
        emails: info.emails.map((e) => e.email),
        phones: info.phones ?? [],
        whatsapp: info.whatsapp ?? [],
        contactName: (trusted || personal)?.name || "",
        people: info.people,
        contactCandidates: rankBuyerContactCandidates(info.people, { website: lead.website, companyName: lead.companyName, email: lead.email, contactName: lead.contactName }),
        rejectedPeople: rejected,
        sources: info.sources,
      }),
      fields: JSON.stringify([
        "business",
        ...(info.people.length ? ["contactName"] : []),
        ...(info.emails.length ? ["email"] : []),
        ...(info.phones?.length ? ["phone"] : []),
        ...(info.whatsapp?.length ? ["whatsapp"] : []),
      ]),
      confidence: info.sources.length ? "medium" : "low",
      createdAt: new Date(),
    })
    .catch(() => null);
  if (rejected.length) {
    // 只记条数与首条原因：一次背调可能挂十几个名字，全打出来日志就没人看了
    log.warn("[lead] 联系人姓名未通过归属校验，已丢弃", { lead: lead.id, rejected: rejected.length, first: rejected[0]!.slice(0, 120) });
  }
  const patch: Partial<typeof schema.customers.$inferInsert> = {};
  // 电话和 WhatsApp 只补空的，不覆盖已有的
  const wa = info.whatsapp?.[0] || "";
  if (!(lead.phone || "").trim() && (info.phones?.[0] || wa)) patch.phone = info.phones?.[0] || wa;
  if (!(lead.whatsapp || "").trim() && wa) patch.whatsapp = wa;
  const named = trusted || (personal && info.emails.some((e) => e.email === personal.email) ? personal : undefined);
  const current = lead.email.trim().toLowerCase();
  /**
   * 个人 > 部门 > 公共（0062）：补到更好的就换收件邮箱，原来的留在备用邮箱里。
   * 0106 增加两道过滤：结构不成立的地址（`info@www.x.com`）不要；
   * 域名属于**另一家公司**的邮箱一律不要 —— `info@client081.test` 被写成 PETSSIFIED 的收件箱就是这么来的。
   */
  const sameCompany = (addr: string) => !lead.website.trim() || emailBelongsToSite(addr, lead.website);
  const usable = [...(personal?.email ? [personal.email] : []), ...info.emails.map((e) => e.email)]
    .filter((e) => !malformedEmail(e) && sameCompany(e));
  const best = rankEmails(usable)[0] || "";
  const selected = owned.find((p) => p.email && normalizeEmail(p.email) === best);
  const upgraded = best ? await applyBetterEmail(t, { leadId: lead.id, next: best, name: selected?.name,
    confidence: info.emails.find((entry) => normalizeEmail(entry.email) === best)?.confidence ?? "unverified", provider: "ai/web-search",
    expectedAddress: lead.email, expectedName: lead.contactName }) : null;
  // 公司团队页的人名不自动配给另一封个人邮箱；共用信箱可保留公司联系人供下一步定向查询。
  if (!upgraded?.changed && !lead.contactName.trim() && named && (!current || sharedMailbox(current) || normalizeEmail(named.email || "") === current)) patch.contactName = named.name;
  if (Object.keys(patch).length) await t.customers.update(lead.id, patch);
}


export function subjectTooClose(subject: string, priors: string[]) {
  const mine = subject.trim().toLowerCase();
  if (!mine) return false;
  return priors.some((p) => {
    const other = p.trim().toLowerCase();
    if (!other) return false;
    if (mine === other) return true;
    return jaccard(mine, other) >= 0.72;
  });
}

/**
 * 这个地址是不是已经有进行中或发过的信。给了品牌时只看这个品牌（和没标品牌的老信）——
 * 别的品牌能不能接力由 lib/brand-claim 的归属规则决定，不在这里一刀切。
 */
export async function addressTaken(userId: string, email: string, companyId = "") {
  const base = and(eq(schema.emails.to, email.toLowerCase()), sql`(${inArray(schema.emails.status, [...TAKEN])} or ${schema.emails.deletedAt} is not null)`)!;
  const where = companyId ? and(base, inArray(schema.emails.companyId, [companyId, ""]))! : base;
  return (await tenant(userId).emails.count(where)) > 0;
}

/** 同一收件人（按邮箱域名）已收到的别的品牌的信。写新信时拿来比对，开头和卖点不能撞。 */

export type DraftResult = {
  id: string;
  held: boolean;
  degraded: boolean;
  leadId: string;
  country: string;
  qualified: boolean | null;
  score: number | null;
  reason: string;
  /** 低于合格线、竞争对手、重复或禁止联系：没有调用模型，也没有信。 */
  skipped?: boolean;
  /** 分数不够，且不是竞争对手、重复、禁止联系或无效邮箱。 */
  low?: boolean;
  /** 合格但没有邮箱：没写信，等补联系方式。 */
  needContact?: boolean;
  /** 合格有邮箱，先找负责人（0065），找完再写。 */
  needPerson?: boolean;
};

/**
 * 要不要先找负责人、等找完再写信（0065）。只在托管里、合格、还不知道名字、没找过、采集服务配好时。
 * 0068：只有“全自动发信”的任务才等——信写完会直接排队发出，名字得先找到。
 * “只生成草稿”的任务马上写（演示时找到客户却迟迟没信很糟），负责人在后台接着找，找到了自动把待确认草稿的称呼改成 Hi 名。
 *
 * 1129「找人优先」：**不再要求先有邮箱**。找人的三个 actor（按域名买高管邮箱、领英员工搜索、
 * 按主页换邮箱）用的输入是公司名/域名/主页，本来就不需要邮箱；而它们能直接买到个人邮箱，
 * 比先抓 info@ 再升级更准。所以没邮箱的合格线索先走这里，找人整条链走完仍没邮箱才回落到补邮箱
 * （回落由 `completedPersonLookup` 的 done 记录 + needContact 判定完成，见下面 draftPersonalized）。
 */
export function wantsPersonLookup(l: { campaignId: string; qualified: boolean; email: string; knownName: string; tried: boolean; origin: string; autoSend?: boolean }) {
  if (!l.autoSend) return false;
  if (!l.campaignId || !l.qualified || (l.knownName.trim() && !needsRecipientEnrichment(l.email)) || l.tried) return false;
  if (l.origin === "manual" || process.env.LEAD_PEOPLE === "off") return false;
  return providerConfigured();
}

/**
 * 先背调再让模型写。同一地址已有草稿、排队、已发、失败或占位信时不再写第二封。
 */
export async function draftPersonalized(
  userId: string,
  leadId: string,
  campaignId: string,
  origin: "autopilot" | "scheduled" | "manual" = "autopilot",
  complete?: typeof completeChat,
  opts: { companyId?: string; smtpId?: string; threshold?: number; buyerTypes?: string[]; enriched?: boolean; recipient?: RecipientCheck; researchScope?: ResearchScope } = {},
): Promise<DraftResult | null> {
  const t = tenant(userId);
  const loaded = await loadResearchSources(userId, leadId, opts.researchScope);
  if (!loaded) return null;
  const lead = loaded.customer;
  const campaign = campaignId ? await t.campaigns.get(campaignId) : undefined;
  if (campaignId && !campaign) return null;
  const company = campaign
    ? (await resolveCampaignBrand(t, campaign)).company
    : await companyForStandaloneDraft(t, opts);
  if (!company) return null;

  const duplicate = Boolean(lead.email) && (await addressTaken(userId, lead.email, company.id));
  const doNotContact = Boolean(lead.email) && (await isSuppressed(userId, lead.email));
  const threshold = clampThreshold(opts.threshold ?? campaign?.scoreThreshold);
  const pickedBuyers = opts.buyerTypes ?? jsonStringList(campaign?.buyerTypes);
  const buyerTypes = pickedBuyers.length ? pickedBuyers : parseProfileList(company.buyerPersonas);
  /**
   * 背调和写信都按这个产品口径走：任务选了品类就只用它（0044），没选就沿用公司全部产品线。
   * 这里不能直接用 company.product，否则任务选了「宠物饮水机」还会拿全公司产品去打分、去写信。
   */
  const product = effectiveProduct(campaign?.product, company.product);
  const assessed = await assessCustomer(userId, lead.id, { companyId: company.id, campaignId, source: origin, product, buyerTypes, threshold, duplicate, doNotContact }, opts.researchScope);
  if (!assessed) return { id: "", skipped: true, held: true, degraded: false, leadId: lead.id, country: lead.country,
    qualified: null, score: lead.fitScore, reason: "待评估：请补齐品牌产品和目标客户类型，本次没有写信或扣费" };
  const { research, screened, fit, fullPages, assessment } = assessed;
  const buyerPreflight = campaignId && isDemoFeedBrand(company) ? demofeedBuyerResearch(product, lead.website, research.evidence) : null;
  const contactResearchAllowed = !buyerPreflight || demofeedResearchAllowsPaidContact(buyerPreflight);
  const scored = screened.scored;
  const researchId = await saveResearch(userId, lead.id, research, { updateLead: false });
  const qualification = {
    qualified: screened.qualified,
    score: scored.score,
    reason: !screened.qualified && screened.reasons.length ? screened.reasons.join("、") : scored.reason,
    competitor: scored.competitor || screened.reasons.includes("竞争对手或制造商"),
    low: !screened.qualified && !scored.blocked && screened.reasons.every((r) => r.startsWith("低分") || r === "缺邮箱"),
  };
  // 用户自己改判合格（0064）：照写信，标准一样；重复、禁止联系仍然拦住。信一律留在待确认，不自动发
  const userQualified = lead.qualifiedBy === "user" && !duplicate && !doNotContact;
  if (userQualified && !qualification.qualified) {
    qualification.qualified = true;
    qualification.low = false;
    qualification.reason = `你改判合格（系统原判：${qualification.reason}）`.slice(0, 500);
  }
  if (lead.qualifiedBy === "user_reject") {
    qualification.qualified = false; qualification.low = false; qualification.reason = "你标记为不是目标客户";
  }
  // 漏斗第 4 级：只有证据确凿的（同行工厂、品类明显不对、重复、禁止联系）直接排除；
  // 其余不合格、没邮箱或没有联系人的，先联网补资料和决策人，补完重新评一次分。
  const enrichedAlready = opts.enriched === true || loaded.sources.some((src) => src.channel === "ai_research");
  const solidReject = lead.qualifiedBy === "user_reject" || duplicate || doNotContact || qualification.competitor || (fit.categoryFit === false && fullPages.length >= 800);
  const wantEnrich =
    contactResearchAllowed &&
    !opts.researchScope &&
    !enrichedAlready &&
    !solidReject &&
    process.env.LEAD_ENRICH !== "off" &&
    needsEnrichment({ qualified: qualification.qualified, explore: screened.explore, email: lead.email, contactName: lead.contactName, phone: lead.phone, whatsapp: lead.whatsapp });
  if (wantEnrich) {
    const info = await aiEnrichLead(
      { companyName: lead.companyName, website: lead.website, country: lead.country },
      // 背调这一步走 Exa/Tavily 找人，账本要能按任务归集
      campaignId ? { tenantId: userId, campaignId, stepId: "背调" } : undefined,
    ).catch(() => null);
    if (info && (info.business || info.people.length || info.emails.length)) {
      await enrichLead(userId, lead, info);
      if (campaignId) {
        await addEvent(userId, campaignId, "lead_enriched", {
          leadId: lead.id,
          company: lead.companyName,
          before: qualification.score,
          beforeQualified: qualification.qualified,
          people: info.people.length,
          personalEmails: info.people.filter((p) => p.email).length,
          emails: info.emails.length,
        });
      }
      return draftPersonalized(userId, leadId, campaignId, origin, complete, { ...opts, enriched: true });
    }
  }
  /**
   * 1129「找人优先」：先算找人，再决定要不要去补联系方式。
   * 合格 + 全自动发信 + 没找过 → 先走找人（它可能直接买到个人邮箱）；
   * 找人整条链走完（done 记录 → tried=true）仍没有邮箱，才落回 `need_contact` 交给补邮箱。
   * 顺序不能反：`needContact` 现在依赖 `needPerson`，不再是两条互斥的并列判断。
   */
  const needPerson = contactResearchAllowed && wantsPersonLookup({
    campaignId,
    qualified: qualification.qualified === true,
    email: lead.email,
    knownName: lead.contactName,
    tried: completedPersonLookup(loaded.sources, lead),
    origin,
    autoSend: campaign ? resolveAutonomy(campaign) === "send" : false,
  });
  /** 合格但还没有邮箱、且找人这条路走不通（或已走完）：不写信，交给逐级补联系方式。 */
  const needContact = qualification.qualified === true && !lead.email.trim() && !needPerson;
  if (campaignId) {
    const existing = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.customerId, lead.id))!);
    const patch = {
      // 合格时先标“writing”，信真正写进去后才改成 drafted（见下面写入邮件之后）；中途被打断的能被认出来重写
      assessmentId: assessment.id,
      status: qualification.qualified ? (needContact ? "need_contact" : needPerson ? "need_person" : "writing") : "unqualified",
      qualified: qualification.qualified,
      score: qualification.score,
      reason: qualification.reason,
      error: qualification.qualified ? (existing?.status === "write_failed" ? existing.error : "") : "rescreened",
    };
    if (existing) await t.campaignJobs.update(existing.id, patch);
    else {
      await t.campaignJobs.insert({
        id: crypto.randomUUID(),
        campaignId,
        customerId: lead.id,
        unitId: "",
        emailId: "",
        createdAt: new Date(),
        ...patch,
      });
    }
    if (qualification.qualified !== existing?.qualified) {
      // 并行背调时“读出来再 +1”会互相覆盖：直接按合格的任务行重新数
      const count = campaignStats(await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, campaignId) }), [], []).qualified;
      await t.campaigns.update(campaignId, { qualifiedCount: count });
    }
  }
  await t.customers.update(lead.id, {
    managed: origin === "autopilot" || origin === "scheduled" ? true : lead.managed,
  });
  if (needContact) {
    if (campaignId) {
      await addEvent(userId, campaignId, "need_contact", {
        leadId: lead.id,
        company: lead.companyName,
        score: qualification.score,
        phone: lead.phone || "",
        reason: contactResearchAllowed ? "合格但暂无邮箱，先补联系方式，不写信" : "买家官网经营品类待核：暂不付费找人或查邮箱，补充官网品类或商品证据后继续",
      });
    }
    return {
      id: "",
      held: true,
      degraded: false,
      skipped: true,
      needContact: true,
      leadId: lead.id,
      country: lead.country,
      qualified: true,
      score: qualification.score,
      reason: contactResearchAllowed ? qualification.reason : "待核买家官网：尚无可复查的目标品类或在售商品证据，暂不付费找联系人",
    };
  }
  if (needPerson) {
    await addEvent(userId, campaignId, "need_person", { leadId: lead.id, company: lead.companyName, reason: "合格，先在 LinkedIn 找负责人再写信" });
    return {
      id: "",
      held: true,
      degraded: false,
      skipped: true,
      needPerson: true,
      leadId: lead.id,
      country: lead.country,
      qualified: true,
      score: qualification.score,
      reason: qualification.reason,
    };
  }
  if (!qualification.qualified) {
    return {
      id: "",
      held: true,
      degraded: false,
      skipped: true,
      low: qualification.low,
      leadId: lead.id,
      country: lead.country,
      qualified: false,
      score: qualification.score,
      reason: qualification.reason,
    };
  }
  // 多品牌：这个客户归别的品牌跟进、冷却期未过、回复已锁或品牌数到上限时，不写。
  const purposeBlock = excludedMailboxReason(lead.email);
  const checked: RecipientCheck = purposeBlock ? { address: lead.email.trim().toLowerCase(), reason: purposeBlock, risk: "" }
    : opts.recipient?.address === lead.email.trim().toLowerCase() ? opts.recipient : await checkRecipient(t, lead.email, { externalVerification: false });
  const recipient = { ...checked, reason: checked.reason || excludedMailboxReason(lead.email) };
  if (recipient.reason) {
    if (campaignId) {
      const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.customerId, lead.id))!);
      if (job) await t.campaignJobs.update(job.id, { status: "write_failed", error: failedWriteError(job.error, recipient.reason) });
    }
    return { id: "", held: true, skipped: true, degraded: false, leadId: lead.id, country: lead.country,
      qualified: qualification.qualified, score: qualification.score, reason: recipient.reason };
  }
  const claim = await claimCustomer(t, lead.id, company.id);
  if (!claim.ok) {
    if (campaignId) {
      const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.customerId, lead.id))!);
      if (job) await t.campaignJobs.update(job.id, { status: "owned_elsewhere", error: claim.reason.slice(0, 200) });
      await addEvent(userId, campaignId, "owned_elsewhere", { leadId: lead.id, company: lead.companyName, reason: claim.reason });
    }
    return {
      id: "",
      held: true,
      degraded: false,
      skipped: true,
      leadId: lead.id,
      country: lead.country,
      qualified: qualification.qualified,
      score: qualification.score,
      reason: claim.reason,
    };
  }
  const { written, language, personalization, signed, similar, closeSubject, review, salesStrategy } = await composeLeadDraft(userId, lead, company, product, research, campaignId, complete);
  // Tavily 网页搜到的邮箱（public_found）不允许自动发，等人工确认；用户确认过（email_confirmed_at）就放行
  const contact = await readEmailContactView(t, lead, lead.email);
  // A DNS-only lookup has no mailbox verdict. Reuse only a fresh, exact-address
  // proof when we skipped the verifier. Explicit negative/unknown results win.
  if (recipient.risk === "unknown" && opts.recipient?.address !== recipient.address &&
      contact.recipientVerification?.fresh && contact.coldRecipient?.autoEligible) {
    recipient.risk = "";
    recipient.verified = true;
  }
  const emailHeld = !recipient.verified && emailNeedsHumanReview(lead.emailConfidence, lead.emailConfirmedAt);
  /**
   * 0106（老板要求的预期管理）：公共信箱默认不自动排队。
   *
   * 理由：两个任务里 60% 的线索只拿到 info@/sales@ 这类共用信箱。这种信现在按公司级介绍写（不点名、
   * 不推测采购意向），内容本身没错，但它是「发给前台的公司介绍」，值不值得占用发信额度、会不会进垃圾箱，
   * 需要人看一眼再发。用户确认过这个信箱（customers.email_confirmed_at）就放行 —— 和 public_found
   * 用的是同一套「人工背书」机制，否则每封信都要点一遍，托管等于停摆。
   * 决定恢复「公共信箱也自动发」时，设 OUTREACH_GENERIC_AUTOSEND=1（不用改代码）。
   */
  const genericHeld =
    process.env.OUTREACH_GENERIC_AUTOSEND !== "1" && emailKind(lead.email) === "generic" && !contact.reviewed;
  const productEvidenceBlock = demofeedV7ResearchBlock(company, salesStrategy, { recipient: lead.email, subject: written.subject, body: signed.text, companyId: company.id, campaignId, customerId: lead.id, tenantId: userId });
  const held =
    Boolean(productEvidenceBlock) ||
    contact.needsReview ||
    Boolean(recipient.risk) ||
    emailHeld ||
    genericHeld ||
    !shouldAutoQueue(signed.text, written.degraded, language) ||
    similar ||
    qualification.competitor ||
    screened.explore ||
    qualification.qualified !== true ||
    qualification.low ||
    userQualified ||
    qualification.score < threshold;
  // A mailbox or brand can be removed while the model is writing.
  let smtpId = opts.smtpId || "";
  if (campaign) {
    const live = await t.campaigns.get(campaign.id);
    if (!live || (await resolveCampaignBrand(t, live)).company?.id !== company.id) return null;
    smtpId = poolIds(live)[0] || "";
  } else if ((await companyForStandaloneDraft(t, opts))?.id !== company.id) {
    return null;
  }
  const liveLead = await t.customers.get(lead.id);
  if (liveLead?.email.trim().toLowerCase() !== recipient.address) return null;
  if (opts.researchScope?.customerKey && (researchIdentityKey(liveLead!) !== opts.researchScope.customerKey ||
      liveLead!.website !== opts.researchScope.website && liveLead!.website !== opts.researchScope.inputWebsite)) return null;
  const id = crypto.randomUUID();
  // 跟进信被判成「复述首封」会被丢掉；丢掉是正常的（总比发一封跟首封一样的跟进好），但要留痕
  if (written.followDropped?.length) {
    log.warn("follow-up dropped: duplicate or referenced something never sent", { lead: lead.email, dropped: written.followDropped });
  }
  try {
    await t.emails.insert({
      id,
      smtpId,
      to: lead.email.toLowerCase(),
      subject: written.subject,
      subjectVariant: written.subjectVariant,
      ...signed,
      status: "draft",
      createdAt: new Date(),
      idempotencyKey: `lead:${company.id ? `${company.id}:` : ""}${lead.email.toLowerCase()}`,
      companyId: company.id,
      origin,
      personalization,
      researchId,
      researchSnapshot: JSON.stringify(research),
      subjects: JSON.stringify(written.subjects),
      degraded: written.degraded,
      language,
      follow1: written.follow1,
      follow2: written.follow2,
      followPlan: written.followPlan ? JSON.stringify(written.followPlan) : "",
      campaignId: campaignId || "",
      recipientCheckedAddress: recipient.address,
      recipientRisk: recipient.risk,
      styleVersion: STYLE_VERSION,
      salesStrategy,
      qualityScore: review?.final_score ?? null, qualityReport: review ? JSON.stringify(review) : "",
    });
  } catch {
    // 写入失败：多半是同一品牌已经给这个邮箱写过（幂等键冲突）。记清楚原因，不让任务行停在“合格没信”
    if (campaignId) {
      const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.customerId, lead.id))!);
      const key = `lead:${company.id ? `${company.id}:` : ""}${lead.email.toLowerCase()}`;
      const dup = await t.emails.find(eq(schema.emails.idempotencyKey, key));
      if (job && !job.emailId) {
        await t.campaignJobs.update(job.id, dup
          ? { status: "duplicate", error: "这个邮箱同一品牌已经写过信" }
          : { status: "write_failed", error: failedWriteError(job.error, "保存草稿失败") });
      }
    }
    return null;
  }
  if (campaignId) {
    const job = await t.campaignJobs.find(and(eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.customerId, lead.id))!);
    if (job) await t.campaignJobs.update(job.id, { emailId: id, status: written.degraded ? "generation_failed" : qualification.competitor ? "unqualified" : "drafted", error: written.degraded ? written.reason.slice(0, 200) : "" });
    const reason = written.degraded
      ? written.reason
      : qualification.competitor
        ? "竞争对手，已留草稿"
        : similar
          ? "与已有信过于相似，已留草稿"
          : contact.needsReview
            ? "邮箱用途待确认：到待确认页核对来源与采购合作或转交依据"
          : emailHeld
            ? `邮箱未验证（${emailConfidenceLabel(lead.emailConfidence as EmailConfidence)}），确认邮箱后自动继续`
            : productEvidenceBlock
              ? productEvidenceBlock
              : held
                ? "正文含占位符，已留在草稿"
              : "";
    await addEvent(userId, campaignId, written.degraded ? "generation_failed" : "lead_drafted", {
      leadId: lead.id,
      company: lead.companyName,
      email: lead.email,
      held,
      degraded: written.degraded,
      emailId: id,
      qualified: qualification.qualified,
      score: qualification.score,
      reason,
    });
    if (held && !written.degraded) {
      await addEvent(userId, campaignId, "needs_info", {
        leadId: lead.id,
        email: lead.email,
        reason: qualification.competitor
            ? "判定为竞争对手，不自动发送"
            : similar
              ? closeSubject
                ? "与本任务已有开发信主题过于相似，已留草稿"
                : "与本任务已有开发信开头或正文过于相似，已留草稿"
              : contact.needsReview
                ? "邮箱用途待确认：请说明来源及适合采购合作或转交联系的依据"
              : emailHeld
                ? `邮箱未验证（${emailConfidenceLabel(lead.emailConfidence as EmailConfidence)}），到「待确认」点确认邮箱即可继续`
                : productEvidenceBlock || "正文含方括号占位，请补资料后再发",
      });
    }
  }
  return {
    id,
    held,
    degraded: written.degraded,
    leadId: lead.id,
    country: lead.country,
    qualified: qualification.qualified,
    score: qualification.score,
    reason: qualification.reason,
    low: false,
  };
}

/** 首次写信与失败重写共用；只使用传入的已保存背调和当前品牌。 */
export async function composeLeadDraft(
  userId: string, lead: typeof schema.customers.$inferSelect, company: typeof schema.companies.$inferSelect,
  product: string, research: ResearchDraft, campaignId: string, complete?: typeof completeChat, excludeEmailId = "",
) {
  const t = tenant(userId);
  const priors = (await t.emails.list({ where: and(eq(schema.emails.companyId, company.id), eq(schema.emails.campaignId, campaignId)), orderBy: desc(schema.emails.createdAt), limit: 80 }))
    .filter(m => m.id !== excludeEmailId && !m.degraded && !m.parentId && m.followUpN === 0 && ["draft", "queued", "sending", "sent", "unknown"].includes(m.status));
  // 语言跟着客户国家走：西语市场写西语，中国客户写中文（语言表见 lib/mail-language）
  // 线索上指定了语言就优先（客户在马德里但用英文谈），没填才按国家推断
  const language = languageOfLead(lead);
  const selection = chooseOutreachStrategy({ product, advantage: company.advantage, differentiators: company.differentiators,
    commercialPolicy: company.commercialPolicy, catalog: company.productCatalog, research, companyIdentity: company, buyerWebsite: lead.website });
  const matchedProduct = selection.strategy.evidenceCard && selection.products[0];
  const proofInput = matchedProduct ? { sku: matchedProduct.sku, officialUrl: matchedProduct.productUrl } : null;
  // No external call until we have an actual customer listing and candidate Core SKU.
  // KB-B is restricted and read-only; its absence does not trigger a wider fallback search.
  if (proofInput) {
    const kb = await corroborateDemoFeedSkuFromKbB({ ...proofInput, tenantId: userId });
    const web = kb ? await corroborateDemoFeedSkuFromWebsite(proofInput) : null;
    if (kb && web) selection.strategy.corroboration = { kb, web };
    else {
      selection.products = [];
      selection.strategy.productSkus = [];
      selection.strategy.reason += "；官网或 KB-B 未一致确认此型号，留草稿核对";
    }
  }
  // Do not give the language model local technical specs that the two sources have not both corroborated.
  const groundedProducts = selection.strategy.corroboration
    ? selection.products.map(p => ({ ...p, material: "", sourceQuote: p.name }))
    : selection.products;
  const input = {
    company: {
      name: company.name,
      product,
      advantage: company.advantage,
      description: company.description,
      differentiators: company.differentiators,
      brandPositioning: company.brandPositioning,
      contentExclusions: company.contentExclusions,
      commercialPolicy: company.commercialPolicy,
      productCatalog: groundedProducts,
      certifications: company.certifications,
      deliveryCapabilities: company.deliveryCapabilities,
      profileSource: company.profileSource,
      profileEvidence: company.profileEvidence,
      website: company.website,
      signature: company.signature,
      tone: company.tone,
      foundedYear: company.foundedYear,
      mainCategories: product,
      /** 行业口径进提示词：标题里的产品名词要带上 pet 这类限定，别写裸产品名 */
      industry: company.industry,
      senderName: company.senderName,
      senderTitle: company.senderTitle,
      senderEmail: company.senderEmail,
      whatsapp: company.whatsapp,
    },
    lead: { companyName: lead.companyName, country: lead.country, website: lead.website, email: lead.email, language: lead.language },
    research: { ...research, contacts: research.contacts.map((contact) => ({ ...contact,
      name: contact.email ? normalizeEmail(contact.email) === normalizeEmail(lead.email) ? contact.name : undefined
        : contact.name === lead.contactName ? contact.name : undefined,
    })) },
    language,
    angle: selection.strategy.advantage || undefined,
    cta: selection.strategy.cta,
    salesStrategy: selection.strategy,
    usedSubjects: priors.map((row) => row.subject).filter(Boolean),
    lessons: lessonPrompt(await writingLessons(t, company.id)),
  };
  let written: WriteOutcome;
  let review: QualityReview | undefined;
  let signed: ReturnType<typeof applyCompanySignature> | { text: string };
  let personalization = "";
  let repair = "";
  for (let attempt = 0; ; attempt++) {
    written = await writePersonalized({ ...input, lessons: [...input.lessons, ...(repair ? [repair] : [])] }, { complete });
    const explanation = `${written.personalization}\n选品与写信依据：${selection.strategy.reason}`;
    personalization = timezoneGuessedAsUtc(lead.country, lead.timezone)
      ? `${explanation} 时区按 UTC 估计，未能从国家识别。`.trim() : explanation;
    const text = withPersonalization(written.body, personalization);
    signed = written.degraded ? { text } : applyCompanySignature(company, text);
    if (written.degraded) break;
    const existing = excludeEmailId ? await t.emails.get(excludeEmailId) : undefined;
    review = await reviewStoredOutreach(userId, { id: excludeEmailId || "~new", createdAt: existing?.createdAt || new Date(),
      companyId: company.id, campaignId, to: lead.email, subject: written.subject, subjects: JSON.stringify(written.subjects), ...signed, language });
    if (review.confirmable) break;
    repair = "本稿完整质检未通过，请只根据档案与背调修正：" + qualityIssues(review, 12).join("；");
    if (attempt === 1) {
      // 保留模型正文和具体原因，失败不进入写信成功数、不计费、不排队。
      written = { ...written, degraded: true, similar: false, reason: repair };
      break;
    }
  }
  const salesStrategy = { ...selection.strategy, usedProductSkus: selection.products.filter(p => mentionsSku(written.body, p.sku)).map(p => p.sku) };
  if (salesStrategy.evidenceCard && salesStrategy.corroboration && !written.degraded) {
    salesStrategy.draftBinding = bindDemoFeedV7Draft(salesStrategy.evidenceCard, salesStrategy.corroboration, {
      recipient: lead.email, subject: written.subject, body: signed.text,
      companyId: company.id, campaignId, customerId: lead.id, tenantId: userId,
    });
  }
  return { written, language, personalization, signed, similar: false, closeSubject: false, review, salesStrategy };
}
