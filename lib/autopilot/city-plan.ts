/**
 * 每个市场国「翻哪些城市」。
 *
 * 以前是写死的静态表（lib/markets 的 MARKET_CITIES），那张表是酒店布草时代按**旅游城市**挑的，
 * 跟客户档案里的产品没有任何关系 —— 卖宠物喂食用品却去翻拉斯维加斯，量当然上不去。
 *
 * 现在分三层：
 *   1. 任务自己的城市计划（campaigns.city_plan）—— 按「客户产品 × 国家」让模型列一遍，
 *      **不设上限**，生成后允许用户在界面上改；
 *   2. 没有计划时退到静态表 MARKET_CITIES（39 国 287 城，已按宠物喂食用品重写）；
 *   3. 连静态表都没有的国家 —— 返回空数组，`discoveryParams` 会 `spots = 1`，
 *      只能按词对翻几轮就停。这是**已知缺口**，不是「美国只有 5 个城市」那种误判。
 *
 * 为什么城市维度能放量：轮次公式 `R = 1 + pairs × spots`（pairs = ceil(词数/2) ≤ 4）。
 * 城市数就是「同一个词能在多少个地方再问一遍」，不设上限意味着只要这个国家还有城市没翻，就不会 `return null`。
 */
import { completeChat } from "@/lib/ai";
import { aiKey } from "@/lib/env";
import { log } from "@/lib/logger";
import { countryIso, countryLocation, MARKET_CITIES } from "@/lib/markets";

export type CityPlan = Record<string, string[]>;

/** 单个国家城市数量的安全阀：不是产品上限，是防模型抽风吐出几百个词把轮次算成几千轮 */
export const CITY_PLAN_SAFETY_MAX = 120;

const CITY_RE = /^[A-Za-z\u00C0-\u024F][A-Za-z\u00C0-\u024F\s.'’-]{1,59}$/;

/** 城市名清洗：去重（忽略大小写）、去掉代码块/项目符号/引号残留、丢掉不像地名的 */
export function cleanCities(list: unknown, max = CITY_PLAN_SAFETY_MAX): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const city = String(raw ?? "")
      .replace(/^[\s\-*•\d.、)（(]+/, "")
      .replace(/["'`。，,;；]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!city || city.length > 60 || !CITY_RE.test(city)) continue;
    const key = city.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(city);
    if (out.length >= max) break;
  }
  return out;
}

/** 存库/接口里的 city_plan → 结构；坏值一律当空（退静态表），不让任务停摆 */
export function parseCityPlan(raw: unknown): CityPlan {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: CityPlan = {};
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    const iso = key.trim().toUpperCase();
    const cities = cleanCities(list);
    if (iso && cities.length) out[iso] = cities;
  }
  return out;
}

/**
 * 这个市场国这一轮该翻哪些城市：任务自己的计划优先，没有就静态表兜底。
 * 顺带把城市登记给 Hunter 的关键词清洗（动态城市不在静态表里，不登记会被当成关键词）。
 */
export function citiesFor(country: string, plan?: CityPlan | null): string[] {
  const iso = countryIso(country);
  const planned = plan?.[cityPlanKey(country)];
  const cities = planned?.length ? planned : (MARKET_CITIES[iso] ?? []);
  // 1129：原来这里把城市名注册进 Hunter 的切词器（让 Discover 的 keywords 剔掉地名）。
  // Hunter 已删除，Exa 走的是语义检索，不需要这份词表。
  return cities;
}

export function cityPlanKey(country: string) {
  return countryIso(country) || country.trim().toUpperCase();
}

/** 这个国家这一轮能翻多少轮（给界面显示「还能翻几轮」用）：R = 1 + pairs × spots */
export function roundsFor(cities: number, terms: number) {
  const pairs = Math.max(1, Math.ceil(Math.max(1, terms) / 2));
  return 1 + pairs * Math.max(1, cities);
}

/** 把用户改的一两个国家合进整份计划（没提到的国家保持原样） */
export function mergeCityPlan(current: CityPlan, patch: CityPlan): CityPlan {
  return { ...current, ...patch };
}

/**
 * 按「客户产品 × 国家」列一遍该品类相关的城市。模型不可用/输出不合格返回 null（调用方退静态表）。
 *
 * 要点（写进 prompt 的）：
 *   - 不是列「这个国家有名的城市」，而是列「这个品类的货会经过/集散的地方」；
 *   - 三类地方都要有：清关口岸、区域分销枢纽、该品类批发集散地；
 *   - 不设数量上限，但也不要拿无关城市凑数。
 */
export async function aiCityPlan(input: {
  product: string;
  country: string;
  countryEn?: string;
  buyerType: string;
  keywords?: string[];
  /** 静态表里已有的城市，当参考，允许沿用也允许推翻 */
  reference?: string[];
  complete?: typeof completeChat;
}): Promise<string[] | null> {
  if (!aiKey() && !input.complete) return null;
  const run = input.complete ?? completeChat;
  const country = input.countryEn || countryLocation(input.country) || input.country;
  try {
    const raw = await run(
      [
        {
          role: "system",
          content: [
            "你是外贸获客研究员。给定「我方产品」和「目标国家」，列出这个品类在这国家**真正值得地毯式搜索的城市**。",
            "判断标准不是「这国家有名的城市」，而是这个品类的货会经过、会集散的地方，三类都要有：",
            "  1) 清关口岸：进口商真正提货的港口城市（如 Jebel Ali、Hamburg、Long Beach、Santos）；",
            "  2) 区域分销枢纽：州级/大区级批发商仓库所在地；",
            "  3) 该品类的批发集散地：有对应批发市场或产业集群的城市。",
            "刻意不要放纯旅游城市、会展城市、跟这个品类完全无关的城市。",
            "数量**不设上限**：这个国家有多少个真正相关的城市就给多少个（通常 10–40 个，小国可以更少），但不要凑数。",
            "reference 是系统静态表里的候选，可以参考、也可以推翻或补充。",
            "城市名用当地常用英文写法（不要带国家名，不要加「City of」）。",
            '只输出 JSON：{"cities":["..."]}。',
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify(
            {
              product: input.product,
              country,
              buyerType: input.buyerType,
              keywords: input.keywords ?? [],
              reference: (input.reference ?? []).slice(0, 40),
            },
            (k, v) => (k === "complete" ? undefined : v),
          ),
        },
      ],
      AbortSignal.timeout(Number(process.env.AI_DISCOVER_TIMEOUT_MS) || 60_000),
    );
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    const parsed = JSON.parse(raw.slice(start, end + 1)) as { cities?: unknown };
    const cities = cleanCities(parsed.cities);
    if (!cities.length) return null;
    if (cities.length >= CITY_PLAN_SAFETY_MAX) log.warn("[city-plan] 模型给的城市数量触到安全阀", { country, got: cities.length });
    return cities;
  } catch (e) {
    log.warn("[city-plan] 生成城市计划失败，退回静态表", { country, message: String((e as Error)?.message ?? e) });
    return null;
  }
}
