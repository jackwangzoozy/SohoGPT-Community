import { and, eq, gte, sql } from "drizzle-orm";
import { creditAction } from "@/lib/credit-actions";
import { mailboxLimit } from "@/lib/mail-safety";
import { asSystem, schema } from "@/lib/tenancy";
import type {
  UsageChannelRow,
  UsageJobRow,
  UsageKindRow,
  UsageQuotaRow,
  UsageReport,
} from "@/lib/usage-types";

// 类型定义在 lib/usage-types.ts（客户端也能安全 import），这里只做服务端实现
export type {
  UsageChannelRow,
  UsageDayRow,
  UsageJobDetail,
  UsageJobRow,
  UsageKindRow,
  UsageQuotaRow,
  UsageReport,
} from "@/lib/usage-types";

/**
 * 管理后台「用量与状态」的唯一口径（对齐 sohogpt 的 backend/usage.mjs）。
 *
 * 四条硬规矩照抄参考实现，改成 SohoGPT2.0 的字段后依然成立：
 *  1. **只报服务端算出来的数**：前端不乘单价、不求和；
 *  2. **读不到就说读不到**：接口失败时页面不摆一排 0，否则「这个月没花钱」会被当成事实；
 *  3. **通道口径分开**：AI（token 与积分）、外部采集（Apify 真实花费）、图片、发信（封数），
 *     混在一起算会让「采集预算还剩多少」算错；
 *  4. **额度检查在调用前、记账在成功之后**，这一层只读不写。
 *
 * 与参考实现的差异（SohoGPT2.0 没有 usage_ledger，改用既有真账）：
 *  - 积分/费用 ← `transactions`（spend/refund 是唯一扣分写入点，见 lib/billing.ts）；
 *  - AI token ← `messages.meta.usage`（每个 assistant 消息都带了模型返回的真实 token）；
 *  - 采集次数与花费 ← `actor_runs`（actual/estimated usd 由平台回报）；
 *  - 发信封数 ← `emails`（status=sent）；
 *  - 任务归属 ← `campaigns` + `emails.campaignId`。
 */

/** 1 美元折算多少积分。与采集计费口径一致（Apify 实际花费 $1 = 100 积分）。 */
export const CREDITS_PER_USD = 100;

/** 四个通道。顺序就是页面展示顺序：钱多的在前。 */
export const CHANNELS = [
  { id: "ai", label: "AI 模型", unit: "次调用", unitShort: "次" },
  { id: "external", label: "外部采集", unit: "次采集", unitShort: "次" },
  { id: "image", label: "图片生成", unit: "张", unitShort: "张" },
  { id: "mail", label: "邮件发送", unit: "封", unitShort: "封" },
] as const;

export type ChannelId = (typeof CHANNELS)[number]["id"];

const round4 = (n: number) => Math.round((Number(n) || 0) * 10000) / 10000;

/** 本地时区的日期键（YYYY-MM-DD）。用 UTC 会让北京时间 0–8 点的用量算到前一天。 */
function dayKey(input: Date | string | null | undefined): string {
  if (!input) return "";
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 从今天往前数 N 天的日期键（升序）。没有记录的那天补 0，不是「缺一行」。 */
function dayRange(days: number, today = new Date()): string[] {
  const out: string[] = [];
  const base = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(base);
    d.setDate(d.getDate() - i);
    out.push(dayKey(d));
  }
  return out;
}

function envLimit(name: string): number | null {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * 一条积分流水属于哪个通道。
 *
 * 只有采集是明确的（`采集预扣：…`，creditAction 会把它折成「外部接口调用（xxx）」）；
 * 其余扣分都发生在 AI 侧（对话、找人、背调、写信、托管、定时任务），
 * 发信本身不计费，所以不会出现在这里。
 */
function channelOfAction(label: string, note: string): ChannelId {
  if (/^外部接口调用|^Apify/.test(label)) return "external";
  if (/积分退回/.test(label)) return /采集|外部接口调用|Apify/.test(note) ? "external" : "ai";
  return "ai";
}

/** 从 messages.meta 里取模型返回的真实 token；取不到就是 0，不估算。 */
function tokensOfMeta(meta: string | null | undefined): number {
  if (!meta) return 0;
  try {
    const parsed = JSON.parse(meta) as { usage?: { total?: number } };
    const total = Number(parsed?.usage?.total);
    return Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  } catch {
    return 0;
  }
}

/**
 * 全站用量汇总。管理后台是全局视角，所以不按租户过滤——
 * 与 `/api/admin/users` 的总览同口径（那边也是全站合计）。
 */
export async function loadUsageReport(daysInput: number): Promise<UsageReport> {
  const days = Math.min(Math.max(Math.round(daysInput) || 7, 1), 90);
  const keys = dayRange(days);
  const fromKey = keys[0];
  const todayKey = keys[keys.length - 1];
  const from = new Date(`${fromKey}T00:00:00`);

  const raw = await asSystem(async (tx) => {
    const [txRows, runRows, mailRows, msgRows, campaignRows, userAgg, smtpRows, lifeAgg, orderAgg, redeemAgg] =
      await Promise.all([
        tx
          .select({
            kind: schema.transactions.kind,
            delta: schema.transactions.delta,
            note: schema.transactions.note,
            createdAt: schema.transactions.createdAt,
          })
          .from(schema.transactions)
          .where(gte(schema.transactions.createdAt, from)),
        tx
          .select({
            id: schema.actorRuns.id,
            channel: schema.actorRuns.channel,
            actualUsd: schema.actorRuns.actualUsd,
            estimatedUsd: schema.actorRuns.estimatedUsd,
            itemCount: schema.actorRuns.itemCount,
            createdAt: schema.actorRuns.createdAt,
          })
          .from(schema.actorRuns)
          .where(gte(schema.actorRuns.createdAt, from)),
        tx
          .select({
            id: schema.emails.id,
            campaignId: schema.emails.campaignId,
            createdAt: schema.emails.createdAt,
            sendingAt: schema.emails.sendingAt,
          })
          .from(schema.emails)
          .where(and(eq(schema.emails.status, "sent"), gte(schema.emails.createdAt, from))),
        tx
          .select({ id: schema.messages.id, meta: schema.messages.meta, createdAt: schema.messages.createdAt })
          .from(schema.messages)
          .where(and(eq(schema.messages.role, "assistant"), gte(schema.messages.createdAt, from))),
        tx
          .select({
            id: schema.campaigns.id,
            status: schema.campaigns.status,
            companyName: schema.campaigns.companyName,
            creditsSpent: schema.campaigns.creditsSpent,
            createdAt: schema.campaigns.createdAt,
            startedAt: schema.campaigns.startedAt,
          })
          .from(schema.campaigns)
          .where(gte(schema.campaigns.createdAt, from)),
        tx
          .select({
            balance: sql<number>`coalesce(sum(${schema.users.credits}), 0)::int`,
            tokens: sql<number>`coalesce(sum(${schema.users.tokensUsed}), 0)::int`,
          })
          .from(schema.users),
        tx
          .select({
            boundAt: schema.smtpAccounts.boundAt,
            dailyLimit: schema.smtpAccounts.dailyLimit,
            overrideDailyLimit: schema.smtpAccounts.overrideDailyLimit,
            skipWarmup: schema.smtpAccounts.skipWarmup,
            paused: schema.smtpAccounts.paused,
          })
          .from(schema.smtpAccounts),
        tx
          .select({
            granted: sql<number>`coalesce(sum(case when ${schema.transactions.delta} > 0 and ${schema.transactions.kind} in ('recharge','redeem','gift','admin') then ${schema.transactions.delta} else 0 end), 0)::int`,
            used: sql<number>`coalesce(sum(case when ${schema.transactions.kind} in ('spend','refund') then -${schema.transactions.delta} else 0 end), 0)::int`,
          })
          .from(schema.transactions),
        tx
          .select({
            n: sql<number>`count(*)::int`,
            cents: sql<number>`coalesce(sum(${schema.orders.priceCents}), 0)::int`,
          })
          .from(schema.orders)
          .where(eq(schema.orders.status, "paid")),
        tx
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.redeemCodes)
          .where(sql`${schema.redeemCodes.usedBy} <> ''`),
      ]);
    return { txRows, runRows, mailRows, msgRows, campaignRows, userAgg, smtpRows, lifeAgg, orderAgg, redeemAgg };
  });

  const channelMap = new Map<string, { units: number; credits: number; tokens: number; entries: number }>();
  for (const c of CHANNELS) channelMap.set(c.id, { units: 0, credits: 0, tokens: 0, entries: 0 });

  const dayMap = new Map<string, { day: string; units: number; usd: number; tokens: number }>();
  for (const k of keys) dayMap.set(k, { day: k, units: 0, usd: 0, tokens: 0 });

  const kindMap = new Map<string, { kind: string; channel: string; units: number; credits: number; tokens: number }>();
  /** 今日各通道花掉的积分：额度卡要显示「这个通道今天花了多少」，不能用全通道合计 */
  const todayChannelCredits = new Map<string, number>();

  const bump = (channel: string, day: string, units: number, credits: number, tokens: number) => {
    const ch = channelMap.get(channel);
    if (ch) {
      ch.units += units;
      ch.credits += credits;
      ch.tokens += tokens;
      if (units > 0 || credits !== 0) ch.entries += 1;
    }
    const d = dayMap.get(day);
    if (d) {
      d.units += units;
      d.tokens += tokens;
      d.usd += credits / CREDITS_PER_USD;
    }
    if (credits !== 0 && day === todayKey) {
      todayChannelCredits.set(channel, (todayChannelCredits.get(channel) || 0) + credits);
    }
  };

  // ① 积分账本 → 通道 / 按天 / 按动作的金额
  for (const row of raw.txRows) {
    if (row.kind !== "spend" && row.kind !== "refund") continue;
    const credits = -Number(row.delta || 0);
    if (!credits) continue;
    const action = creditAction({ kind: row.kind, note: row.note ?? "", delta: Number(row.delta || 0) });
    const channel = channelOfAction(action.label, row.note ?? "");
    const day = dayKey(row.createdAt);
    bump(channel, day, 0, credits, 0);
    const prev = kindMap.get(action.label) || { kind: action.label, channel, units: 0, credits: 0, tokens: 0 };
    prev.units += 1;
    prev.credits += credits;
    kindMap.set(action.label, prev);
  }

  // ② 采集次数（真实调用次数，金额已在①里按积分算过，不重复计）
  for (const row of raw.runRows) {
    bump("external", dayKey(row.createdAt), 1, 0, 0);
  }

  // ③ 发信封数（发信不计费，只计次数）
  for (const row of raw.mailRows) {
    bump("mail", dayKey(row.sendingAt ?? row.createdAt), 1, 0, 0);
  }

  // ④ AI 调用次数与真实 token
  for (const row of raw.msgRows) {
    const tokens = tokensOfMeta(row.meta);
    bump("ai", dayKey(row.createdAt), 1, 0, tokens);
    // token 归到「按动作」里的 AI 对话那一行；没有这一行也补一条，否则「动作有金额、token 全空」
    const prev = kindMap.get("AI 对话") || { kind: "AI 对话", channel: "ai", units: 0, credits: 0, tokens: 0 };
    prev.tokens += tokens;
    kindMap.set("AI 对话", prev);
  }

  const channels: UsageChannelRow[] = CHANNELS.map((c) => {
    const row = channelMap.get(c.id) || { units: 0, credits: 0, tokens: 0, entries: 0 };
    return {
      channel: c.id,
      label: c.label,
      unit: c.unitShort,
      units: row.units,
      usd: round4(row.credits / CREDITS_PER_USD),
      tokens: row.tokens,
      entries: row.entries,
    };
  });

  const total = channels.reduce(
    (acc, item) => ({ units: acc.units + item.units, usd: acc.usd + item.usd, tokens: acc.tokens + item.tokens }),
    { units: 0, usd: 0, tokens: 0 },
  );

  const todayRow = dayMap.get(todayKey) || { units: 0, usd: 0, tokens: 0 };

  // 发信额度取全站未停用邮箱「今天实际能发几封」的合计：直接复用 send-gate 的判断，
  // 预热阶梯和稳定期上限都算在内，页面上的数字才是真的会拦人的那个数。
  const mailLimit = raw.smtpRows
    .filter((r) => !r.paused)
    .reduce((n, r) => n + mailboxLimit(r, new Date(), "UTC").effectiveLimit, 0);
  const limits: Record<string, { units: number | null; usd: number | null; tokens: number | null }> = {
    ai: { units: envLimit("USAGE_DAILY_AI_CALLS"), usd: null, tokens: envLimit("USAGE_DAILY_AI_TOKENS") },
    external: { units: envLimit("USAGE_DAILY_COLLECT_RUNS"), usd: envLimit("USAGE_DAILY_COLLECT_USD"), tokens: null },
    image: { units: envLimit("USAGE_DAILY_IMAGE_CALLS"), usd: null, tokens: null },
    mail: { units: mailLimit > 0 ? mailLimit : envLimit("USAGE_DAILY_MAIL_SENDS"), usd: null, tokens: null },
  };

  // 今日各通道「次数」：按事件时间单独统计，不能拿「按天并集」当某通道的今日用量
  const todayUnitsOf: Record<string, number> = {
    ai: raw.msgRows.filter((r) => dayKey(r.createdAt) === todayKey).length,
    external: raw.runRows.filter((r) => dayKey(r.createdAt) === todayKey).length,
    mail: raw.mailRows.filter((r) => dayKey(r.sendingAt ?? r.createdAt) === todayKey).length,
    image: 0,
  };

  // 今日 token 也只算今天。额度卡讲的是「今天用了多少」，
  // 拿区间累计填进去会让「今日额度」显示 7 天的量。
  const todayTokensOf: Record<string, number> = {
    ai: raw.msgRows
      .filter((r) => dayKey(r.createdAt) === todayKey)
      .reduce((n, r) => n + tokensOfMeta(r.meta), 0),
    external: 0,
    mail: 0,
    image: 0,
  };

  const quota: UsageQuotaRow[] = CHANNELS.map((c) => {
    const limit = limits[c.id] || { units: null, usd: null, tokens: null };
    const usedToday = todayUnitsOf[c.id] ?? 0;
    const usedUsd = round4((todayChannelCredits.get(c.id) || 0) / CREDITS_PER_USD);
    const tokensToday = todayTokensOf[c.id] ?? 0;
    const pct = limit.units ? Math.min(100, Math.round((usedToday / limit.units) * 100)) : null;
    const tokenPct = limit.tokens ? Math.min(100, Math.round((tokensToday / limit.tokens) * 100)) : null;
    return {
      channel: c.id,
      label: c.label,
      unit: c.unit,
      unitShort: c.unitShort,
      used: usedToday,
      limit: limit.units,
      remaining: limit.units === null ? null : Math.max(0, limit.units - usedToday),
      pct,
      usedUsd,
      limitUsd: limit.usd,
      remainingUsd: limit.usd === null ? null : round4(Math.max(0, limit.usd - usedUsd)),
      tokens: tokensToday,
      tokenLimit: limit.tokens,
      tokenPct,
      exceeded: limit.units !== null && usedToday >= limit.units,
    };
  });

  const topJobs: UsageJobRow[] = raw.campaignRows
    .map((c) => {
      const sent = raw.mailRows.filter((m) => m.campaignId === c.id).length;
      const credits = Number(c.creditsSpent || 0);
      return {
        jobId: c.id,
        label: c.companyName || "托管任务",
        status: c.status,
        entries: sent,
        units: sent,
        usd: round4(credits / CREDITS_PER_USD),
        credits,
        firstAt: String(c.startedAt ?? c.createdAt ?? ""),
        lastAt: String(c.createdAt ?? ""),
      };
    })
    .sort((a, b) => b.usd - a.usd || b.units - a.units)
    .slice(0, 10);

  // 按动作报的是「扣分流水笔数」，不是调用次数：钱和次数在本项目分表存放，
  // 采集又是「预扣 → 按实际结算」，笔数与调用次数并不一一对应（见 UsageKindRow 注释）。
  const kinds: UsageKindRow[] = [...kindMap.values()]
    .map((k) => ({ kind: k.kind, channel: k.channel, count: k.units, usd: round4(k.credits / CREDITS_PER_USD), tokens: k.tokens }))
    .sort((a, b) => b.usd - a.usd || b.count - a.count);

  const life = raw.lifeAgg[0] || { granted: 0, used: 0 };
  const orders = raw.orderAgg[0] || { n: 0, cents: 0 };

  return {
    range: { days, from: fromKey, to: todayKey },
    today: { units: todayRow.units, usd: round4(todayRow.usd), tokens: todayRow.tokens },
    total: { units: total.units, usd: round4(total.usd), tokens: total.tokens },
    channels,
    days: [...dayMap.values()].map((d) => ({ ...d, usd: round4(d.usd) })),
    kinds,
    topJobs,
    quota,
    creditAccount: {
      balance: Number(raw.userAgg[0]?.balance || 0),
      granted: Number(life.granted || 0),
      used: Number(life.used || 0),
      creditsPerUsd: CREDITS_PER_USD,
    },
    billing: {
      paidOrders: Number(orders.n || 0),
      revenueCents: Number(orders.cents || 0),
      redeemUsed: Number(raw.redeemAgg[0]?.n || 0),
      note: "收入只统计 orders 里 status=paid 的订单；管理员调账与赠送不计入收入。",
    },
  };
}

/** 单个任务（托管）的消耗明细：一次任务花在哪几步上。 */
export async function loadJobUsage(jobId: string) {
  return asSystem(async (tx) => {
    const [campaign] = await tx
      .select({
        id: schema.campaigns.id,
        status: schema.campaigns.status,
        companyName: schema.campaigns.companyName,
        creditsSpent: schema.campaigns.creditsSpent,
        createdAt: schema.campaigns.createdAt,
      })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, jobId))
      .limit(1);

    const mails = await tx
      .select({ status: schema.emails.status })
      .from(schema.emails)
      .where(eq(schema.emails.campaignId, jobId));

    const sent = mails.filter((m) => m.status === "sent").length;
    const drafts = mails.length - sent;
    const credits = Number(campaign?.creditsSpent || 0);

    const items = campaign
      ? [
          {
            channel: "ai",
            label: "AI 模型",
            kind: "托管写信",
            units: drafts,
            usd: round4(credits / CREDITS_PER_USD),
            tokens: 0,
            entries: drafts,
          },
          { channel: "mail", label: "邮件发送", kind: "mail.send", units: sent, usd: 0, tokens: 0, entries: sent },
        ].filter((item) => item.units > 0 || item.usd > 0)
      : [];

    return {
      jobId,
      exists: Boolean(campaign),
      job: campaign
        ? { id: campaign.id, state: campaign.status, label: campaign.companyName || "托管任务", createdAt: String(campaign.createdAt ?? "") }
        : null,
      items,
      total: {
        units: items.reduce((n, item) => n + item.units, 0),
        usd: round4(items.reduce((n, item) => n + item.usd, 0)),
        tokens: items.reduce((n, item) => n + item.tokens, 0),
      },
    };
  });
}
