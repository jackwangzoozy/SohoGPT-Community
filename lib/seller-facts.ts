import { productLines } from "./product-lines";

const words = (s: string) => s.toLowerCase().replace(/feeders?\b/g, "feeder").replace(/bowls?\b/g, "bowl").replace(/mats?\b/g, "mat").replace(/plates?\b/g, "plate").match(/[a-z]+|[\u3400-\u9fff]+/g) ?? [];
const generic = new Set(["pet", "products", "product", "various", "models", "with", "and", "for", "the", "of", "a", "an", "b2b"]);

/** 只处理可解释的词形，不凭空把平台说成工厂，也不把任意 since 年份当档案事实。 */
export function isSellerFact(sentence: string, seller: { name: string; products: string[]; foundedYear?: number | null }) {
  const lower = sentence.toLowerCase();
  const identity = (seller.name.trim() && words(sentence).join(" ").includes(words(seller.name).join(" "))) || /\b(?:we|our)\b|我们|我司|本公司/.test(lower);
  if (!identity) return false;
  const have = new Set(words(sentence));
  const category = seller.products.flatMap(productLines).some(p => {
    const tokens = words(p.replace(/\([^)]*\)/g, "")).filter(w => !generic.has(w));
    return tokens.length > 0 && tokens.filter(w => have.has(w)).length >= Math.min(2, tokens.length);
  });
  return category || Boolean(seller.foundedYear && sentence.includes(String(seller.foundedYear)));
}
