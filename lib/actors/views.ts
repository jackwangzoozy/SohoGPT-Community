/**
 * 给页面用的只读视图：目录、成本看板、运行详情、客户的来源证据。
 * 对客户端统一用 actorRef()，不出现供应商名称；密钥只体现为“已配置/未配置”。
 */
import { desc, eq, gte, inArray } from "drizzle-orm";
import { schema } from "@/lib/db";
import { tenant } from "@/lib/tenancy";
import { CHANNELS, actorRef, channelById } from "./catalog";
import { actorLimits, committedUsd, usageOf } from "./budget";
import { providerConfigured } from "./provider";
import { apifyCapacity } from "./capacity";

const parse = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const labelOf = (id: string) => channelById(id)?.label ?? id;

type RunRow = typeof schema.actorRuns.$inferSelect;

export function runView(r: RunRow) {
  return {
    id: r.id,
    channel: r.channel,
    channelLabel: labelOf(r.channel),
    actor: actorRef(r.actorId),
    origin: r.origin,
    status: r.status,
    budgetUsd: r.budgetUsd,
    estimatedUsd: r.estimatedUsd,
    actualUsd: r.actualUsd,
    committedUsd: r3(committedUsd(r)),
    itemCount: r.itemCount,
    importedAdded: r.importedAdded,
    importedUpdated: r.importedUpdated,
    error: r.error,
    fallbackOf: r.fallbackOf,
    createdAt: r.createdAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

export function catalogView() {
  return CHANNELS.map((c) => ({
    id: c.id,
    label: c.label,
    description: c.description,
    scenarios: c.scenarios,
    needs: c.needs,
    baseConfidence: c.baseConfidence,
    tags: c.tags,
    mode: c.mode,
    sources: c.actors.length,
    hasFallback: c.actors.some((a) => a.role === "fallback"),
    unitUsd: c.actors[0]?.unitUsd ?? null,
    dynamic: c.actors.length === 0,
    optional: Boolean(c.optional),
  }));
}

/** 成本看板：近 24h 占用、30 天实际/预估、按渠道、按天 */
export async function dashboard(userId: string) {
  const t = tenant(userId);
  const l = actorLimits();
  const since = new Date(Date.now() - 30 * 86400_000);
  // 并发额度按账户池现算，别把环境变量的旧值当“实际并发”显示出去
  const cap = await apifyCapacity();
  const [u, rows, mine] = await Promise.all([
    usageOf(t),
    t.actorRuns.list({ where: gte(schema.actorRuns.createdAt, since), orderBy: desc(schema.actorRuns.createdAt) }),
    t.userActors.list({ orderBy: desc(schema.userActors.createdAt) }),
  ]);
  const byChannel = new Map<string, { channel: string; label: string; runs: number; usd: number; estimatedUsd: number; leads: number }>();
  const byDay = new Map<string, number>();
  let actual = 0;
  let estimated = 0;
  for (const r of rows) {
    const c = committedUsd(r);
    actual += c;
    estimated += r.estimatedUsd;
    const k = byChannel.get(r.channel) ?? { channel: r.channel, label: labelOf(r.channel), runs: 0, usd: 0, estimatedUsd: 0, leads: 0 };
    k.runs++;
    k.usd += c;
    k.estimatedUsd += r.estimatedUsd;
    k.leads += r.importedAdded;
    byChannel.set(r.channel, k);
    const day = r.createdAt.toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + c);
  }
  return {
    configured: providerConfigured(),
    limits: {
      perCallUsd: l.perCallUsd, perDayUsd: l.perDayUsd,
      /** 实际放行的并发（可用账户 × 每账户并发，受环境变量封顶），不是配置值 */
      maxConcurrent: cap.total, capacity: cap,
      creditsPerUsd: l.creditsPerUsd, staleDays: l.staleDays, minUsd: l.minUsd,
    },
    usage: {
      used24h: u.used24h,
      running: u.running,
      last30dUsd: r3(actual),
      last30dEstimatedUsd: r3(estimated),
      runs30d: rows.length,
      byChannel: [...byChannel.values()].map((x) => ({ ...x, usd: r3(x.usd), estimatedUsd: r3(x.estimatedUsd) })).sort((a, b) => b.usd - a.usd),
      daily: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-14).map(([day, usd]) => ({ day, usd: r3(usd) })),
    },
    channels: catalogView(),
    userActors: mine.map((a) => ({
      id: a.id,
      actor: a.actorId,
      channel: a.channel,
      channelLabel: labelOf(a.channel),
      label: a.label,
      note: a.note,
      unitUsd: a.unitUsd,
      inputTemplate: parse(a.inputTemplate),
      createdAt: a.createdAt.toISOString(),
    })),
    runs: rows.slice(0, 30).map(runView),
  };
}

/** 一次运行的完整追溯信息：actor、参数、原始快照、产出的线索 */
export async function runDetail(userId: string, id: string) {
  const t = tenant(userId);
  const r = await t.actorRuns.get(id);
  if (!r) return undefined;
  const sources = await t.leadSources.list({ where: eq(schema.leadSources.runId, id), limit: 500 });
  const ids = [...new Set(sources.map((s) => s.customerId))];
  const customers = ids.length ? await t.customers.list({ where: inArray(schema.customers.id, ids) }) : [];
  return {
    run: { ...runView(r), input: parse(r.input), params: parse(r.params), rawSample: parse(r.rawSample), rawTruncated: r.rawTruncated },
    leads: sources.map((s) => {
      const c = customers.find((x) => x.id === s.customerId);
      return {
        customerId: s.customerId,
        companyName: c?.companyName ?? "（已删除）",
        website: c?.website ?? "",
        email: c?.email ?? "",
        confidence: s.confidence,
        sourceUrl: s.sourceUrl,
        fields: parse(s.fields),
      };
    }),
  };
}

/** 客户详情里的“来源与证据”：每次命中一条，附带运行的 actor 与参数 */
export async function sourcesFor(userId: string, customerId: string) {
  const t = tenant(userId);
  const rows = await t.leadSources.list({ where: eq(schema.leadSources.customerId, customerId), orderBy: desc(schema.leadSources.createdAt), limit: 50 });
  const runIds = [...new Set(rows.map((r) => r.runId).filter(Boolean))];
  const runs = runIds.length ? await t.actorRuns.list({ where: inArray(schema.actorRuns.id, runIds) }) : [];
  return rows.map((s) => {
    const run = runs.find((r) => r.id === s.runId);
    return {
      id: s.id,
      channel: s.channel,
      channelLabel: labelOf(s.channel),
      sourceUrl: s.sourceUrl,
      confidence: s.confidence,
      tags: parse(s.tags),
      fields: parse(s.fields),
      evidence: parse(s.evidence),
      runId: s.runId,
      actor: actorRef(s.actorId),
      runStatus: run?.status ?? null,
      runInput: run ? parse(run.input) : null,
      createdAt: s.createdAt.toISOString(),
    };
  });
}
