/**
 * 中文业务词 → 英文检索输入。
 *
 * 分工（2026-11 定）：
 *   静态表 —— 只放「买家角色」和「国家/城市」。这两类是封闭集合、几乎不变，查表零延迟零成本。
 *   大模型 —— **所有品类/产品词一律实时翻译**。卖家随时会换品类（宠物喂食用品、发饰、水果……），
 *             写死品类表等于把没收录的品类判死，所以这里刻意不保留任何品类词表。
 *
 * 为什么必须翻译：托管输入全是中文，而 Hunter 的 keywords、Exa 的 query 必须落在英文语义空间。
 * 实测把真实产物原样下推：
 *   query    = 进口商/分销商 of 宠物喂食用品 company in Riyadh, Jeddah, Dammam Saudi Arabia
 *   keywords = ["进口商", "分销商 of 宠物喂食用品 company", "Riyadh"]
 * 中文部分零召回，只剩地名生效（Hunter 的 keywords 是对「公司名 + 描述」做 OR 匹配），
 * 捞回来的是 Riyadh Air、利雅得市政厅、吉达大学。换成英文词后同一国家给出的是本地贸易商。
 *
 * 降级：翻译失败 → 该词缺席，绝不把中文下推（中文进 query 只会带来地名噪音）。
 * 代价要说清楚：品类全压在模型上，所以这条路依赖模型可用。模型挂了会只剩买家角色词，
 * 召回会变宽变脏——实测「只放 distributor / wholesaler」时头部全是跨行业经销商。
 */
import { aiKey } from "@/lib/env";
import { completeChat } from "@/lib/ai";
import { countryLocation } from "@/lib/markets";

/** 中日韩统一表意文字：判断一个词还需不需要翻译 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

export function needsTranslation(s: string) {
  return CJK.test(s);
}

/**
 * 买家角色（只管「是什么身份」，不管「卖什么」）。
 * 键按长度从长到短匹配，所以「进口商/分销商」优先命中整体，而不是先撞上「分销商」。
 * 行业属性不放这里——「宠物用品分销商」靠子串命中「分销商」即可，品类由产品字段提供。
 */
const ROLE_TABLE: Record<string, string[]> = {
  "进口商/分销商": ["importer", "distributor"],
  "进口商、分销商": ["importer", "distributor"],
  "进口商和分销商": ["importer", "distributor"],
  "经销商/分销商": ["distributor", "dealer"],
  "进口商": ["importer"],
  "分销商": ["distributor"],
  "经销商": ["distributor"],
  "批发商": ["wholesaler"],
  "贸易商": ["trading company"],
  "贸易公司": ["trading company"],
  "代理商": ["agent"],
  "零售商": ["retailer"],
  "零售连锁": ["retail chain"],
  "连锁店": ["retail chain"],
  "专卖店": ["specialty store"],
  "门店": ["retail store"],
  "超市": ["supermarket chain"],
  "百货": ["department store"],
  "电商卖家": ["e-commerce seller"],
  "电商": ["e-commerce"],
  "网店": ["online store"],
  "品牌方": ["brand owner"],
  "采购商": ["buyer"],
  "工程商": ["contractor"],
  "项目商": ["project contractor"],
  "装修公司": ["fit-out contractor"],
};

const ROLE_KEYS = Object.keys(ROLE_TABLE).sort((a, b) => b.length - a.length);

/** 把一段文本按标点拆成候选片段；英文短语保持完整（只在逗号/分号处断） */
export function splitTerms(raw: string): string[] {
  return String(raw ?? "")
    .split(/[，,、；;：:|\/\n\r]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

/**
 * 清洗用户/模型给的品类词：补不齐的括号去掉、连续空白压成一个。
 *
 * 真实案例：库里的买家类型是 `宠物连锁零售采购（Pet retail`（右括号被截断了）。
 * 这种值一路传到搜索层，整句被当成参数发出去，Hunter 直接 400 invalid_input ——
 * 我们在界面上只看到「请求被拒」，根本看不出是谁写坏了这个词。
 * 清理时**保留括号里的字**（"（Pet retail" → " Pet retail"），只是不让残缺的括号继续往下传。
 */
export function cleanTerm(raw: string): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const opens = (s.match(/[（(]/g) ?? []).length;
  const closes = (s.match(/[）)]/g) ?? []).length;
  const out = opens === closes ? s : s.replace(/[（()）]/g, " ");
  return out.replace(/\s+/g, " ").trim();
}

/**
 * 查买家角色。按「在串里出现的先后」匹配，同位置长键优先——被更长命中覆盖掉的短键不重复加。
 * 查不到返回 []（不返回原中文：中文进 keywords 没有召回）。
 */
export function buyerRoleEn(raw: string): string[] {
  const out: string[] = [];
  for (const seg of splitTerms(raw)) {
    if (!needsTranslation(seg)) {
      const en = seg.toLowerCase();
      if (!out.includes(en)) out.push(en);
      continue;
    }
    const matched = ROLE_KEYS.map((key) => ({ key, at: seg.indexOf(key) }))
      .filter((x) => x.at >= 0)
      .sort((a, b) => a.at - b.at || b.key.length - a.key.length);
    const hit: string[] = [];
    for (const { key } of matched) {
      if (hit.some((h) => h.includes(key))) continue;
      hit.push(key);
      for (const x of ROLE_TABLE[key]!) if (!out.includes(x)) out.push(x);
      if (out.length >= 2) return out.slice(0, 2);
    }
  }
  return out.slice(0, 2);
}

/** 已经是英文的片段原样（小写）返回；中文不在这一层处理 */
export function englishTerms(raw: string): string[] {
  return splitTerms(raw)
    .filter((s) => !needsTranslation(s))
    .map((s) => s.toLowerCase());
}

/** 需要翻译的中文片段（去重、去空） */
export function chineseSegments(raw: string): string[] {
  return [...new Set(splitTerms(raw).filter(needsTranslation))];
}

export type Translate = (items: string[]) => Promise<Record<string, string>>;

/** 进程内缓存：同一个中文词只翻一次（4 路并发 + 每轮复用都靠它）；超过 800 条整体清空，避免长跑进程无限涨 */
const CACHE = new Map<string, string>();
const CACHE_MAX = 800;

function cacheSet(zh: string, en: string) {
  if (CACHE.size >= CACHE_MAX) CACHE.clear();
  CACHE.set(zh, en);
}

/** 清缓存（测试用） */
export function resetTermCache() {
  CACHE.clear();
}

/** 单次最多送几个片段去翻译，避免一轮把长句全塞进去 */
const MAX_SEGMENTS_PER_CALL = 8;

function parseTranslation(raw: string): Record<string, string> {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return {};
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const text = String(v ?? "").trim();
      if (!text || needsTranslation(text)) continue; // 模型把中文还回来，等于没翻
      out[k.trim()] = text;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 中文 → 英文业务词。品类词在这里实时翻（没有静态表），结果按原词缓存。
 * 模型不可用或翻译失败时未覆盖的词直接缺席，不返回中文。
 */
export async function translateZhToEn(items: string[]): Promise<Record<string, string>> {
  const need = [...new Set(items.map((s) => String(s ?? "").trim()).filter((s) => s && needsTranslation(s)))];
  const out: Record<string, string> = {};
  const miss: string[] = [];
  for (const zh of need) {
    const hit = CACHE.get(zh);
    if (hit) out[zh] = hit;
    else miss.push(zh);
  }
  if (!miss.length || !aiKey()) return out;

  try {
    const raw = await completeChat(
      [
        {
          role: "system",
          content: [
            "你是外贸选品顾问。把用户给的中文业务词，翻成海外买家和供应商在公司简介、网站标题里真会出现的英文说法，用于 B2B 采购检索。",
            "规则：",
            "1. 每个中文词给 1–3 个英文名词短语，逗号分隔、全小写、每个短语 2–4 个词；",
            "2. 用品类/行业通用叫法，不要直译、不要拼音、不要品牌名、不要形容词堆砌；",
            "3. 只给同义或近义叫法，不要扩成相关的不同产品形态或上位品类（原文是鲜荔枝，就不要给 canned lychee、juice）；",
            "4. 买家角色翻成角色词（importer / distributor / wholesaler / retailer 这类）；",
            "5. 不要输出中文。",
            '只输出 JSON 对象，键是给的中文原词：{"宠物喂食用品":"pet feeding supplies, pet bowls, pet feeders","分销商":"distributor"}',
          ].join("\n"),
        },
        { role: "user", content: JSON.stringify({ terms: miss }) },
      ],
      AbortSignal.timeout(Number(process.env.AI_DISCOVER_TIMEOUT_MS) || 30_000),
      "judge",
    );
    const parsed = parseTranslation(raw);
    for (const [zh, en] of Object.entries(parsed)) {
      if (!miss.includes(zh)) continue;
      cacheSet(zh, en);
      out[zh] = en;
    }
  } catch {
    // 翻不出来就缺席，别退回中文
  }
  return out;
}

export type BusinessTerms = {
  /** 买家角色英文词，如 ["importer","distributor"] */
  roles: string[];
  /** 品类英文词（全部来自模型翻译或英文原文），如 ["pet feeding supplies","pet bowls"] */
  products: string[];
  /** 拼成短语给 Exa 画像句用，如 "pet feeding supplies, pet bowls and pet feeders" */
  productPhrase: string;
  /** 下推给 Hunter 的最终词表：品类词在前、买家角色在后 */
  keywords: string[];
  /** 实际生效的行业锚点（空串 = 档案没填行业，或品类短语已自带行业词），排查用 */
  anchor: string;
  /** 靠模型译出来的原词（排查用） */
  translated: string[];
  /** 需要翻译但没译出来的中文片段（模型不可用/超时会出现在这里） */
  missing: string[];
};

/** 三词并列更自然：a, b and c */
function joinPhrase(list: string[]): string {
  if (list.length <= 1) return list[0] ?? "";
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

/** 模型返回的一格可能带多个说法（逗号分隔），拆开并过滤掉中文 */
function expandCell(value: string | undefined): string[] {
  return String(value ?? "")
    .split(/[,，]/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2 && !needsTranslation(s));
}

/**
 * 多段轮流取，而不是把第一段取空。
 * 模型常给一个词配 2 个近义说法，如果按段顺序填满名额，
 * 「猫碗 / 狗碗 / 自动喂食器」会变成「cat bowls, cat dishes, dog bowls」——第三个品类直接丢了。
 * 轮流取第一轮就是 cat bowls / dog bowls / automatic feeders。
 */
function roundRobin(groups: string[][]): string[] {
  const out: string[] = [];
  const depth = groups.reduce((m, g) => Math.max(m, g.length), 0);
  for (let i = 0; i < depth; i++) {
    for (const g of groups) {
      const v = g[i];
      if (v && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

/**
 * 行业锚点：把「宠物用品」这类行业词收成一个能修饰品类的短词（pet / hotel / …）。
 *
 * 为什么必须有：检索词只从 product 取品类短语、从 buyerType 取角色词，行业属性在建表时就丢了
 * （ROLE_TABLE 的注释写明「行业属性不放这里，品类由产品字段提供」）。于是 product 写成
 * "Slow feeder bowls & plates" 时，Exa 画像句变成
 * "distributor of slow feeder bowls & plates in Los Angeles" —— "bowls & plates" 在英文里首先
 * 是餐具，召回一堆餐厅用碗盘的批发商；抓完官网再被判「产品不是核心采购品类」。
 * 2026-11-27 宠物慢食碗任务：12 家餐饮用品商合格率 0，占不合格线索的 11%。
 *
 * 归一规则：短语尾词是 supplies / products / accessories 这类泛词时去掉，只留定语。
 * 不做更激进的截词 —— "stainless steel kitchenware" 截成 stainless 是错的。
 */
const GENERIC_SUFFIX = new Set([
  "supplies", "supply", "products", "product", "accessories", "accessory",
  "equipment", "goods", "items", "item", "ware", "wares", "industry", "industries",
]);

export function industryAnchor(raw: string) {
  const first = splitTerms(raw).find((s) => s.length >= 2) ?? "";
  const words = first.toLowerCase().split(/\s+/).filter(Boolean);
  while (words.length > 1 && GENERIC_SUFFIX.has(words[words.length - 1]!)) words.pop();
  return words.join(" ");
}

/** 品类词上限：实测超过 3 个只扩召回池、不改头部，还拉低精度 */
const MAX_PRODUCTS = 3;
const MAX_ROLES = 2;
const MAX_KEYWORDS = 5;

/**
 * 把托管输入（中文买家类型 + 中文产品 + 关键词）变成两套英文输入：
 *   products/roles → Hunter 的结构化 keywords（品类在前，实测再多只扩池不改头部）
 *   productPhrase  → Exa 画像句里的品类短语
 *
 * 品类词没有静态表：英文原样用，中文一律走 translate。
 */
export async function businessTerms(input: {
  buyerType?: string;
  product?: string;
  /**
   * 行业锚点（公司档案的 industry，例如「宠物用品」）。
   * 只在品类短语本身不含这个行业词时补进去，把 "slow feeder bowls & plates"
   * 变成 "pet slow feeder bowls & plates" —— 少了它，英文语义里就只剩「碗盘」，
   * 会召回餐厅用碗盘批发商，再被判「产品不是核心采购品类」。
   */
  industry?: string;
  /** 额外关键词（任务里填的关键词），同样要过一遍翻译 */
  extra?: string[];
  translate?: Translate;
}): Promise<BusinessTerms> {
  const translate = input.translate ?? translateZhToEn;
  const buyerType = String(input.buyerType ?? "").trim();
  const product = String(input.product ?? "").trim();
  const industry = String(input.industry ?? "").trim();
  const extra = (input.extra ?? []).map((s) => String(s ?? "").trim()).filter(Boolean);

  const roles = buyerRoleEn(buyerType);

  // 英文片段直接可用；中文片段全部要翻（品类没有静态表）
  const productEn = englishTerms(product);
  const productZh = chineseSegments(product);
  // 买家类型没被静态表命中时，把它的中文也交给模型（例如「宠物连锁店」这类新角色）
  const roleZh = roles.length ? [] : chineseSegments(buyerType);
  const extraEn = extra.flatMap(englishTerms);
  const extraZh = extra.flatMap(chineseSegments);
  const industryEn = englishTerms(industry);
  const industryZh = chineseSegments(industry);

  // 行业词排最前：它是兜底锚点，被 8 段上限截掉就白写了
  const need = [...new Set([...industryZh, ...productZh, ...roleZh, ...extraZh])].slice(0, MAX_SEGMENTS_PER_CALL);

  const translated: string[] = [];
  const missing: string[] = [];
  const zhRoles: string[] = [];
  let zhProducts: string[] = [];
  let zhExtra: string[] = [];
  let zhIndustry: string[] = [];

  if (need.length) {
    const map = await translate(need);
    /** 一段中文 → 一组候选英文说法（保持段序，具体名额由后面的 roundRobin 分配） */
    const groupsOf = (segs: string[]): string[][] => {
      const groups: string[][] = [];
      for (const zh of segs) {
        const got = expandCell(map[zh]);
        if (got.length) {
          groups.push(got);
          translated.push(zh);
        } else missing.push(zh);
      }
      return groups;
    };

    zhRoles.push(...groupsOf(roleZh).flat());
    zhProducts = roundRobin(groupsOf(productZh));
    zhExtra = roundRobin(groupsOf(extraZh));
    zhIndustry = roundRobin(groupsOf(industryZh));
  }

  const allRoles = [...new Set([...roles, ...zhRoles])].slice(0, MAX_ROLES);
  // 顺序即优先级：产品字段在前，其次额外关键词（品类词排在买家角色之前）
  const products = [...new Set([...productEn, ...zhProducts, ...extraEn, ...zhExtra])].slice(0, MAX_PRODUCTS);
  // 行业锚点只修饰第一个品类词，不占品类名额：products 仍是最多 3 个，只把 anchors 前置。
  // 已经含行业词的短语不动（"pet bowls" 不会变成 "pet pet bowls"）。
  const anchor = industryAnchor(industryEn[0] ?? zhIndustry[0] ?? "");
  if (anchor && products.length) {
    const words = anchor.split(" ").filter((w) => w.length >= 3);
    const covered = words.length > 0 && products.some((p) => words.every((w) => p.includes(w)));
    if (!covered) products[0] = `${anchor} ${products[0]}`;
  }
  const keywords = [...new Set([...products, ...allRoles])].slice(0, MAX_KEYWORDS);

  return {
    roles: allRoles,
    products,
    productPhrase: joinPhrase(products),
    keywords,
    anchor,
    translated: [...new Set(translated)],
    missing: [...new Set(missing)],
  };
}

/**
 * 拿一个可以直接拼进检索词的行业锚点（已翻译、已归一）。
 * 同步函数里用不了异步翻译，所以海关那条路先在外面调它，把结果传下去。
 */
export async function anchorFor(raw: string, translate: Translate = translateZhToEn): Promise<string> {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  const en = englishTerms(text);
  if (en.length) return industryAnchor(en[0]!);
  const segs = chineseSegments(text);
  if (!segs.length) return "";
  const map = await translate(segs);
  return industryAnchor(expandCell(map[segs[0]!])[0] ?? "");
}

/**
 * 给 Exa 的「公司画像句」。
 * Exa 只有语义检索、没有结构化地区过滤，所以这句话要读起来像在描述一家公司本身，
 * 而不是「我要找什么」——主语是公司，地区放句尾。
 * 不含任何行业假设：没产品词就只写「进口商/分销商 + 地点」，绝不补一个默认品类。
 */
export function exaCompanyQuery(input: {
  roles: string[];
  productPhrase: string;
  cities: string[];
  countryEn: string;
}) {
  const role = input.roles.length ? joinPhrase(input.roles) : "distributor or wholesaler";
  const what = input.productPhrase && !needsTranslation(input.productPhrase) ? ` of ${input.productPhrase}` : "";
  const where = [...input.cities, input.countryEn].filter((s) => s && !needsTranslation(s)).join(", ");
  return `${role}${what}${where ? ` in ${where}` : ""}`;
}

/** Exa 的 objective 是「重排目标」，不是过滤器：写正面描述，别写 exclude（它不懂），也别写死行业 */
export function buyerObjective(input: { productPhrase: string; countryEn: string }) {
  const where = input.countryEn && !needsTranslation(input.countryEn) ? ` in ${input.countryEn}` : "";
  const what = input.productPhrase && !needsTranslation(input.productPhrase) ? ` ${input.productPhrase}` : " these products";
  return `Companies${where} that buy${what} from overseas manufacturers and resell or distribute them locally to businesses and consumers.`;
}

/**
 * 国家名 → 英文。markets 表（静态）能覆盖就直接用；覆盖不到的中文名翻一次。
 * 翻不出来返回空串——空的地区词比中文地区词安全（后者会污染 query）。
 */
export async function countryEnglish(raw: string, translate: Translate = translateZhToEn): Promise<string> {
  const key = String(raw ?? "").trim();
  if (!key) return "";
  const mapped = countryLocation(key);
  if (!needsTranslation(mapped)) return mapped;
  const map = await translate([mapped]);
  const en = expandCell(map[mapped])[0] ?? "";
  return needsTranslation(en) ? "" : en;
}
