/**
 * API管理中心：供应商注册表。
 *
 * 这里是「有哪些外部服务、按什么单位计费、怎么验证密钥」的唯一出处。
 * 界面、调度、账本、成本分析都读这一份，不要在别处再写一遍 provider 名字和单位。
 *
 * 价格口径（重要）：
 * - `unitPriceUsd` 只是**可核实的参考单价**，`priceVerified=false` 时界面上标注「待核实」，
 *   成本分析里这类费用单独列，不冒充官方账单。
 * - 供应商真实账单以控制台为准；本系统记录的是「按调用量 × 单价」的估算 + Apify 平台回报的实际花费。
 */
import { and, eq, sql } from "drizzle-orm";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";

export type ProviderId = "apify" | "exa" | "tavily" | "deepseek" | "cloudflare" | "self_crawl";

export type ProviderKind = "search" | "actor" | "llm" | "image" | "crawler";
export type QuotaPeriod = "day" | "month" | "none";
export type SchedulingPolicy = "priority" | "round_robin" | "rotate" | "quota_first" | "cost_first" | "manual";

export type ProviderDef = {
  id: ProviderId;
  label: string;
  kind: ProviderKind;
  /** 计费单位：credit（Tavily）、usd（Apify/Exa）、token（DeepSeek）、neuron（Cloudflare）、request（自建爬虫） */
  unit: "credit" | "usd" | "request" | "token" | "neuron";
  unitPriceUsd: number;
  priceVerified: boolean;
  quotaPeriod: QuotaPeriod;
  capabilities: string[];
  /** 默认调度策略：同供应商内部按账户优先级 */
  schedulingPolicy: SchedulingPolicy;
  /** 需要 Key 的供应商才允许「添加 API Key」 */
  needsKey: boolean;
  note: string;
};

/**
 * 六家（五家外部 + 自建爬虫）。
 * 顺序 = 界面上的默认顺序，也是成本分析里的展示顺序。
 *
 * 1129：Hunter 已下线并从注册表移除。库里可能还留着历史 api_providers 行与账本记录，
 * 那些是账单凭据，不删；只是不再出现在可选供应商里。
 */
export const PROVIDERS: ProviderDef[] = [
  {
    id: "apify",
    label: "Apify",
    kind: "actor",
    unit: "usd",
    unitPriceUsd: 0,
    priceVerified: false,
    quotaPeriod: "month",
    capabilities: ["地图", "海关", "网页搜索", "LinkedIn", "Facebook", "WhatsApp 核验"],
    schedulingPolicy: "priority",
    needsKey: true,
    note: "按 run 实际花费（平台回报 usageTotalUsd）；单 run 与每日上限见 SOHOGPT_APIFY_*",
  },
  {
    id: "exa",
    label: "Exa",
    kind: "search",
    unit: "request",
    // 代码注释写 $7/1k 请求含 10 条 → $0.007/次；未与账单核对，标待核实
    unitPriceUsd: 0.007,
    priceVerified: false,
    quotaPeriod: "month",
    capabilities: ["公司库检索", "人物检索", "通用网页搜索"],
    schedulingPolicy: "priority",
    needsKey: true,
    note: "按请求计费，超出 10 条另计；单价来自代码注释，需按 Exa 控制台核实",
  },
  {
    id: "tavily",
    label: "Tavily",
    kind: "search",
    unit: "credit",
    unitPriceUsd: 0,
    priceVerified: false,
    quotaPeriod: "month",
    capabilities: ["通用搜索", "网页补邮箱", "公司官网识别"],
    schedulingPolicy: "priority",
    needsKey: true,
    note: "basic / advanced 两档 credit 倍率不同，本系统全部用 basic；倍率待核实",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "llm",
    unit: "token",
    unitPriceUsd: 0,
    priceVerified: false,
    quotaPeriod: "none",
    capabilities: ["城市计划", "搜索词", "简介压缩", "背调", "写信"],
    schedulingPolicy: "priority",
    needsKey: true,
    note: "按输入/输出 token 计费；余额可用 /user/balance 读取，单价与 token 量按实际账单核实",
  },
  {
    id: "cloudflare",
    label: "Cloudflare Workers AI",
    kind: "image",
    unit: "neuron",
    unitPriceUsd: 0,
    priceVerified: false,
    quotaPeriod: "day",
    capabilities: ["图片生成", "文本生成"],
    schedulingPolicy: "priority",
    needsKey: true,
    note: "按 Neurons 计费，不同模型分别统计；需要 Account ID 才能验证",
  },
  {
    id: "self_crawl",
    label: "自建爬虫",
    kind: "crawler",
    unit: "request",
    unitPriceUsd: 0,
    priceVerified: true,
    quotaPeriod: "none",
    capabilities: ["官网正文", "联系页", "robots.txt 检查"],
    schedulingPolicy: "priority",
    needsKey: false,
    note: "不消耗第三方 credit；服务器与带宽成本单独记录，不按 API 费用计价",
  },
];

export const providerOf = (id: string): ProviderDef | undefined => PROVIDERS.find((p) => p.id === id);
export const providerLabel = (id: string) => providerOf(id)?.label ?? (id || "未知服务");
export const needsKey = (id: string) => providerOf(id)?.needsKey ?? true;

/** 供应商专属字段（新增账户表单按它动态出现，不给所有平台套同一张表） */
export const PROVIDER_FIELDS: Record<string, { key: string; label: string; required?: boolean; hint?: string }[]> = {
  cloudflare: [{ key: "externalAccountId", label: "Account ID", required: true, hint: "Cloudflare 控制台右侧的账户 ID，验证与用量查询都要用" }],
  apify: [{ key: "externalAccountId", label: "账户标识（可选）", hint: "填用户名便于核对归属；留空则由密钥指纹判断是否同一账户" }],
  deepseek: [{ key: "externalAccountId", label: "账户标识（可选）", hint: "用于确认两个 Key 是否属于同一账户" }],
  exa: [{ key: "externalAccountId", label: "账户标识（可选）" }],
  tavily: [{ key: "externalAccountId", label: "账户标识（可选）" }],
};

/**
 * 把注册表写进数据库（幂等）。
 * - 缺的补上，已有的**不覆盖**：管理员改过的单价、策略、说明不会被重启冲掉。
 * - 每次读取前调用一次，保证老库升级后立刻能看到六家供应商。
 */
export async function ensureProviders() {
  const now = new Date();
  await asSystem(async (tx) => {
    for (const p of PROVIDERS) {
      await tx
        .insert(schema.apiProviders)
        .values({
          id: p.id,
          label: p.label,
          kind: p.kind,
          unit: p.unit,
          unitPriceUsd: p.unitPriceUsd,
          priceVerified: p.priceVerified,
          quotaPeriod: p.quotaPeriod,
          capabilities: JSON.stringify(p.capabilities),
          schedulingPolicy: p.schedulingPolicy,
          enabled: true,
          note: p.note,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: schema.apiProviders.id });
    }
  });
}

export async function listProviders() {
  await ensureProviders();
  return asSystem((tx) => tx.select().from(schema.apiProviders).orderBy(schema.apiProviders.id));
}

export async function getProvider(id: string) {
  await ensureProviders();
  const [row] = await asSystem((tx) => tx.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, id)).limit(1));
  return row;
}

/** 更新供应商级配置（单价、策略、启用、说明）。单价改动不追改历史账本。 */
export async function updateProvider(
  id: string,
  patch: { unitPriceUsd?: number; priceVerified?: boolean; schedulingPolicy?: SchedulingPolicy; enabled?: boolean; note?: string },
) {
  await ensureProviders();
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (typeof patch.unitPriceUsd === "number" && Number.isFinite(patch.unitPriceUsd) && patch.unitPriceUsd >= 0) set.unitPriceUsd = patch.unitPriceUsd;
  if (typeof patch.priceVerified === "boolean") set.priceVerified = patch.priceVerified;
  if (patch.schedulingPolicy) set.schedulingPolicy = patch.schedulingPolicy;
  if (typeof patch.enabled === "boolean") set.enabled = patch.enabled;
  if (typeof patch.note === "string") set.note = patch.note.slice(0, 500);
  await asSystem((tx) => tx.update(schema.apiProviders).set(set).where(eq(schema.apiProviders.id, id)));
}

/** 供应商当前是否「有可用账户」——调度前的粗判断，真正选择走 scheduler.pickAccount */
export async function providerHasActiveAccount(providerId: string) {
  const [row] = await asSystem((tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.apiProviderAccounts)
      .where(and(eq(schema.apiProviderAccounts.providerId, providerId), eq(schema.apiProviderAccounts.status, "active"))),
  );
  return Number(row?.n ?? 0) > 0;
}
