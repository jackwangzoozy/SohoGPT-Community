/**
 * 「品类 / 产品线」的解析与取值口径 —— 全项目只此一份。
 *
 * 为什么要单独一个模块：公司档案页、对话建档、托管任务表单都要把用户填的
 * 产品文本拆成一条条产品线，而客户端组件**不能** import `lib/onboarding.ts`
 * （那里拉了一堆服务端状态机）。所以把纯函数放这里，onboarding 反过来引它。
 *
 * 两个概念别混：
 * · `companies.product`        自由文本，多数时候「每行一个产品」，也可能是一句话；
 * · `companies.mainCategories` 写作标准 v2 的「主打品类，2–3 个，逗号分隔」。
 * 两者都当候选来源，去重后给下拉用。
 */

/** 一套分隔符走完：换行、顿号、逗号、斜杠、分号、竖线。中英文都算。 */
const SEPARATORS = /[、,，/;；|\n\r]+/;

/** 把一段产品文本拆成产品线列表（去空格、去空项，不改大小写也不翻译）。 */
export function productLines(text: string | null | undefined): string[] {
  return String(text ?? "")
    .split(SEPARATORS)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 建任务表单的品类候选：公司产品线 + 主打品类，按出现顺序去重。
 *
 * 去重用大小写不敏感的 key 比较，但**保留用户原来的写法** —— 界面上显示
 * 「宠物饮水机」而不是被规范化后的「宠物饮水机 」这种。
 */
export function productCandidates(product: string | null | undefined, mainCategories: string | null | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of [...productLines(product), ...productLines(mainCategories)]) {
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

/**
 * 这一轮该按哪条产品线干活：任务选了就用任务的，没选（空串）就退回公司全部产品线。
 *
 * 老任务没有这一列（迁移后为 ""），走的是同一句回退，行为跟改动前完全一致。
 * 调用方通常还要再接一层 `|| keywords.join(", ")`：连公司产品都没填时按关键词凑。
 */
export function effectiveProduct(campaignProduct: string | null | undefined, companyProduct: string | null | undefined): string {
  const picked = String(campaignProduct ?? "").trim();
  return picked || String(companyProduct ?? "").trim();
}

/** 界面上怎么称呼「没选品类」这个选项。 */
export const ALL_PRODUCT_LINES = "全部产品线";
/** 下拉里「全部产品线」那一项的 value（空串要留给「还没选」，两者必须能区分开）。 */
export const ALL_PRODUCT_LINES_VALUE = "__all__";
/** 下拉里「自己写一个」那一项的 value。 */
export const CUSTOM_PRODUCT_LINES = "__custom__";
