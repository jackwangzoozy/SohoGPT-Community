/** 本地 mock。只用于测试和本地假模型，不是生产兜底。优势名词短语会补成完整从句。 */

function words(text, n) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, n)
    .join(" ");
}

function subject(text) {
  // 标题硬上限 6 词（0123），mock 也必须按同一口径截断，不能靠 8 词通过
  const s = words(text, 6);
  return s || "Hello there";
}

/** 名词短语补上动词，避免 because short hotel runs 这种残句。 */
export function advantageClause(advantage) {
  const a = words(advantage, 8);
  if (!a) return "[可核实优势]";
  if (a.startsWith("[")) return a;
  if (/^(we|our|i|it|they|this|that|can|is|are|has|have|able)\b/i.test(a)) return a;
  return `we can handle ${a}`;
}

export function mockEmailFromMessages(messages) {
  const user = [...(messages || [])].reverse().find((m) => m && m.role === "user" && !String(m.content || "").startsWith("上一稿"));
  if (!user || typeof user.content !== "string") return null;
  let data;
  try {
    data = JSON.parse(user.content);
  } catch {
    return null;
  }
  if (!data?.lead || !data?.research || !data?.company) return null;
  const name = words(data.lead.companyName || "the team", 6);
  /**
   * 真实输入里切入点常常是中文。真实模型会「读懂再写成英文」，mock 也必须模拟这个意图：
   * 先剥掉 CJK 只留英文；如果一句英文都不剩（纯中文切入点），就用**我方产品/品类**作上下文
   * （这是已知事实，不是对客户的断言），绝不让中文原句进正文。
   */
  const latinOnly = (v) => String(v || "").replace(/[一-鿿]/g, " ").replace(/[　-〿＀-￯]/g, " ").replace(/\s+/g, " ").trim();
  const cutpointEn = latinOnly(data.research.business);
  const business = words(cutpointEn || latinOnly(data.company.product) || "your buyers", 8);
  const product = words(data.company.product || "[我方产品]", 6);
  const clause = advantageClause(data.company.advantage);
  const blob = `${business} ${name}`.toLowerCase();
  const variant = /hotel|room/.test(blob) ? 0 : /wholesale|textile|linen/.test(blob) ? 1 : /import|marina|equipment|stone|tile/.test(blob) ? 2 : [...name].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 3;
  const body =
    variant === 0
      ? `${name} runs ${business}. Our ${product} fits because ${clause}. Should I send a one-page spec?`
      : variant === 1
        ? `Buying at ${name} centers on ${business}. A ${product} note leads with that, and ${clause}. May I send one cut sheet?`
        : `${business} is the work ${name} does. Our ${product} note keeps one proof: ${clause}. Is a marked spec useful?`;
  return {
    closing: messages.some((m) => String(m.content).includes("大写 PHONE"))
      ? "Message me on WhatsApp at PHONE. If this isn't a fit, just say so."
      : "We can chat on WhatsApp. If it's not a fit, just let me know.",
    subjects: [subject(`${name} sourcing note`), subject(`${product} for ${name}`), subject(`Idea for ${name}`)],
    body,
    personalization: `用了客户「${name}」的业务「${business}」，以及我方产品「${product}」和优势从句「${clause}」。句式按客户名轮换，没有套用 I noticed your focus on。`,
  };
}
