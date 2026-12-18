/**
 * call_actor / run_channel 的编排：预检（schema、预算、频控、复用）→ 预留额度 → 启动 → 等待/轮询
 * → 取数据集 → 原始快照落库 → 线索入库 →（失败时）换备用 actor。
 *
 * 预检在“请用户确认”之前做一次（不合法的参数不打扰用户），确认之后执行前再做一次（等待确认期间
 * 额度可能被别的任务占用），真正的额度扣减在持有用户行锁的事务里完成，并发请求不会一起超额。
 */
import { aiPickCompanies, type SearchHit } from "./ai-discovery";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import { asSystem, tenant } from "@/lib/tenancy";
import { addCredits, spendCredits } from "@/lib/billing";
import { log } from "@/lib/logger";
import { sleep } from "@/lib/throttle";
import { apifyAccountConcurrency } from "@/lib/api-center/scheduler";
import { getAccountWithKey } from "@/lib/api-center/accounts";
import { resolveProviderKey } from "@/lib/api-center/runtime";
import { settleAccountResource } from "@/lib/api-center/request-pool";
import { recordUsage } from "@/lib/api-center/quota";
import * as P from "./provider";
import { fillCustomsWebsites } from "@/lib/autopilot/customs-website";
import { applyExecContacts, applyIdentityLookup } from "./exec-apply";
import { actorResultIssue } from "./result-issue";
import { canonical, describeIssues, schemaToParams, validateInput } from "./schema";
import {
  CHANNELS,
  CUSTOM_CHANNEL,
  actorRef,
  channelById,
  channelOfActor,
  missingParams,
  publicUrlError,
  specOf,
  stepSpecOf,
  isStepActor,
  STEP_IDENTITY,
  WHATSAPP_VERIFY,
  DECISION_MAKERS,
  type Channel,
  type ChannelParams,
} from "./catalog";
import { ACTIVE, COMPUTE_BUFFER_USD, actorLimits, clampCallBudget, committedUsd, creditsFor, estimateCost, guessItems, usageOf } from "./budget";
import { applyDecisionMakers, applyPeopleFromSearch, applyWhatsappChecks, candidateFromPick, extract, importCandidates, productKeywords } from "./leads";
import { applyLeadReport } from "@/lib/apply-research";
import { addEvent } from "@/lib/autopilot/events";
import { apifyCapacity } from "./capacity";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const r2 = (v: number) => Math.round(v * 100) / 100;
const ceil2 = (v: number) => Math.ceil(v * 100) / 100;
const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

export type Fail = { ok: false; error: string; data?: Json };
export type Ok<T> = { ok: true; data: T };
const fail = (error: string, data?: Json): Fail => ({ ok: false, error, data });

export type Plan = {
  actorId: string;
  channel: Channel;
  input: Json;
  params: ChannelParams | null;
  budgetUsd: number;
  estimatedUsd: number;
  basis: string;
  items: number;
  pricingNote: string;
  credits: number;
  used24h: number;
  warnings: string[];
};

export type CallRequest = {
  actorId: string;
  input: unknown;
  budgetUsd?: number;
  channel?: string;
  params?: ChannelParams;
  force?: boolean;
};

type RunRow = typeof schema.actorRuns.$inferSelect;

function altHint(channel: Channel, actorId: string) {
  const others = channel.actors.filter((a) => a.actorId.toLowerCase() !== actorId.toLowerCase());
  if (others.length) return `可改用同渠道的备用 actor：${others.map((a) => a.actorId).join("、")}（或用 run_channel 让系统自动选择）。`;
  return "可以用 search_actors 换一个同类 actor。";
}

function providerFail(e: unknown, channel: Channel, actorId: string): Fail {
  if (e instanceof P.ProviderError) {
    const tail = e.code === "not_found" || e.code === "upstream" ? altHint(channel, actorId) : "";
    return fail(`${e.message}${tail}`, { code: e.code, unavailable: e.retryable });
  }
  log.error("actor provider error", e);
  return fail("采集平台调用失败，请稍后重试。", { code: "upstream", unavailable: true });
}

/** 预检：不启动、不扣费。返回执行计划或可读错误（模型据此自行修正参数）。 */
export async function planCall(userId: string, req: CallRequest): Promise<Ok<Plan> | Fail> {
  const l = actorLimits();
  const id = P.normalizeActorId(req.actorId);
  if (!id) return fail("actorId 格式不对，应为 `作者/名称`，例如 search_actors 返回的 actorId。");
  const actorId = P.displayActorId(id);
  const t = tenant(userId);

  const mine = await t.userActors.find(eq(schema.userActors.actorId, actorId));
  const channel =
    channelById(req.channel ?? "") ?? (mine ? channelById(mine.channel) : undefined) ?? channelOfActor(actorId) ?? CUSTOM_CHANNEL;

  let detail: P.ActorDetail;
  try {
    detail = await P.getActorDetail(actorId);
  } catch (e) {
    return providerFail(e, channel, actorId);
  }
  if (detail.deprecated) return fail(`该 actor 已被作者标记为弃用。${altHint(channel, actorId)}`, { unavailable: true });

  const template = obj(mine ? parseJson(mine.inputTemplate) : null);
  const input = { ...template, ...obj(req.input) };
  if (req.input !== undefined && (typeof req.input !== "object" || req.input === null || Array.isArray(req.input))) {
    return fail("input 必须是 JSON 对象（键为该 actor 的输入字段）。先调用 fetch_actor_details 查看字段。");
  }
  const v = validateInput(detail.inputSchema, input);
  if (!v.ok) {
    return fail(describeIssues(v.issues), { issues: v.issues, expected: schemaToParams(detail.inputSchema, 40).fields });
  }

  // 第 10/14/15 步的三个 actor 不在渠道目录里（见 catalog.ts 的 STEP_ACTORS），单独取 spec
  const spec = specOf(channel, actorId) ?? stepSpecOf(actorId);
  const p = req.params ? { ...req.params, limit: req.params.limit ?? 10 } : null;
  const guessed = p && spec ? { n: spec.items(p), explicit: true } : guessItems(input, 50);
  let items = Math.max(1, Math.min(l.maxItems, guessed.n));
  const unit = detail.pricing.unitUsd ?? spec?.unitUsd ?? (mine && mine.unitUsd > 0 ? mine.unitUsd : null);
  const warnings: string[] = [];

  if (req.budgetUsd !== undefined && !(typeof req.budgetUsd === "number" && Number.isFinite(req.budgetUsd))) {
    return fail("budgetUsd 必须是数字（美元），例如 0.5。");
  }
  const draft = estimateCost(detail.pricing, unit, items, l.perCallUsd);
  /**
   * 并发额度按**池子里真能用的账户**现算（见 `capacity.ts`），不用环境变量的固定值：
   * 固定 10 会打到平台 402，固定 3 又会浪费多账户容量。
   */
  const cap = await apifyCapacity();
  const asked = req.budgetUsd ?? Math.min(l.perCallUsd, Math.max(l.minUsd, ceil2(draft.estimatedUsd * 1.5)));
  const clamped = clampCallBudget(asked, l);
  const budgetUsd = r2(clamped.budgetUsd);
  const limits = { perCallUsd: l.perCallUsd, perDayUsd: l.perDayUsd, maxConcurrent: cap.total, minUsd: l.minUsd };
  if (clamped.note) warnings.push(clamped.note);
  if (budgetUsd > l.perCallUsd) {
    return fail(`预算 $${budgetUsd} 超过单次上限 $${l.perCallUsd}。请把 budgetUsd 降到 ${l.perCallUsd} 以内，或减少结果数量。`, {
      limits,
      suggestion: { budgetUsd: l.perCallUsd },
    });
  }
  let est = estimateCost(detail.pricing, unit, items, budgetUsd);
  if (est.known && est.estimatedUsd > budgetUsd && !guessed.explicit && unit) {
    // 没指定数量：按预算收紧 maxItems，而不是报错
    items = Math.max(1, Math.floor((budgetUsd - COMPUTE_BUFFER_USD) / unit));
    est = estimateCost(detail.pricing, unit, items, budgetUsd);
    warnings.push(`未指定结果数量，按预算限制为最多 ${items} 条`);
  }
  if (est.known && est.estimatedUsd > budgetUsd) {
    const maxItems = unit ? Math.max(1, Math.floor((budgetUsd - 0.02) / unit)) : undefined;
    return fail(
      `预估花费 $${est.estimatedUsd}（${est.basis}）超过预算 $${budgetUsd}。请减少数量${maxItems ? `（约 ${maxItems} 条以内）` : ""}，或把 budgetUsd 提高到 ${Math.min(l.perCallUsd, ceil2(est.estimatedUsd))}（单次上限 $${l.perCallUsd}）。`,
      { limits, estimate: est, suggestion: { budgetUsd: Math.min(l.perCallUsd, ceil2(est.estimatedUsd)), maxItems } },
    );
  }

  const u = await usageOf(t);
  const remaining = r2(l.perDayUsd - u.used24h);
  if (budgetUsd > remaining) {
    if (remaining >= l.minUsd) {
      return fail(
        `近 24 小时采集额度剩余 $${remaining}（已用 $${u.used24h} / 上限 $${l.perDayUsd}），不够本次预算 $${budgetUsd}。可以把 budgetUsd 降到 ${remaining} 并减少数量后重试。`,
        { limits, used24h: u.used24h, suggestion: { budgetUsd: remaining } },
      );
    }
    return fail(
      `近 24 小时采集额度剩余 $${remaining}（已用 $${u.used24h} / 上限 $${l.perDayUsd}），低于平台单次至少 $${l.minUsd.toFixed(2)}。请明天再试，或请管理员调高每日上限。`,
      { limits, used24h: u.used24h },
    );
  }
  // 并发满了不拦：executePlan 会排队等前面的 run 结束。只在预检里提醒一句，别让用户以为要手动重试
  if (u.running >= cap.total) {
    warnings.push(`现在有 ${u.running} 个采集任务在跑（并发上限 ${cap.total}：${cap.detail}），启动后会先排队等它们结束，最多等 ${Math.round(queueWaitMs() / 1000)} 秒。`);
  }

  const credits = creditsFor(budgetUsd, l);
  if (credits) {
    const me = await t.me();
    const have = me?.credits ?? 0;
    if (have < credits) {
      const affordable = Math.floor((have / l.creditsPerUsd) * 100) / 100;
      return fail(
        affordable >= l.minUsd
          ? `积分不足：本次预算需预扣 ${credits} 积分，你还有 ${have}。可以把 budgetUsd 降到 ${affordable} 以内，或先充值。`
          : `积分不足：本次需要预扣 ${credits} 积分，你还有 ${have}。请先充值后再采集。`,
        { credits: { need: credits, have }, suggestion: affordable >= l.minUsd ? { budgetUsd: affordable } : undefined },
      );
    }
  }

  if (!req.force && l.reuseHours > 0) {
    const since = new Date(Date.now() - l.reuseHours * 3600_000);
    const key = canonical(input);
    const prev = (
      await t.actorRuns.list({
        where: and(eq(schema.actorRuns.actorId, actorId), eq(schema.actorRuns.status, "SUCCEEDED"), gte(schema.actorRuns.createdAt, since)),
        orderBy: desc(schema.actorRuns.createdAt),
        limit: 20,
      })
    ).find((r) => canonical(parseJson(r.input)) === key);
    if (prev) {
      return fail(
        `最近 ${l.reuseHours} 小时内已用相同参数跑过（运行 ${prev.id}，导入新增 ${prev.importedAdded} / 更新 ${prev.importedUpdated}），为避免重复花钱没有再次启动。用 get_actor_run 查看那次的结果；确实需要重采请加 force: true。`,
        { reuseRunId: prev.id },
      );
    }
  }

  if (!detail.inputSchema) warnings.push("该 actor 没有声明输入 schema，参数无法预先校验");
  if (!est.known) warnings.push("计费方式未知，按预算上限估算");
  if (detail.pricing.model === "FLAT_PRICE_PER_MONTH") warnings.push("该 actor 按月租用，未订阅会启动失败（不扣费）");

  return {
    ok: true,
    data: {
      actorId,
      channel,
      input,
      params: p,
      budgetUsd,
      estimatedUsd: est.estimatedUsd,
      basis: est.basis,
      items,
      pricingNote: detail.pricing.note,
      credits,
      used24h: u.used24h,
      warnings,
    },
  };
}

/** 渠道级预检：通用参数 → 默认 actor 的输入；默认 actor 不可用时自动换备用 */
export async function planChannel(
  userId: string,
  req: { channel: string; params: ChannelParams; budgetUsd?: number; force?: boolean },
  skip: string[] = [],
): Promise<Ok<Plan> | Fail> {
  const ch = channelById(req.channel);
  if (!ch || ch.id === "custom") return fail(`未知渠道 ${req.channel}。可用：${CHANNELS.map((c) => c.id).join(" / ")}（list_channels 有说明）。`);
  const miss = missingParams(ch, req.params);
  if (miss.length) return fail(`「${ch.label}」渠道缺少参数：${miss.join("、")}。`);
  for (const u of req.params.urls ?? []) {
    const err = publicUrlError(u);
    if (err) return fail(err);
  }
  // skip 两种来源：本次已经试过的 actorId，和「这组参数下不适用」的 actor（比如要求浏览器渲染时的静态引擎）
  const actors = ch.actors.filter((a) => !skip.includes(a.actorId) && !a.skip?.(req.params));
  if (!ch.actors.length) {
    return fail(`「${ch.label}」渠道没有预置 actor（这类数据源变化快）。请先 search_actors("${ch.discover ?? ch.label}") 挑一个评分高、计费清楚的，再 fetch_actor_details 查看参数，最后 call_actor（channel 填 "${ch.id}"）。`, {
      discover: ch.discover,
    });
  }
  if (!actors.length) return fail(`「${ch.label}」渠道的默认和备用数据源都不可用，请稍后重试或用 search_actors 换一个。`, { unavailable: true });
  const params = { ...req.params, limit: req.params.limit ?? 10 };
  let last: Fail | undefined;
  for (const spec of actors) {
    const r = await planCall(userId, { actorId: spec.actorId, input: spec.build(params), budgetUsd: req.budgetUsd, channel: ch.id, params, force: req.force });
    if (r.ok) {
      if (spec.role === "fallback") r.data.warnings.push("默认数据源暂不可用，已改用备用数据源");
      return r;
    }
    last = r;
    if (!r.data?.unavailable) return r; // 参数/预算类错误：换 actor 也没用
  }
  return last ?? fail("没有可用的数据源");
}

/** 确认对话框里的说明 */
export function planNote(plan: Plan) {
  const l = actorLimits();
  const parts = [
    `${plan.channel.label}：预估 $${plan.estimatedUsd}（${plan.basis}），本次上限 $${plan.budgetUsd}。`,
    `近 24 小时已用 $${plan.used24h} / $${l.perDayUsd}。`,
    plan.credits ? `将预扣 ${plan.credits} 积分，结束后按实际花费退回多余部分。` : "",
    plan.warnings.length ? `注意：${plan.warnings.join("；")}。` : "",
    "确认后才会启动，可能需要几分钟。",
  ];
  return parts.filter(Boolean).join("");
}

export type RunMeta = { origin: "chat" | "manual" | "autopilot"; conversationId?: string; callId?: string; fallbackOf?: string; waitSecs?: number;
  /** 定向背调只保留数据集与结算，不把候选搜索结果导成新客户。 */
  researchCustomerId?: string };

/** 测试可替换启动调用。生产始终走采集平台。 */
export const actorStart = {
  run: P.startRun,
};

/**
 * 并发满了先排队等多久（秒）。
 *
 * 「并发占满」不是用户的问题，也不是故障 —— 等前面那个 run 结束就能起。
 * 直接报“请稍后再试”等于把一次本可以自动完成的任务变成一次人工重试，托管任务还会白跑一轮。
 * 所以这里排队：默认最多等 30 秒（tick 有自己的时间预算，超了下一轮再来）。
 * 设 0 可以关掉排队（测试/极端保守部署）。
 *
 * 读的时候才算，不在模块加载时快照：测试要能把它调小，运维改环境变量也不该要求重启
 * （2026-11-30 之前这里是模块级 const，测试里改 ACTOR_QUEUE_WAIT_SECS 完全不生效）。
 */
export const queueWaitMs = () => Math.max(0, Number(process.env.ACTOR_QUEUE_WAIT_SECS ?? 30) * 1000);

/**
 * 采集平台**账户级**并发是否已满。
 *
 * 本地闸门是按租户算的，平台的并发限制是按账户算的。多租户共用一个账户时，
 * 只按本地租户数判断会出现「本地还有名额、平台已经占满」——启动直接失败，用户只看到“服务不可用”。
 * 这里在看得到账户时补一道核对；看不到账户（仍用环境变量）就跳过，退回原来的行为。
 */
async function apifyAccountFull(): Promise<boolean> {
  try {
    const cand = await resolveProviderKey("apify");
    if (!cand || cand.source !== "account" || !cand.accountId) return false;
    const found = await getAccountWithKey(cand.accountId);
    if (!found) return false;
    return (await apifyAccountConcurrency(found.account)).full;
  } catch {
    // 账户表不可用不能变成「采集全停」：当作没满，交给平台侧自己拒绝
    return false;
  }
}

/** 执行：预留额度（行锁）→ 启动 → 等一会儿 → 结束则导入。返回运行摘要。 */
export async function executePlan(userId: string, plan: Plan, meta: RunMeta): Promise<Ok<RunSummary> | Fail> {
  const l = actorLimits();
  const t = tenant(userId);
  const id = crypto.randomUUID();
  if (meta.researchCustomerId && !(await t.customers.get(meta.researchCustomerId))) return fail("定向背调的客户不存在，本次未启动");
  if (meta.researchCustomerId && plan.actorId.toLowerCase() !== "apify/google-search-scraper") return fail("定向公司背调只允许指定的搜索服务，本次未启动");
  /**
   * 并发额度现算：可用账户 × 每账户并发，再按 `SOHOGPT_APIFY_MAX_CONCURRENCY` 封顶。
   * 一个账户都没有时直接说清楚原因，别让用户看到「并发上限 0」这种推导不出来的话。
   */
  const cap = await apifyCapacity();
  if (cap.total <= 0) return fail(`采集服务暂时不可用：${cap.detail}。请到 API 管理中心添加或恢复账户。`);

  // 本租户并发已满：排队等前面结束，而不是让调用方立刻重试
  /**
   * `queuedAt` 只在**确实等过**的时候写（第一次发现没名额的那一刻）。
   * 排队时长 = 落库的 createdAt − queuedAt；没等过就留 null，不写 0 假装测过
   * （历史数据也是 null，统计 p50/p95 时算「未知」，见 drizzle/0060）。
   */
  let queuedAt: Date | null = null;
  if (queueWaitMs() > 0) {
    const deadline = Date.now() + queueWaitMs();
    while (Date.now() < deadline) {
      const u = await usageOf(t).catch(() => null);
      // 本地有名额还不够：同一账户可能被别的租户占着，两边都要有空才起
      if (!u || (u.running < cap.total && !(await apifyAccountFull()))) break;
      queuedAt ??= new Date();
      await sleep(800);
    }
  }

  const reserved = await t.atomic(async (s, tx): Promise<Fail | null> => {
    // 串行化同一用户的并发启动：拿到行锁后再算额度
    await tx.execute(sql`select ${schema.users.id} from ${schema.users} where ${schema.users.id} = ${userId} for update`);
    const u = await usageOf(s);
    if (u.used24h + plan.budgetUsd > l.perDayUsd + 1e-9) return fail(`近 24 小时采集额度不足（已用 $${u.used24h} / $${l.perDayUsd}），本次未启动。`);
    if (u.running >= cap.total) {
      const waited = queueWaitMs() > 0 ? `已经排队等了 ${Math.round(queueWaitMs() / 1000)} 秒仍没空出来，` : "";
      return fail(
        `已有 ${u.running} 个采集任务在运行（并发上限 ${cap.total}：${cap.detail}），${waited}本次未启动。` +
          "可以用 get_actor_run 看进度，等它们结束后重试；要加容量请在 API 管理中心补充采集账户" +
          "（每账户并发由平台并发与内存池共同决定，可用 APIFY_MAX_CONCURRENT_PER_ACCOUNT / APIFY_ACCOUNT_MEMORY_MB 调整）。",
      );
    }
    if (plan.credits && !(await spendCredits(userId, plan.credits, `采集预扣：${plan.channel.label}（上限 $${plan.budgetUsd}）`, tx))) {
      return fail("积分不足，本次未启动。");
    }
    await s.actorRuns.insert({
      id,
      actorId: plan.actorId,
      channel: plan.channel.id,
      origin: meta.origin,
      conversationId: meta.conversationId ?? "",
      callId: meta.callId ?? "",
      status: "STARTING",
      input: JSON.stringify(plan.input),
      params: JSON.stringify(meta.researchCustomerId ? { _researchCustomerId: meta.researchCustomerId } : plan.params ?? {}),
      budgetUsd: plan.budgetUsd,
      estimatedUsd: plan.estimatedUsd,
      fallbackOf: meta.fallbackOf ?? "",
      queuedAt,
      createdAt: new Date(),
    });
    return null;
  });
  if (reserved) return reserved;

  let run: P.ProviderRun;
  try {
    run = await actorStart.run(plan.actorId, plan.input, {
      maxTotalChargeUsd: plan.budgetUsd,
      maxItems: plan.items,
      timeoutSecs: l.timeoutSecs,
      waitSecs: meta.waitSecs ?? l.waitSecs,
    });
  } catch (e) {
    // 启动超时可能是平台已经收下请求、只是响应没回来。不能记成未启动/$0，也不能马上换备用。
    if (e instanceof P.ProviderError && e.code === "timeout") {
      const error = "启动请求超时，无法确认是否已经开始。额度按上限计，未自动换备用。";
      await t.actorRuns.update(id, { status: "LOST", error, imported: true, finishedAt: new Date() });
      return fail(`${error}请到采集平台核对后再决定是否重试。`, { code: "timeout", unknownStart: true, runId: id });
    }
    const f = providerFail(e, plan.channel, plan.actorId);
    await t.actorRuns.update(id, { status: "START_FAILED", error: f.error.slice(0, 500), actualUsd: 0, imported: true, finishedAt: new Date() });
    if (plan.credits) await refund(userId, plan.credits, "采集未启动，退回预扣");
    // 渠道任务：默认数据源明确启动失败 → 换备用（同一份确认、同一个预算）
    if (f.data?.unavailable && plan.params && !meta.researchCustomerId) {
      const fb = await planChannel(userId, { channel: plan.channel.id, params: plan.params, budgetUsd: plan.budgetUsd, force: true }, [plan.actorId]);
      if (fb.ok) {
        fb.data.warnings.push(`原数据源启动失败（${f.error.slice(0, 80)}），已自动换备用`);
        return executePlan(userId, fb.data, { ...meta, fallbackOf: id });
      }
    }
    return fail(f.error, { ...f.data, runId: id });
  }

  /**
   * 没有归属账户 = 用的是环境变量那把 Key（没登记成账户）。
   * 这种 run 后续读取只能退回轮换，读到别人的账户会 403 —— 记一条 warn 留痕，
   * 别等到「结果读不出来」时再回头猜是谁起的（2026-11-25）。
   */
  if (!run.accountId) log.warn("[actors] 这个 run 没有归属账户（环境变量 Key），后续读取只能轮换", { providerRunId: run.runId, actor: plan.actorId });

  await t.actorRuns.update(id, {
    providerRunId: run.runId,
    status: run.status,
    datasetId: run.datasetId,
    // 记下「哪个独立账户起的这个 run」：账户级并发核对与费用归因都靠它
    ...(run.accountId ? { apiAccountId: run.accountId } : {}),
    actualUsd: P.TERMINAL.has(run.status) ? run.usageUsd : null,
    finishedAt: P.TERMINAL.has(run.status) ? new Date() : null,
  });
  if (P.TERMINAL.has(run.status)) await finalizeRun(userId, id);
  const summary = await summarize(userId, id);
  return summary ? { ok: true, data: { ...summary, warnings: plan.warnings } } : fail("运行记录丢失");
}

async function refund(userId: string, credits: number, note: string) {
  if (credits <= 0) return;
  await tenant(userId)
    .atomic((_s, tx) => addCredits(tx, userId, credits, "refund", note))
    .catch((e: unknown) => log.error("actor refund failed", e));
}

const RAW_ITEMS = 50;
const RAW_BYTES = 200_000;
const IMPORT_LIMIT = 500;
/** 运行活了这么久还读不出结果，就按失败收尾，别再每 10 秒重试一次（Apify 的 run 正常几分钟就结束） */
const STALE_RUN_MS = 3 * 60 * 60_000;

async function pickFromSearch(t: ReturnType<typeof tenant>, items: unknown[], params: unknown) {
  const hits: SearchHit[] = [];
  for (const raw of items) {
    const row = obj(raw);
    for (const r of Array.isArray(row.organicResults) ? (row.organicResults as unknown[]) : []) {
      const o = obj(r);
      const url = typeof o.url === "string" ? o.url : "";
      if (url) hits.push({ title: String(o.title ?? ""), url, description: String(o.description ?? ""), query: String(obj(row.searchQuery).term ?? "") });
    }
  }
  if (!hits.length) return null;
  const p = obj(params) as ChannelParams;
  const [company] = await t.companies.list({ limit: 1 });
  const [campaign] = await t.campaigns.list({ where: eq(schema.campaigns.status, "running"), orderBy: desc(schema.campaigns.createdAt), limit: 1 });
  let buyer = "";
  try {
    buyer = ((JSON.parse(campaign?.buyerTypes || "[]") as string[])[0]) || "";
  } catch {
    buyer = "";
  }
  const country = p.country || "";
  const picked = await aiPickCompanies({ hits, country: p.location || country, buyerType: buyer, product: company?.product ?? "" });
  return picked ? picked.map((x) => ({ ...x, country })) : null;
}

/**
 * 运行结束后的收尾（幂等，worker 与手动刷新并发调用也只做一次）：
 * 取数据集 → 原始快照 → 线索入库 → 积分多退少不补 → 失败且没结果时换备用。
 */

/**
 * 运行结果从哪来：
 *  1. 走了平台（dataset_id 有值）→ 拉平台数据集；
 *  2. 自建抓取这种不走平台的 → 读启动时就写好的 raw_sample。
 * 一律从数据库读、不放进程内存：多实例部署、请求重试、服务重启之后还能恢复，
 * 否则运行显示 SUCCEEDED 但线索一条都进不来，还查不出原因。
 */
async function itemsOf(row: typeof schema.actorRuns.$inferSelect): Promise<Json[]> {
  if (row.datasetId) return (await P.getItems(row.datasetId, IMPORT_LIMIT, row.apiAccountId || undefined)) as unknown as Json[];
  const parsed = parseJson(row.rawSample);
  if (!Array.isArray(parsed)) return [];
  // 海关（ImportYeti）的行没有 url，只有 detailUrl + name；按 url 硬筛会把整批结果丢光
  return parsed.filter(
    (x): x is Json =>
      Boolean(x) && typeof x === "object" && !Array.isArray(x) && (typeof (x as Json).url === "string" || typeof (x as Json).name === "string" || (x as Json)._upgradeRequired === true || (x as Json).type === "error"),
  );
}

export async function finalizeRun(userId: string, id: string) {
  const t = tenant(userId);
  const claimed = await t.actorRuns.updateWhere(
    and(eq(schema.actorRuns.id, id), eq(schema.actorRuns.imported, false), inArray(schema.actorRuns.status, [...P.TERMINAL]))!,
    { imported: true },
  );
  if (!claimed) return;
  const row = (await t.actorRuns.get(id))!;
  const l = actorLimits();
  const channel = channelById(row.channel) ?? CUSTOM_CHANNEL;
  try {
    let items = await itemsOf(row);
    let sample = items.slice(0, RAW_ITEMS);
    let raw = JSON.stringify(sample);
    while (raw.length > RAW_BYTES && sample.length > 1) {
      sample = sample.slice(0, Math.ceil(sample.length / 2));
      raw = JSON.stringify(sample);
    }
    if (raw.length > RAW_BYTES) raw = JSON.stringify([{ _truncated: true, preview: raw.slice(0, 2000) }]);
    // 自建抓取在插入时就把结果写进 raw_sample 了，那一份可能已经被截过，不能只看样本长度
    const truncated = row.rawTruncated || sample.length < items.length || items.length >= IMPORT_LIMIT;
    const dataIssue = actorResultIssue(items);
    if (dataIssue) {
      row.status = "FAILED";
      row.error = dataIssue;
      items = [];
    }

    const directedResearch = Boolean(obj(parseJson(row.params))._researchCustomerId);
    let candidates = directedResearch ? [] : items.flatMap((r) => extract(channel, r));
    const peopleSearch = (obj(parseJson(row.params)) as { purpose?: string }).purpose === "people";
    // 搜索结果先让 AI 挑出真实的目标公司（剔除名录/榜单/文章/同行，每家一句介绍）；模型不可用时退回规则抽取
    if (row.channel === "search" && !peopleSearch && !directedResearch) {
      const picked = await pickFromSearch(t, items, parseJson(row.params)).catch(() => null);
      if (picked) candidates = picked.map((p) => candidateFromPick(p, channel, p.country));
    }
    const [company] = await t.companies.list({ limit: 1 });
    // 找负责人（0065）：结果是人，不是公司，不进客户导入，只把名字记到对应客户上
    const peopleRun = row.actorId.toLowerCase() === DECISION_MAKERS.actorId.toLowerCase();
    /**
     * 第 10/14/15 步换的三个 actor：结果是「某个客户的邮箱 / 人名」，不是新公司，
     * 既不能进客户导入，也不能用渠道的默认抽取器（抽出来全是空候选）。
     * 按域名/邮箱对回已有客户，只补 contactName 和 email，见 exec-apply.ts。
     */
    const stepActor = isStepActor(row.actorId);
    const identityRun = stepActor && row.actorId.toLowerCase() === STEP_IDENTITY.actorId.toLowerCase();
    if (peopleRun || peopleSearch || stepActor) candidates = [];
    const res = await t.atomic(async (s) => {
      const imported = await importCandidates(s, { id, actorId: row.actorId, channel }, candidates, productKeywords(company?.product ?? ""));
      if (row.actorId.toLowerCase() === WHATSAPP_VERIFY.actorId.toLowerCase()) {
        await applyWhatsappChecks(s, { id, actorId: row.actorId }, items);
      }
      if (peopleRun) await applyDecisionMakers(s, { id, actorId: row.actorId }, items);
      if (peopleSearch) await applyPeopleFromSearch(s, { id, actorId: row.actorId }, items);
      if (stepActor) {
        // 第 10/15 步：按域名找决策人 + 邮箱；第 14 步：按邮箱反查是谁
        const applied = identityRun
          ? await applyIdentityLookup(s, { id, actorId: row.actorId }, items)
          : await applyExecContacts(s, { id, actorId: row.actorId }, items);
        if (applied.length) log.info("[actors] 写作人/邮箱写回客户", { runId: id, actorId: row.actorId, applied: applied.length });
      }
      return imported;
    });
    await t.actorRuns.update(id, {
      ...(dataIssue ? { status: "FAILED" } : {}),
      itemCount: items.length,
      rawSample: raw,
      rawTruncated: truncated,
      importedAdded: res.added,
      importedUpdated: res.updated + res.evidenceOnly,
      finishedAt: row.finishedAt ?? new Date(),
      error: row.status === "SUCCEEDED" ? row.error : row.error || `运行结束状态：${row.status}`,
    });


    /**
     * 12 步链路第 4 步的收尾：海关（ImportYeti）的提单只有买家公司名、**没有官网**，
     * 所以「入库」这一步做完就要把域名补上 —— 不等补邮箱车道（那里有 upgradeOnly
     * 与 need_contact 门槛，新线索一旦错过就永远停在没官网）。
     *
     * 放在写报告之前：初判分数、后面的抓正文、按域名找人全都要域名。
     * 只有这一批真的进来公司（added + updated > 0）才花钱查，别的渠道一律不走这里。
     */
    if (row.channel === "customs" && res.added + res.updated > 0) {
      await fillCustomsWebsites(t).catch((e: unknown) => log.error("fill customs websites failed", e));
    }

    const running = await t.campaigns.list({ where: eq(schema.campaigns.status, "running"), orderBy: desc(schema.campaigns.createdAt), limit: 1 });
    const campaign = running[0];
    // 发现渠道一次导入几十家，还没抓官网，逐家调模型写报告既慢又白费：先用规则出初版，抓完官网/评分时再用模型。
    for (const customerId of res.customerIds) {
      await applyLeadReport(userId, customerId, { ai: false }).catch((err: unknown) => log.error("lead report failed", err));
    }
    if (campaign) {
      for (const dup of res.duplicates) {
        await addEvent(userId, campaign.id, "duplicate_skipped", { company: dup.companyName, customerId: dup.id, channel: row.channel });
      }
      for (const customerId of res.customerIds) {
        const lead = await t.customers.get(customerId);
        await addEvent(userId, campaign.id, lead?.qualified === false ? "unqualified" : "researched", {
          company: lead?.companyName || "",
          leadId: customerId,
          reason: lead?.fitReason || "",
          score: lead?.fitScore ?? null,
        });
      }
    }

    /**
     * 把真实花费记进统一账单（`api_usage_ledger`）。
     *
     * 以前 Apify 的花费只存在 `actor_runs.actual_usd` 里，于是「今天花了多少」有两个来源：
     * 账本（搜索层）+ actor_runs（采集层）。两个来源迟早对不上，费用分析和预算检查各算各的。
     * 从 0051 起只认账本：这里记一笔 run 费用，单位 run、金额 = 平台回报的 usageTotalUsd。
     * `claimed` 保证了 finalizeRun 只跑一次，所以不会重复记账。
     */
    const pooled = row.providerRunId ? await settleAccountResource("apify", row.providerRunId, row.actualUsd == null ? {} : { amount: row.actualUsd, usd: row.actualUsd, unit: "usd" }) : false;
    if (!pooled) await recordUsage({
      providerId: "apify",
      accountId: row.apiAccountId || "",
      tenantId: userId,
      stepId: `actor:${row.channel}`,
      requestId: row.id,
      units: 1,
      unit: "run",
      usd: row.actualUsd ?? 0,
      note: `${channel.label} ${row.actorId}`.slice(0, 300),
    }).catch((e: unknown) => log.warn("[actors] 采集花费记账失败（不影响导入）", { runId: id, message: String((e as Error)?.message ?? e).slice(0, 160) }));

    // 积分结算：按实际花费，退回多预扣的部分（实际花费未知时不退，保守）
    const reservedCredits = creditsFor(row.budgetUsd, l);
    if (reservedCredits && row.actualUsd != null) {
      const back = reservedCredits - creditsFor(row.actualUsd, l);
      if (back > 0) await refund(userId, back, `采集结算：实际 $${r2(row.actualUsd)}，退回多预扣积分`);
    }

    // 降级：失败/超时且一条结果都没有 → 用剩余预算换备用（只换一次，不超过用户确认过的预算）
    // 第 10/14/15 步的 actor 不走这里：它们的兜底链写死在 people.ts / tick.ts（Tavily、Hunter、LinkedIn），
    // 用渠道默认 actor 顶上会拿域名当关键词去调一个完全不相干的采集器。
    const params = obj(parseJson(row.params)) as ChannelParams;
    if (!directedResearch && !stepActor && row.status !== "SUCCEEDED" && items.length === 0 && !row.fallbackOf && Object.keys(params).length) {
      const left = r2(row.budgetUsd - (row.actualUsd ?? row.budgetUsd));
      if (left >= l.minUsd) {
        const fb = await planChannel(userId, { channel: row.channel, params, budgetUsd: left, force: true }, [row.actorId]);
        if (fb.ok) {
          const origin = row.origin === "manual" || row.origin === "autopilot" ? row.origin : "chat";
          const r = await executePlan(userId, fb.data, { origin, conversationId: row.conversationId, callId: row.callId, fallbackOf: row.id, waitSecs: 0 });
          log.info("actor fallback", { runId: id, ok: r.ok });
        }
      }
    }
  } catch (e) {
    // 导入失败：放回未导入，等下次刷新重试
    await t.actorRuns.update(id, { imported: false, error: (e as Error).message.slice(0, 300) });
    log.error("actor finalize failed", e);
  }
}

/** 刷新一次运行（用户手动 / get_actor_run / worker）。返回最新的行；不是自己的 → undefined */
export async function refreshActorRun(userId: string, id: string, waitSecs = 0): Promise<{ row: RunRow; error?: string } | undefined> {
  const t = tenant(userId);
  const row = await t.actorRuns.get(id);
  if (!row) return undefined;
  let error: string | undefined;
  if (row.providerRunId && ACTIVE.has(row.status)) {
    try {
      // 必须用「建这个 run 的账户」去读：拿别的账户读，平台回 403 insufficient-permissions，
      // 那不是密钥坏了；以前这种 403 会被记成账户鉴权失败，把好账户一个个踢出调度。
      const r = await P.getRun(row.providerRunId, waitSecs, row.apiAccountId || undefined);
      const done = P.TERMINAL.has(r.status);
      /**
       * 归属回填：老行没记 `api_account_id`（11-22 之前建的 run）时，第一次读到它的账户就是创建者 ——
       * 平台只让创建者读得通，别人读是 403。所以这次读通的那个账户一定是对的，把它钉下来，
       * 之后每次轮询都只用它，不再靠轮换去「撞运气」。
       */
      const adopt = !row.apiAccountId && r.accountId ? r.accountId : "";
      if (adopt) log.info("actor run owner backfilled", { runId: id, accountId: adopt });
      await t.actorRuns.update(id, {
        status: r.status,
        datasetId: r.datasetId || row.datasetId,
        actualUsd: r.usageUsd ?? row.actualUsd,
        finishedAt: done ? new Date() : null,
        ...(adopt ? { apiAccountId: adopt } : {}),
      });
    } catch (e) {
      error = e instanceof P.ProviderError ? e.message : "刷新失败，请稍后重试";
      /**
       * 读不出来的运行必须有个了断。
       *
       * 以前这里只记 error，状态永远是 RUNNING/READY —— 于是每 10 秒重试一次，永远不会好，
       * 还要一直算进「有采集在跑」里，把整个市场单元的轮次钉死（2026-11-22 刷了 593 行同样的告警）。
       * 跨账户 403、run 在平台上没了：立刻收尾；其它错误（平台抖动）跑到 3 小时也收尾。
       */
      const age = Date.now() - new Date(row.createdAt).getTime();
      const gone = e instanceof P.ProviderError && (e.code === "forbidden" || e.code === "not_found");
      if (gone || age > STALE_RUN_MS) {
        await t.actorRuns.update(id, { status: "FAILED", finishedAt: new Date(), error: error.slice(0, 300) });
      }
    }
  }
  const fresh = (await t.actorRuns.get(id))!;
  if (P.TERMINAL.has(fresh.status) && !fresh.imported) await finalizeRun(userId, id);
  return { row: (await t.actorRuns.get(id))!, error };
}

export type RunSummary = {
  runId: string;
  actor: string;
  channel: string;
  status: string;
  finished: boolean;
  budgetUsd: number;
  estimatedUsd: number;
  actualUsd: number | null;
  items: number;
  added: number;
  updated: number;
  leads: { id: string; company: string; website: string; email: string; confidence: string; sourceUrl: string }[];
  fallbackRunId?: string;
  note: string;
  warnings?: string[];
};

/** 给模型看的运行摘要：只列真实入库的线索；没有结果时如实说明 */
export async function summarize(userId: string, id: string): Promise<RunSummary | undefined> {
  const t = tenant(userId);
  const row = await t.actorRuns.get(id);
  if (!row) return undefined;
  const sources = await t.leadSources.list({ where: eq(schema.leadSources.runId, id), limit: 200 });
  const ids = [...new Set(sources.map((s) => s.customerId))];
  const customers = ids.length ? await t.customers.list({ where: inArray(schema.customers.id, ids) }) : [];
  const fb = await t.actorRuns.find(eq(schema.actorRuns.fallbackOf, id));
  const finished = P.TERMINAL.has(row.status) || row.status === "START_FAILED" || row.status === "LOST";
  let note: string;
  if (!finished) note = "采集仍在运行。稍后用 get_actor_run 查看；结束后会自动导入客户看板。";
  else if (row.status === "START_FAILED") note = `没有启动：${row.error}`;
  else if (row.status === "LOST") note = row.error || "启动结果未知，额度按上限计，没有自动换备用。";
  else if (row.itemCount === 0) note = `运行结束（${row.status}），没有返回任何结果。没有结果就是没有结果，不要编造线索；可以换关键词/地区或换渠道。`;
  else note = `运行结束（${row.status}），返回 ${row.itemCount} 条原始结果，新增 ${row.importedAdded} 位客户、更新 ${row.importedUpdated} 位。线索的可信度见 confidence；low 的需要人工核实。`;
  if (fb) note += ` 已自动用备用数据源重试，见运行 ${fb.id}。`;
  return {
    runId: row.id,
    actor: row.actorId,
    channel: row.channel,
    status: row.status,
    finished,
    budgetUsd: row.budgetUsd,
    estimatedUsd: row.estimatedUsd,
    actualUsd: row.actualUsd,
    items: row.itemCount,
    added: row.importedAdded,
    updated: row.importedUpdated,
    leads: customers.slice(0, 15).map((c) => ({
      id: c.id,
      company: c.companyName,
      website: c.website,
      email: c.email,
      phone: c.phone || "",
      country: c.country,
      confidence: sources.find((s) => s.customerId === c.id)?.confidence ?? c.confidence,
      sourceUrl: sources.find((s) => s.customerId === c.id)?.sourceUrl ?? "",
    })),
    fallbackRunId: fb?.id,
    note,
  };
}

/* ---------------- worker：跨租户轮询运行中的任务 ---------------- */

/**
 * 系统级扫描（绕过 RLS，理由同 lib/engine）：找出所有用户运行中的任务，逐个用该用户的租户上下文刷新。
 * 另外把卡在 STARTING 超过 10 分钟的行（进程在“预留额度”和“启动”之间崩溃）标成 LOST，额度按上限计。
 */
export async function pollActorRuns(limit = 20) {
  if (!P.providerConfigured()) return 0;
  const cutoff = new Date(Date.now() - 10 * 60_000);
  const { active } = await asSystem(async (tx) => {
    await tx
      .update(schema.actorRuns)
      .set({ status: "LOST", error: "启动过程中断，结果未知（额度按上限计）", imported: true, finishedAt: new Date() })
      .where(and(eq(schema.actorRuns.status, "STARTING"), lt(schema.actorRuns.createdAt, cutoff)));
    const active = await tx
      .select({ id: schema.actorRuns.id, userId: schema.actorRuns.userId })
      .from(schema.actorRuns)
      .where(
        sql`(${schema.actorRuns.status} in ('READY','RUNNING') and ${schema.actorRuns.providerRunId} <> '')
            or (${schema.actorRuns.status} in ('SUCCEEDED','FAILED','ABORTED','TIMED-OUT') and ${schema.actorRuns.imported} = false)`,
      )
      .orderBy(schema.actorRuns.createdAt)
      .limit(limit);
    return { active };
  });
  for (const r of active) {
    try {
      await refreshActorRun(r.userId, r.id);
    } catch (e) {
      log.error("poll actor run failed", e);
    }
  }
  return active.length;
}

export { committedUsd, actorRef };
