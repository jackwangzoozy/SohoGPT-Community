import { campaignStats } from "@/lib/autopilot/campaign-stats";
import { summarizeCampaignOutcome } from "@/lib/autopilot/review-outcome";
import { resolveCampaignBrand } from "@/lib/company-bind";
import { authed, schema } from "@/lib/tenancy";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { ensureUnits } from "@/lib/autopilot/actions";
import { endText, legacyAutomation, normalizeAutonomy, normalizeBudgetMode, PAUSE_TEXT, resolveBudget, resolveEndCode, type PauseReason } from "@/lib/autopilot/budget";
import { endEvents } from "@/lib/autopilot/end-reason";
import { clampThreshold } from "@/lib/lead-score";
import { autoSendGate } from "@/lib/autopilot/trust";
import { parseChannelMix } from "@/lib/markets";
import { cleanTerm } from "@/lib/business-terms";
import { marketPlanSchema } from "@/lib/market-plan";
import { cityPlanKey, parseCityPlan } from "@/lib/autopilot/city-plan";
import { appendEvent } from "@/lib/autopilot/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ t }) => {
  const list = await t.campaigns.list({ orderBy: desc(schema.campaigns.createdAt) });
  // 每个任务的进度摘要：列表上一眼看到找到多少、写了多少、等你确认多少、发了多少、谁回了
  const ids = list.map((c) => c.id);
  const jobs = ids.length ? await t.campaignJobs.list({ where: inArray(schema.campaignJobs.campaignId, ids) }) : [];
  const emailIds = jobs.map((j) => j.emailId).filter(Boolean);
  const mails = emailIds.length ? await t.emails.list({ where: inArray(schema.emails.id, emailIds) }) : [];
  const firsts = ids.length ? await t.emails.list({ where: and(inArray(schema.emails.campaignId, ids), eq(schema.emails.from, ""), eq(schema.emails.followUpN, 0))! }) : [];
  const firstIds = firsts.map(m => m.id);
  const parents = new Map(firsts.map(m => [m.id, m.campaignId]));
  const replies = firstIds.length ? await t.emails.list({ where: and(inArray(schema.emails.parentId, firstIds), eq(schema.emails.status, "received"))! }) : [];
  const firstsByCampaign = new Map<string, typeof firsts>();
  const repliesByCampaign = new Map<string, typeof replies>();
  for (const entry of firsts) {
    const group = firstsByCampaign.get(entry.campaignId) ?? [];
    group.push(entry);
    firstsByCampaign.set(entry.campaignId, group);
  }
  for (const entry of replies) {
    const cid = parents.get(entry.parentId);
    if (!cid) continue;
    const group = repliesByCampaign.get(cid) ?? [];
    group.push(entry);
    repliesByCampaign.set(cid, group);
  }
  const customerIds = [...new Set(jobs.map((j) => j.customerId))];
  const people = customerIds.length ? await t.customers.list({ where: inArray(schema.customers.id, customerIds) }) : [];
  // 只有没记 pause_reason 的旧“已结束”任务才需要查事件推断原因
  const legacyDone = list.filter((c) => c.status === "done" && !c.pauseReason).map((c) => c.id);
  const evs = await endEvents(t, legacyDone);
  const holdRows = await t.leadSources.list({ where: eq(schema.leadSources.channel, "contact_search") });
  const heldByCampaign = new Map<string, Set<string>>();
  for (const row of holdRows) {
    if (!row.runId.startsWith("contact-hold:")) continue;
    const cid = row.runId.slice("contact-hold:".length);
    heldByCampaign.set(cid, (heldByCampaign.get(cid) ?? new Set()).add(row.customerId));
  }
  const rows = list.map((c) => {
    const mine = jobs.filter((j) => j.campaignId === c.id);
    const b = resolveBudget(c);
    const outcome = summarizeCampaignOutcome(firstsByCampaign.get(c.id) || [], repliesByCampaign.get(c.id) || []);
    const endCode = resolveEndCode({ status: c.status, pauseReason: c.pauseReason || "", events: evs.get(c.id), mode: b.mode, capCredits: b.capCredits, creditsSpent: c.creditsSpent });
    const pauseText = c.status === "paused" ? PAUSE_TEXT[(c.pauseReason || "") as PauseReason] || (c.pauseReason === "user" ? "你手动暂停" : c.pauseReason) : "";
    return {
      ...c,
      countries: JSON.parse(c.countries) as unknown,
      buyerTypes: JSON.parse(c.buyerTypes) as unknown,
      channels: parseChannelMix(c.channels),
      firstRoundMaps: c.firstRoundMaps,
      summary: {
        ...campaignStats(mine, mails, people, heldByCampaign.get(c.id)),
        replied: outcome.human,
        outcome,
        endCode,
        note: pauseText || endText(endCode, c.budgetValue),
      },
    };
  });
  return Response.json({ campaigns: rows });
});

const Body = z.object({
  countries: z.array(z.string()).min(1).max(12),
  buyerTypes: z.array(z.string()).min(1).max(8),
  keywords: z.union([z.string().max(2000), z.array(z.string())]).optional(),
  excluded: z.string().max(2000).default(""),
  /**
   * 本任务只推哪一条产品线（品类），单选。空串 = 沿用公司档案的全部产品线。
   * 不限定必须等于公司档案里的某一项 —— 表单有「自定义…」，允许这一轮试个新的细分。
   */
  product: z.string().max(200).default(""),
  excludeDomains: z.array(z.string()).optional(),
  budgetMode: z.string().default("fixed_credits"),
  budgetValue: z.number().int().min(1).max(100000).default(200),
  reserveCredits: z.number().int().min(0).max(100000).optional(),
  capCredits: z.number().int().min(1).max(100000).optional(),
  goalQualifiedLeads: z.number().int().min(1).max(500).optional(),
  pace: z.enum(["balanced", "sprint"]).default("balanced"),
  automation: z.enum(["draft_only", "full", "research"]).optional(),
  autonomy: z.enum(["research", "draft", "send"]).optional(),
  smtpId: z.string().default(""),
  smtpAccountId: z.string().optional(),
  /** 邮箱池：多个发信邮箱轮流发 */
  smtpIds: z.array(z.string()).max(50).optional(),
  dailyCap: z.number().int().min(1).max(200).default(20),
  dailyCapCredits: z.number().int().min(0).max(100000).optional(),
  companyId: z.string().optional(),
  scoreThreshold: z.number().int().min(0).max(100).optional(),
  channels: z.array(z.string()).max(8).optional(),
  firstRoundMaps: z.boolean().default(false),
  marketPlan: marketPlanSchema.optional(),
});

export const POST = authed(async ({ t, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const b = parsed.data;
  /*
   * 品类词入库前先洗一遍。
   *
   * 真实案例：库里的买家类型是 `宠物连锁零售采购（Pet retail`（右括号被截断）。
   * 这种值一路流到搜索层，整句被当成参数发出去，Hunter 直接 400 invalid_input ——
   * 界面上只显示「请求被拒」，根本看不出是谁写坏了这个词。清洗保留括号里的字，
   * 只把配不上对的括号换成空格（"（Pet retail" → " Pet retail"）。
   */
  const buyerTypes = b.buyerTypes.map(cleanTerm).filter(Boolean);
  if (!buyerTypes.length) return Response.json({ error: "客户类型不能为空" }, { status: 400 });

  if (b.countries.length * buyerTypes.length > 48) {
    return Response.json({ error: "国家 × 客户类型的组合不能超过 48 个，请少选几个" }, { status: 400 });
  }

  const user = await t.me();
  if (!user) return Response.json({ error: "未登录" }, { status: 401 });
  const mode = normalizeBudgetMode(b.budgetMode);
  if (!mode) return Response.json({ error: "预算模式不正确" }, { status: 400 });
  const autonomy = b.autonomy ?? normalizeAutonomy(b.automation) ?? "draft";
  const cap = b.capCredits ?? (mode === "fixed" ? b.budgetValue : 0);
  const reserve = b.reserveCredits ?? (mode === "reserve" ? b.budgetValue : 0);
  const goal = b.goalQualifiedLeads ?? (mode === "goal" ? b.budgetValue : 0);
  const need = mode === "reserve" ? reserve + 1 : 1;
  if (user.credits < need) {
    return Response.json({ error: `积分不足：当前 ${user.credits}` }, { status: 402 });
  }

  if (autonomy === "send") {
    const gate = await autoSendGate(t);
    if (!gate.unlocked) return Response.json({ error: gate.message, code: "autosend_locked", gate }, { status: 403 });
  }

  const pool = [...new Set((b.smtpIds ?? []).filter(Boolean))];
  const primary = b.smtpAccountId || b.smtpId;
  if ((b.smtpId && b.smtpAccountId && b.smtpId !== b.smtpAccountId) || (primary && pool.length && !pool.includes(primary))) {
    return Response.json({ error: "主发件邮箱与邮箱池不一致，请重新选择" }, { status: 400 });
  }
  let smtpId = pool[0] || primary;
  if (autonomy === "send" && !smtpId) {
    const boxes = await t.smtpAccounts.list();
    if (boxes.length === 1) smtpId = boxes[0]!.id;
  }
  const smtpIds = JSON.stringify(pool.length ? pool : smtpId ? [smtpId] : []);
  const binding = await resolveCampaignBrand(t, { companyId: b.companyId, smtpId, smtpIds });
  if (!binding.company && !binding.needsSelection) return Response.json({ error: binding.reason }, { status: 400 });
  const plan = b.marketPlan;
  /*
   * 0128：计划里的买家类型是**原文**，而这里查的是**清洗后**的数组，两边口径必须一致。
   *
   * 反例（2026-12-04 工单）：AI 建议词被截到 20 字，正好切在全角括号中间 ——
   *   原文     「宠物用品批发分销商（采购自动喂食器、饮水」
   *   清洗后   「宠物用品批发分销商 采购自动喂食器、饮水」
   * `includes()` 必然 false，于是界面显示「计划已应用、可创建」，提交却报
   * 「市场计划与当前品牌、国家或买家类型不一致」。前端 `activePlan` 用的是原始值比较，
   * 所以它认这份计划有效 —— 两边规则不一致才是根因，这里统一到清洗后比较。
   */
  const planBuyer = plan ? cleanTerm(plan.buyerType) : "";
  if (plan && (plan.companyId !== binding.company?.id || !b.countries.includes(plan.country) || !buyerTypes.includes(planBuyer))) {
    return Response.json({ error: "市场计划与当前品牌、国家或买家类型不一致，请重新应用计划" }, { status: 400 });
  }
  const keywords = Array.isArray(b.keywords) ? b.keywords.join("\n") : b.keywords || "";

  const id = crypto.randomUUID();
  await t.atomic(async (s, tx) => {
    await s.campaigns.insert({
      id,
      status: "draft",
      countries: JSON.stringify(b.countries),
      buyerTypes: JSON.stringify(buyerTypes),
      keywords,
      excluded: b.excluded,
      product: b.product.trim(),
      budgetMode: mode === "reserve" ? "keep_balance" : mode === "goal" ? "qualified_leads" : "fixed_credits",
      budgetValue: mode === "goal" ? goal : mode === "reserve" ? reserve : cap || b.budgetValue,
      pace: b.pace,
      automation: legacyAutomation(autonomy),
      smtpId,
      smtpIds,
      dailyCap: b.dailyCap,
      createdAt: new Date(),
      companyId: b.companyId || "",
      reserveCredits: reserve || null,
      capCredits: cap || null,
      goalQualifiedLeads: goal || null,
      dailyCapCredits: b.dailyCapCredits ?? null,
      excludeDomains: JSON.stringify(b.excludeDomains ?? []),
      autonomy,
      scoreThreshold: clampThreshold(b.scoreThreshold),
      channels: JSON.stringify(parseChannelMix(b.channels)),
      firstRoundMaps: b.firstRoundMaps,
      ...(plan ? { cityPlan: JSON.stringify(parseCityPlan({ [cityPlanKey(plan.country)]: plan.cities })) } : {}),
    });
    const units = await ensureUnits(s, id, b.countries, buyerTypes);
    const plannedUnit = plan && units.find((unit) => unit.country === plan.country && unit.buyerType === plan.buyerType);
    if (plan && plannedUnit) {
      await appendEvent(s, tx, id, "market_plan_applied", { ...plan, unitId: plannedUnit.id });
      await appendEvent(s, tx, id, "search_plan", { unitId: plannedUnit.id, round: 0, queries: plan.keywords.map((keyword) => keyword.trim()).filter(Boolean) });
    }
  });

  return Response.json({ ok: true, id });
});
