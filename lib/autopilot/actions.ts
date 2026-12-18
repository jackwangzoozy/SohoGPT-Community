import { resolveCampaignBrand } from "@/lib/company-bind";
import { and, eq, inArray } from "drizzle-orm";
import { schema } from "@/lib/db";
import { tenant, type TenantRepos } from "@/lib/tenancy";
import { clampThreshold } from "@/lib/lead-score";
import { parseChannelMix } from "@/lib/markets";
import { jsonStringList, legacyAutomation, normalizeAutonomy, normalizeBudgetMode, normalizePace, resolveAutonomy as resolveAutonomyOf, resolveBudget, resolveEndCode } from "./budget";
import { mergeCityPlan, parseCityPlan } from "./city-plan";
import { endEvents } from "./end-reason";
import { addEvent } from "./events";
import { autoSendGate } from "./trust";

export type CampaignAction = "start" | "pause" | "resume" | "finish_pending" | "retry_email" | "stop" | "skip" | "adjust_budget" | "boost" | "top_up";

export type BudgetPatch = {
  companyId?: string;
  budgetMode?: string;
  budgetValue?: number;
  reserveCredits?: number;
  capCredits?: number;
  goalQualifiedLeads?: number;
  dailyCapCredits?: number;
  dailyCap?: number;
  pace?: string;
  autonomy?: string;
  scoreThreshold?: number;
  channels?: string[];
  /** 城市计划：{ "US": ["New Jersey", ...] }，按国家整份替换（没提到的国家保持原样） */
  cityPlan?: Record<string, string[]>;
};

async function releaseQueued(t: TenantRepos, campaignId: string, reason: string) {
  await t.emails.updateWhere(and(eq(schema.emails.campaignId, campaignId), eq(schema.emails.status, "queued"))!, {
    status: "draft",
    scheduledAt: null,
    error: reason,
  });
}

export async function ensureUnits(t: TenantRepos, campaignId: string, countries: string[], buyerTypes: string[]) {
  const existing = await t.campaignUnits.list({ where: eq(schema.campaignUnits.campaignId, campaignId) });
  if (existing.length) return existing;
  const now = new Date();
  for (const country of countries) {
    for (const buyerType of buyerTypes) {
      await t.campaignUnits.insert({
        id: crypto.randomUUID(),
        campaignId,
        country,
        buyerType,
        status: "pending",
        createdAt: now,
      });
    }
  }
  return t.campaignUnits.list({ where: eq(schema.campaignUnits.campaignId, campaignId) });
}

export async function applyCampaignAction(
  t: TenantRepos,
  userId: string,
  id: string,
  action: CampaignAction,
  target?: { unitId?: string; country?: string; buyerType?: string },
  budget?: BudgetPatch,
) {
  const c = await t.campaigns.get(id);
  if (!c) return { status: 404 as const, body: { error: "任务不存在" } };
  const countries = jsonStringList(c.countries);
  const buyerTypes = jsonStringList(c.buyerTypes);

  if (action === "start" || action === "resume" || (action === "top_up" && c.status === "done")) {
    const selected = budget?.companyId;
    if (selected && selected !== c.companyId && (c.status === "running" || (c.companyId && await t.companies.get(c.companyId)))) {
      return { status: 409 as const, body: { error: "任务已有品牌，请调整邮箱绑定；更换品牌请新建任务" } };
    }
    const binding = await resolveCampaignBrand(t, { ...c, companyId: selected ?? c.companyId });
    if (!binding.company) return { status: 409 as const, body: { error: binding.reason } };
  }

  if (action === "finish_pending") {
    if (c.status === "running" && c.finishOnly) return { status: 200 as const, body: { ok: true, status: "running" } };
    if (c.status !== "done" || c.pauseReason !== "done:goal") return { status: 409 as const, body: { error: "只有达标结束的任务可以处理剩余合格客户" } };
    const binding = await resolveCampaignBrand(t, c);
    if (!binding.company) return { status: 409 as const, body: { error: binding.reason } };
    const changed = await t.campaigns.updateWhere(and(eq(schema.campaigns.id, id), eq(schema.campaigns.status, "done"), eq(schema.campaigns.pauseReason, "done:goal"))!,
      { status: "running", pauseReason: "", finishOnly: true });
    if (!changed) {
      const current = await t.campaigns.get(id);
      return current?.status === "running" && current.finishOnly
        ? { status: 200 as const, body: { ok: true, status: "running" } }
        : { status: 409 as const, body: { error: "任务状态已变化，请刷新后重试" } };
    }
    await addEvent(userId, id, "resumed", { reason: "只处理已有合格客户，不寻找新客户" });
    return { status: 200 as const, body: { ok: true, status: "running" } };
  }

  /**
   * 达标收尾之后，「合格但查不到邮箱」的那批给一个专门的重开入口。
   *
   * finish_pending 只管 pending（还在补的那几家）；`no_email` 在 unwritten 口径里算 closed，
   * 所以待写信数归零 → 界面上 finish_pending 的按钮根本不出现，
   * 那 9 家（2026-11-27 慢食碗任务）就永远留在「查不到邮箱」里，没有任何再试的入口。
   *
   * 这里把它们从 no_email 退回 need_contact、清掉官网补邮箱的尝试次数，
   * 并记一条 email_retry 事件当水位线：tick 只认这条之后的尝试记录，等于给它们重开一轮补邮箱。
   */
  if (action === "retry_email") {
    /**
     * 以前只允许 `done:goal`。问题是：只服务故障挂起的任务也会收尾（挂起算 closed），
     * 但它可能因为预算/手动停止收尾，于是「继续补邮箱」的入口在页面上根本不出现 ——
     * 这批客户就永远没有第二次机会。现在只要任务已经结束，用户就可以主动重开。
     */
    if (c.status !== "done") {
      return { status: 409 as const, body: { error: "任务还没结束，补邮箱会自己继续；不用点这里" } };
    }
    const binding = await resolveCampaignBrand(t, c);
    if (!binding.company) return { status: 409 as const, body: { error: binding.reason } };
    const stalled = and(eq(schema.campaignJobs.campaignId, id), eq(schema.campaignJobs.qualified, true),
      eq(schema.campaignJobs.emailId, ""), inArray(schema.campaignJobs.status, ["no_email", "need_contact"]))!;
    const stuck = await t.campaignJobs.list({ where: stalled, limit: 200 });
    if (stuck.length) {
      await t.campaignJobs.updateWhere(stalled, { status: "need_contact", websiteContactAttempts: 0, websiteContactNextAt: null });
    }
    const changed = await t.campaigns.updateWhere(
      and(eq(schema.campaigns.id, id), eq(schema.campaigns.status, "done"))!,
      { status: "running", pauseReason: "", finishOnly: true },
    );
    if (!changed) {
      const current = await t.campaigns.get(id);
      return current?.status === "running"
        ? { status: 200 as const, body: { ok: true, status: "running", count: stuck.length } }
        : { status: 409 as const, body: { error: "任务状态已变化，请刷新后重试" } };
    }
    await addEvent(userId, id, "email_retry", { count: stuck.length });
    return { status: 200 as const, body: { ok: true, status: "running", count: stuck.length } };
  }

  if (action === "start" || action === "resume") {
    if (c.status === "running") return { status: 200 as const, body: { ok: true, status: "running" } };
    if (c.status === "done") {
      // 手动停止的可以继续（0051）；预算用完、达成目标结束的要追加预算，不能直接继续
      const resolved = resolveBudget(c);
      const code = resolveEndCode({ status: c.status, pauseReason: c.pauseReason || "", events: await endEvents(t, [id]).then((m) => m.get(id)), mode: resolved.mode, capCredits: resolved.capCredits, creditsSpent: c.creditsSpent });
      if (action !== "resume" || code !== "stopped") {
        return { status: 409 as const, body: { error: code === "budget" ? "预算已用完，请点“追加预算”接着跑" : "任务已结束，请新建任务" } };
      }
    } else if (action === "resume" && c.status !== "paused") {
      return { status: 409 as const, body: { error: "只有暂停中或手动停止的任务可以继续" } };
    }
    await ensureUnits(t, id, countries, buyerTypes);
    const changed = await t.campaigns.updateWhere(and(eq(schema.campaigns.id, id), eq(schema.campaigns.status, c.status), eq(schema.campaigns.companyId, c.companyId))!, {
      status: "running", companyId: budget?.companyId ?? c.companyId, pauseReason: "", ...(c.startedAt ? {} : { startedAt: new Date() }),
      // 手动继续等于「重新给它机会」：不清零的话，因连续失败暂停的任务一继续就被判 3>=3 立刻再停
      failureStreak: 0,
    });
    if (!changed) return { status: 409 as const, body: { error: "任务已变化，请刷新后重试" } };
    await addEvent(userId, id, action === "resume" ? "resumed" : "started", { countries, buyerTypes });
    return { status: 200 as const, body: { ok: true, status: "running" } };
  }

  if (action === "pause") {
    if (c.status !== "running") return { status: 200 as const, body: { ok: true, status: c.status } };
    await tenant(userId).atomic(async (s) => {
      const changed = await s.campaigns.updateWhere(and(eq(schema.campaigns.id, id), eq(schema.campaigns.status, "running"))!, {
        status: "paused",
        pauseReason: "user",
      });
      if (!changed) return;
      await releaseQueued(s, id, "任务已暂停，已退回草稿");
    });
    await addEvent(userId, id, "paused", { by: "user", reason: "由你手动操作" });
    return { status: 200 as const, body: { ok: true, status: "paused" } };
  }

  /** 预算用完而结束的固定预算任务：追加积分后接着跑，线索和进度都保留。 */
  if (action === "top_up") {
    const amount = Math.floor(Number(budget?.budgetValue) || 0);
    if (amount < 1 || amount > 100000) return { status: 400 as const, body: { error: "追加积分 1–100000" } };
    const resolved = resolveBudget(c);
    // 已结束的（预算用完或手动停止）追加后都接着跑，线索和进度保留
    if (resolved.mode !== "fixed") return { status: 409 as const, body: { error: "只有“固定积分预算”的任务可以追加预算" } };
    const cap = Math.max(resolved.capCredits, c.creditsSpent) + amount;
    const changed = await t.campaigns.updateWhere(and(eq(schema.campaigns.id, id), eq(schema.campaigns.status, c.status), eq(schema.campaigns.companyId, c.companyId))!, {
      capCredits: cap,
      budgetValue: cap,
      ...(c.status === "done" ? { status: "running", companyId: budget?.companyId ?? c.companyId, pauseReason: "" } : {}),
    });
    if (!changed) return { status: 409 as const, body: { error: "任务已变化，请刷新后重试" } };
    await addEvent(userId, id, "budget_adjusted", { topUp: amount, capCredits: cap });
    return { status: 200 as const, body: { ok: true, capCredits: cap, status: c.status === "done" ? "running" : c.status } };
  }

  if (action === "adjust_budget") {
    const patch: Record<string, unknown> = {};
    if (budget?.pace) patch.pace = normalizePace(budget.pace);
    if (budget?.dailyCap && budget.dailyCap > 0) patch.dailyCap = budget.dailyCap;
    if (budget?.dailyCapCredits != null) patch.dailyCapCredits = budget.dailyCapCredits;
    if (budget?.reserveCredits != null) patch.reserveCredits = budget.reserveCredits;
    if (budget?.capCredits != null) patch.capCredits = budget.capCredits;
    if (budget?.goalQualifiedLeads != null) patch.goalQualifiedLeads = budget.goalQualifiedLeads;
    if (budget?.autonomy) {
      const autonomy = normalizeAutonomy(budget.autonomy);
      if (autonomy === "send" && resolveAutonomyOf(c) !== "send") {
        const gate = await autoSendGate(t);
        if (!gate.unlocked) return { status: 403 as const, body: { error: gate.message, code: "autosend_locked" } };
      }
      if (autonomy) {
        patch.autonomy = autonomy;
        patch.automation = legacyAutomation(autonomy);
      }
    }
    /**
     * 本次请求想切成哪个模式：只有 body 里带了 budgetMode 才算「切模式」。
     * ⚠️ 不能写成 `normalizeBudgetMode(budget?.budgetMode) ?? ...`：它对 undefined / "" 返回的是
     * "fixed"（见 budget.ts 的兼容分支），永远不会落到 null，于是回退那一半成了死代码，
     * 结果是保留余额 / 合格线索目标被一律当成固定预算写进 capCredits —— 界面上改了数，实际限额没变。
     */
    const requestedMode = budget?.budgetMode ? normalizeBudgetMode(budget.budgetMode) : null;
    if (requestedMode) {
      patch.budgetMode = requestedMode === "reserve" ? "keep_balance" : requestedMode === "goal" ? "qualified_leads" : "fixed_credits";
    }
    if (budget?.budgetValue && budget.budgetValue > 0) {
      patch.budgetValue = budget.budgetValue;
      /**
       * resolveBudget 里 reserveCredits / capCredits / goalQualifiedLeads **优先于** budgetValue，
       * 而建任务时这三列已经写死（非空）。所以只改 budgetValue 等于没改 ——
       * 详情页「调整预算」以前就是这么失效的。这里按「本次要切到的模式，否则任务当前模式」同步到对应那一列。
       */
      const mode = requestedMode ?? (c.budgetMode ? normalizeBudgetMode(c.budgetMode) : null) ?? "fixed";
      if (mode === "reserve") patch.reserveCredits = budget.budgetValue;
      else if (mode === "goal") patch.goalQualifiedLeads = budget.budgetValue;
      else patch.capCredits = budget.budgetValue;
    }
    if (budget?.scoreThreshold != null) patch.scoreThreshold = clampThreshold(budget.scoreThreshold);
    if (budget?.channels) patch.channels = JSON.stringify(parseChannelMix(budget.channels));
    // 城市计划：用户在界面上改的这几个国家合进整份计划，没提到的国家原样保留 ——
    // 轮次是 `1 + ceil(词数/2) × 城市数`，改完立刻按新城市数往下翻（已翻过的轮次不会倒退）
    if (budget?.cityPlan) {
      const merged = mergeCityPlan(parseCityPlan(c.cityPlan), parseCityPlan(budget.cityPlan));
      patch.cityPlan = JSON.stringify(merged);
    }
    if (!Object.keys(patch).length) return { status: 400 as const, body: { error: "没有要调整的预算" } };
    await t.campaigns.update(id, patch);
    await addEvent(userId, id, "budget_adjusted", patch);
    return { status: 200 as const, body: { ok: true } };
  }

  if (action === "boost") {
    const units = await ensureUnits(t, id, countries, buyerTypes);
    const unit =
      units.find((u) => target?.unitId && u.id === target.unitId) ??
      units.find((u) => target?.country && target.buyerType && u.country === target.country && u.buyerType === target.buyerType);
    if (!unit) return { status: 404 as const, body: { error: "市场单元不存在" } };
    if (unit.status === "skipped") return { status: 409 as const, body: { error: "已跳过的单元请先恢复后再加量" } };
    const boost = (unit.boost || 0) + 1;
    await t.campaignUnits.updateWhere(and(eq(schema.campaignUnits.id, unit.id), eq(schema.campaignUnits.campaignId, id))!, { boost });
    await addEvent(userId, id, "boosted", { unitId: unit.id, country: unit.country, buyerType: unit.buyerType, boost });
    return { status: 200 as const, body: { ok: true, unitId: unit.id, boost } };
  }

  if (action === "stop") {
    if (c.status === "done") return { status: 200 as const, body: { ok: true, status: "done" } };
    await tenant(userId).atomic(async (s) => {
      await s.campaigns.updateWhere(and(eq(schema.campaigns.id, id), inArray(schema.campaigns.status, ["running", "paused", "draft"]))!, {
        status: "done",
        pauseReason: "stopped",
      });
      await releaseQueued(s, id, "任务已停止，已退回草稿");
    });
    await addEvent(userId, id, "stopped", { by: "user" });
    return { status: 200 as const, body: { ok: true, status: "done" } };
  }

  const units = await ensureUnits(t, id, countries, buyerTypes);
  const unit =
    units.find((u) => target?.unitId && u.id === target.unitId) ??
    units.find((u) => target?.country && target.buyerType && u.country === target.country && u.buyerType === target.buyerType && u.status !== "skipped") ??
    units.find((u) => u.status === "pending");
  if (!unit) return { status: 409 as const, body: { error: "没有可跳过的市场单元" } };
  if (unit.status !== "skipped") {
    await t.campaignUnits.updateWhere(and(eq(schema.campaignUnits.id, unit.id), eq(schema.campaignUnits.campaignId, id))!, {
      status: "skipped",
    });
  }
  await addEvent(userId, id, "skipped", { unitId: unit.id, country: unit.country, buyerType: unit.buyerType });
  return { status: 200 as const, body: { ok: true, unitId: unit.id, country: unit.country, buyerType: unit.buyerType } };
}
