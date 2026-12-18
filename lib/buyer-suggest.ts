import { aiKey } from "@/lib/env";
/**
 * 按品牌资料推荐“该开发哪类客户”。结果存在公司记录上，资料没变就不再调模型。
 * 模型不可用或解析失败时给通用默认（进口商/分销商、批发商），不阻塞建任务。
 */
import { createHash } from "node:crypto";
import { completeChat } from "@/lib/ai";
import { tenant } from "@/lib/tenancy";

export type BuyerSuggestion = { type: string; reason: string };

/**
 * AI 一次最多给 6 类；用户自己最多能勾 8 类（前端 MAX_BUYERS / 接口 zod .max(8)）。
 * 三者的关系：AI 负责给一批够挑的候选，勾几个、勾不勾由用户定，所以 AI 上限比能选的上限小。
 */
export const MAX_SUGGESTIONS = 6;
/** 新建任务时默认勾选前几类（勾多了会撞国家 × 类型的 48 个单元上限） */
export const DEFAULT_SELECTED_BUYERS = 3;

export const FALLBACK_BUYERS: BuyerSuggestion[] = [
  { type: "进口商/分销商", reason: "从海外进货再转卖，单次量大，最常见的外贸买家" },
  { type: "批发商", reason: "批量采购后分销给本地零售或项目" },
];

type CompanyFacts = { name: string; product: string; description: string; advantage: string };

export function suggestionKey(c: CompanyFacts) {
  return createHash("sha256").update(JSON.stringify([c.name, c.product, c.description, c.advantage])).digest("hex").slice(0, 16);
}

/**
 * 建议词截断：宁可短，也不许切在括号里。
 *
 * 反例（2026-12-04 工单）：硬切 20 字会得到「宠物连锁零售采购（采购慢食碗、舔食垫及户」——
 * 左括号留下、右括号被切走。残缺括号会一路传下去：
 *   ① 检索层（Hunter 的 keywords 直接 400 invalid_input）；
 *   ② 建任务时 `cleanTerm()` 把不成对的括号换成空格，市场计划的原文和清洗值对不上，
 *      界面提示「市场计划与当前品牌、国家或买家类型不一致」，托管建不起来。
 * 所以超长且括号不闭合时，截到左括号之前。
 */
export function clipSuggestion(raw: string, max = 20) {
  const s = raw.trim();
  if (!s) return s;
  /*
   * 括号残缺一律先截到左括号之前 —— **不看长度**。
   * 原因是库里已经存了一批被旧逻辑切坏的 20 字缓存值，而读缓存时也要过这个函数
   * （parseSuggestions 每次都会重新解析 company.buyerSuggestions），
   * 只要这里按「括号优先」修，老缓存不用刷新也能变干净。
   */
  const opens = (s.match(/[（(]/g) ?? []).length;
  const closes = (s.match(/[）)]/g) ?? []).length;
  if (opens > closes) {
    const i = s.search(/[（(]/);
    if (i > 0) return s.slice(0, i).trim();
  }
  if (s.length <= max) return s;
  return s.slice(0, max).replace(/[、，,;；\s]+$/, "").trim();
}

export function parseSuggestions(raw: string): BuyerSuggestion[] {
  try {
    const start = raw.indexOf("[");
    const end = raw.lastIndexOf("]");
    const list = JSON.parse(start >= 0 && end > start ? raw.slice(start, end + 1) : raw) as unknown;
    if (!Array.isArray(list)) return [];
    const out: BuyerSuggestion[] = [];
    for (const item of list) {
      const type = clipSuggestion(String((item as { type?: unknown })?.type ?? "").trim(), 20);
      const reason = String((item as { reason?: unknown })?.reason ?? "").trim().slice(0, 40);
      if (type && !out.some((x) => x.type === type)) out.push({ type, reason });
    }
    return out.slice(0, MAX_SUGGESTIONS);
  } catch {
    return [];
  }
}

export async function askModel(c: CompanyFacts, complete: typeof completeChat = completeChat): Promise<BuyerSuggestion[]> {
  if (!aiKey() && complete === completeChat) return [];
  const raw = await complete(
    [
      {
        role: "system",
        content: [
          "你是外贸开发顾问。根据卖家的产品和介绍，推荐 3–6 类最可能通过冷邮件成交的海外买家类型。",
          "要求：类型名称贴合这个行业、具体到「卖什么 + 什么身份」，按卖家的产品实际去想，不要套用别的行业的例子；",
          "不要给“电商卖家”“品牌方”这类和产品无关的类型；",
          "按“冷邮件更容易回、单次采购量更大”的优先级排序；每类给一句不超过 25 字的中文理由；",
          "卖家是生产商时，不要推荐同类生产商。",
          '只输出 JSON 数组：[{"type":"…","reason":"…"}]',
        ].join("\n"),
      },
      { role: "user", content: JSON.stringify({ company: c.name, product: c.product, description: c.description.slice(0, 800), advantage: c.advantage.slice(0, 400) }) },
    ],
    AbortSignal.timeout(Number(process.env.AI_JUDGE_TIMEOUT_MS) || 60_000),
    "judge",
  );
  return parseSuggestions(raw);
}

/**
 * 取某个品牌的推荐客户类型；资料没变用缓存，否则调一次模型并存起来。
 *
 * `opts.product` = 建任务时选定的那条产品线（0044）。传了就用它替代公司档案里的 `product`
 * 去问模型 —— 同一个品牌推喂食器和推饮水机，该开发的客户类型本来就不一样。
 *
 * 缓存是**按「品牌 + 产品线」一起算指纹**的：换一条产品线指纹就变了，会重新问一次模型，
 * 不会把喂食器的推荐拿去给饮水器用。代价是几个品类共享 `companies.buyer_suggestions`
 * 这一格（后写的覆盖先写的），命中率低一点，但结果永远对得上当前品类。
 */
export async function buyerSuggestionsFor(
  userId: string,
  companyId: string,
  opts: { product?: string; complete?: typeof completeChat; refresh?: boolean } = {},
) {
  const t = tenant(userId);
  const company = companyId ? await t.companies.get(companyId) : (await t.companies.list({ limit: 1 }))[0];
  if (!company) return { companyId: "", companyName: "", product: "", suggestions: FALLBACK_BUYERS, source: "fallback" as const };
  const picked = String(opts.product ?? "").trim();
  // 没选品类（老入口、或公司设置页）就用公司档案里的全部产品线，行为与加品类之前一致
  const productText = picked || company.product;
  const facts: CompanyFacts = {
    name: company.name,
    product: productText,
    description: company.description,
    advantage: company.advantage,
  };
  const key = suggestionKey(facts);
  if (!opts.refresh && company.buyerSuggestionsKey === key) {
    const cached = parseSuggestions(company.buyerSuggestions);
    if (cached.length) return { companyId: company.id, companyName: company.name, product: productText, suggestions: cached, source: "cache" as const };
  }
  const fresh = await askModel(facts, opts.complete).catch(() => [] as BuyerSuggestion[]);
  if (fresh.length) {
    await t.companies.update(company.id, { buyerSuggestions: JSON.stringify(fresh), buyerSuggestionsKey: key });
    return { companyId: company.id, companyName: company.name, product: productText, suggestions: fresh, source: "ai" as const };
  }
  return { companyId: company.id, companyName: company.name, product: productText, suggestions: FALLBACK_BUYERS, source: "fallback" as const };
}
