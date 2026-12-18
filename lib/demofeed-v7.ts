import { createHash } from "node:crypto";
import data from "./demofeed-v7.0.json";
import { productClaimIssues } from "./product-catalog";
import { emailParts } from "./email-parts";
import type { ProductFact } from "./product-catalog";
import type { ResearchEvidence } from "./research";

type CatalogRow = { sku: string; name: string; series: string; page: number; material: string; size: string; capacity: string; kind: "core" | "rfq"; websiteUrl: string };
export const demofeedV7 = data as { version: string; document: string; sha256: string; records: CatalogRow[] };
const provider = "DEMOFEED-V7.0";
const maxEvidenceAgeMs = 30 * 86400000;
const block = "DEMOFEED 开发信需复核：买家商品、我方官网与 KB-B 对应型号、或当前草稿未通过核对";
const rules: Record<string, RegExp> = {
  "Smart Feeders": /\b(?:smart|automatic|wi[ -]?fi|camera)\s+(?:pet )?feeders?\b|智能喂食|自动喂食/i,
  "Water Fountains": /\b(?:water|drinking)\s+fountains?\b|\b(?:pet|cat|dog)\s+fountains?\b|饮水机/i,
  "Gravity Feeders & Waterers": /\bgravity\s+(?:pet )?(?:feeders?|waterers?|stations?)\b|重力喂食|重力饮水/i,
  "Pet Bowls & Feeding Stations": /\b(?:pet bowls?|feeding stations?|(?:non[- ]?spill|floating|raised|elevated|water) bowls?)\b|宠物碗|喂食台|防溢碗/i,
  "Food Storage & Accessories": /\b(?:food storage|food can covers?|food containers?|pet food scoops?)\b|粮食储存|宠物粮储|粮桶/i,
  "Slow Feeders": /\b(?:slow[ -]?feed(?:ers?|ing)?(?: bowls?)?|slow bowls?)\b|慢食碗|慢食盘/i,
  "Lick Mats & Lick Bowls": /\b(?:lick(?:ing)?[ -]?(?:mats?|bowls?)|lickimats?)\b|舔食垫|舔食碗/i,
  "Snuffle & Foraging Mats": /\b(?:snuffle|foraging)(?: mats?)?\b|嗅闻垫/i,
  "Puzzle Feeders": /\bpuzzle[ -]?(?:feeders?|feeding|toys?)\b|益智喂食|益智漏食/i,
  "Travel Bowls & Water Bottles": /\b(?:travel bowls?|(?:portable|folding|collapsible|pet|dog) water bottles?)\b|便携饮水|折叠碗/i,
  "Treat Pouches & Training Accessories": /\b(?:treat pouches?|training pouches?)\b|零食包|训犬包/i,
  "Treat Dispensing Toys": /\b(?:treat[ -]?dispens(?:ing|ers?)(?: toys?)?|treat balls?)\b|漏食玩具/i,
  "Dental & Chew Toys": /\b(?:(?:dental|chew|teething) toys?|dog chews?)\b|磨牙玩具|咀嚼玩具/i,
  "Interactive Toys": /\b(?:interactive toys?|cat teaser|cat wands?)\b|互动玩具|逗猫棒/i,
};
const detailPath = /\/(?:products?|p|item|shop)\/[^\/]+\/?$/i;

export type DemoFeedBuyerResearch = {
  stage: "no_official_site" | "awaiting_official_evidence" | "category_observed" | "listing_observed";
  categories: string[];
  categoryUrls: string[];
  listingCount: number;
  retailBand: { currency: string; min: number; max: number; median: number; count: number } | null;
};
const categoryPath = /\/(?:collections?|categor(?:y|ies)|catalog(?:ue)?|shop|products)(?:\/[^/?#]+)?\/?$/i;
const unrelatedCategory = /\b(?:privacy policy|terms of service|press release|contact us only|wholesale portal login)\b/i;

function observedRetailPrice(excerpt: string) {
  const found = new Map<string, {currency: string; amount: number}>();
  for (const m of excerpt.matchAll(/\b(?:((?:USD|EUR|GBP|CAD|AUD|NZD))\s+(\d{1,5}(?:\.\d{1,2})?)|(\d{1,5}(?:\.\d{1,2})?)\s+((?:USD|EUR|GBP|CAD|AUD|NZD)))\b/gi)) {
    const currency = (m[1] || m[4]).toUpperCase();
    const amount = Number(m[2] || m[3]);
    if (amount > 0) found.set(currency + ":" + amount, { currency, amount });
  }
  // Multiple prices, variants, "from" and sale ranges are not comparable observations.
  if (found.size !== 1 || /\b(?:from|starting at|regular price|was|compare at|save|pack of|bundle)\b/i.test(excerpt)) return null;
  return [...found.values()][0];
}

export function demofeedBuyerResearch(scope: string, website: string, evidence: ResearchEvidence[], now = new Date()): DemoFeedBuyerResearch {
  const buyer = urlOf(website);
  const empty: DemoFeedBuyerResearch = { stage:"no_official_site",categories:[],categoryUrls:[],listingCount:0,retailBand:null };
  if (!buyer || hostOf(buyer) === "demo-pet.example" || platformSite(hostOf(buyer))) return empty;
  const scoped = Object.entries(rules).filter(([, pattern]) => pattern.test(scope));
  const categories = new Set<string>();
  const categoryUrls = new Set<string>();
  const listings = new Map<string, ReturnType<typeof observedRetailPrice>>();
  for (const e of evidence) {
    // Read only previously cached, bounded first-party observations; no network or provider call here.
    const source = urlOf(e.sourceUrl);
    if (!source || hostOf(source) !== hostOf(buyer) || !trustedCrawler.has(e.channel) || !fresh(e.capturedAt, now)) continue;
    const url = source.origin + source.pathname;
    const excerpt = e.excerpt.trim();
    if (excerpt.length < 24 || unrelatedCategory.test(excerpt.slice(0, 120))) continue;
    const applicable = scoped.filter(([, pattern]) => pattern.test(excerpt));
    if (!applicable.length) continue;
    const availableListing = detailPath.test(source.pathname) && purchaseSignal.test(excerpt) && !notForSale.test(excerpt);
    if (!availableListing && !categoryPath.test(source.pathname)) continue;
    applicable.forEach(([category]) => categories.add(category));
    categoryUrls.add(url);
    if (availableListing) {
      const price = observedRetailPrice(excerpt);
      if (!listings.has(url)) listings.set(url, price);
      else {
        const previous = listings.get(url);
        if (!price || !previous || price.currency !== previous.currency || price.amount !== previous.amount) listings.set(url, null);
      }
    }
  }
  const usable = [...listings.values()].filter((p): p is NonNullable<typeof p> => p !== null);
  const currencies = new Set(usable.map(v => v.currency));
  const amounts = usable.map(v => v.amount).sort((a,b) => a-b);
  const mid = Math.floor(amounts.length / 2);
  return {
    stage: listings.size ? "listing_observed" : categories.size ? "category_observed" : "awaiting_official_evidence",
    categories: [...categories].slice(0, 8), categoryUrls: [...categoryUrls].slice(0,8), listingCount: listings.size,
    retailBand: amounts.length >= 2 && currencies.size === 1 ? {
      currency: usable[0].currency, min: amounts[0], max: amounts.at(-1)!,
      median: Math.round((amounts.length % 2 ? amounts[mid] : (amounts[mid-1]+amounts[mid])/2)*100)/100, count: amounts.length,
    } : null,
  };
}
export function demofeedResearchAllowsPaidContact(research: DemoFeedBuyerResearch) {
  return research.stage === "category_observed" || research.stage === "listing_observed";
}

const purchaseSignal = /\b(?:add to (?:cart|bag|basket)|in stock|buy now|sku\s*[:#])\b|(?:\$|£|€|USD\s*)\s*\d|加入购物车|现货/i;
const notForSale = /\b(?:sold out|out of stock|unavailable|discontinued|no longer available)\b|缺货|售罄|已下架/i;
const trustedCrawler = new Set(["content", "self-crawl", "website"]);
function urlOf(raw: string) {
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    return ["https:", "http:"].includes(u.protocol) && !u.username && !u.password ? u : null;
  } catch { return null; }
}
const hostOf = (u: URL) => u.hostname.toLowerCase().replace(/^www\./, "");
const platformSite = (host: string) => /(?:^|\.)(?:amazon\.[a-z.]+|ebay\.[a-z.]+|etsy\.com|alibaba\.com|aliexpress\.com|walmart\.com|target\.com|temu\.com|facebook\.com|instagram\.com|linkedin\.com|tiktok\.com)$/.test(host);
export function isDemoFeedBrand(company: { website?: string; name?: string }) {
  const url = urlOf(company.website?.trim() || "");
  return Boolean(url && hostOf(url) === "demo-pet.example" || company.name?.trim().toLowerCase() === "demofeed");
}
export function demofeedV7Candidates(scope: string) {
  return demofeedV7.records.filter(row => rules[row.series]?.test(scope));
}
function factOf(row: CatalogRow, scope: string): ProductFact {
  return {
    sku: row.sku, name: row.name, productLine: row.series, aliases: [scope],
    material: row.material.replace(/\b304\s*SS\b/gi, "304 stainless steel").replace(/\b316\s*SS\b/gi, "316 stainless steel"), wholesaleMoq: null, customMoq: null, leadTimeDays: null, price: null,
    certifications: [], sourceDocument: demofeedV7.document, sourcePage: row.page,
    sourceQuote: [row.name, row.material, row.size, row.capacity].filter(Boolean).join("; "),
    sourceHash: demofeedV7.sha256, productUrl: row.websiteUrl, linkStatus: "mapped_unverified",
    status: row.kind === "core" ? "verified" : "needs_review",
  };
}
function fresh(date: unknown, now: Date) {
  if (typeof date !== "string") return false;
  const ago = now.getTime() - Date.parse(date);
  return ago >= -5 * 60_000 && ago <= maxEvidenceAgeMs;
}
function liters(s: string) {
  return [...s.matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(ml|lit(?:er|re)s?|l)\b/gi)]
    .map(m => Number(m[1]) * (m[2].toLowerCase() === "ml" ? 1 : 1000));
}
function descriptors(s: string) {
  return new Set((s.toLowerCase().match(/[a-z]{4,}/g) || []).filter(w => ![
    "fountain", "fountains", "feeders", "feeder", "products", "product", "slow", "water", "feeding",
    "pet", "pets", "bowl", "bowls", "this", "that", "with", "your", "cart", "station", "accessories",
  ].includes(w)));
}
function scoreRow(row: CatalogRow, excerpt: string) {
  if (!rules[row.series]?.test(excerpt)) return 0;
  const a = liters(excerpt), b = liters(row.capacity || row.name);
  if (a.length && b.length && !a.some(l => b.includes(l))) return 0;
  const chosen = descriptors(row.name);
  const buyer = descriptors(excerpt);
  const hits = [...chosen].filter(w => buyer.has(w)).length;
  const sameCapacity = a.some(l => b.includes(l));
  const sameMaterial = /stainless steel/i.test(excerpt) && /(?:stainless|\b(?:304|316)\s*SS\b)/i.test(row.material)
    || /silicone/i.test(excerpt) && /silicone/i.test(row.material);
  if (hits < 2 && !(hits >= 1 && (sameCapacity || sameMaterial))) return 0;
  return hits * 3 + Number(sameCapacity) * 3 + Number(sameMaterial);
}

export type DemoFeedV7Card = {
  provider: typeof provider;
  buyerSite: string; buyerUrl: string; buyerExcerpt: string; capturedAt: string;
  sku: string; catalogPage: number; availability: "catalog-listed";
};
export type DemoFeedV7Corroboration = {
  web: { source: "demofeed-website"; sku: string; url: string; checkedAt: string };
  kb: { source: "demofeed-kb-b"; sku: string; officialUrl: string; knowledgeBaseId: string; documentId: string; checkedAt: string };
};
export type DemoFeedV7DraftBinding = { recipient: string; subject: string; body: string; companyId: string; campaignId: string; customerId: string; tenantId: string };
export function bindDemoFeedV7Draft(card: DemoFeedV7Card, proof: DemoFeedV7Corroboration, draft: DemoFeedV7DraftBinding) {
  return createHash("sha256").update(JSON.stringify([
    card.sku, card.buyerSite, card.buyerUrl, card.buyerExcerpt, card.capturedAt, card.catalogPage,
    proof.web.url, proof.web.checkedAt, proof.kb.knowledgeBaseId, proof.kb.documentId, proof.kb.checkedAt,
    draft.tenantId, draft.companyId, draft.campaignId, draft.customerId, draft.recipient.trim().toLowerCase(), draft.subject, draft.body,
  ])).digest("hex");
}
function checkedToday(date: unknown, now: Date) {
  if (!fresh(date, now)) return false;
  return now.getTime() - Date.parse(date as string) <= 24 * 3600000;
}

/** Buyer domain, actual item URL, crawler text, freshness and a concrete verified SKU must all agree. */
export function demofeedV7Evidence(scope: string, website: string, evidence: ResearchEvidence[], now = new Date()) {
  const buyerSite = urlOf(website);
  if (!buyerSite || (hostOf(buyerSite) === "demo-pet.example" || platformSite(hostOf(buyerSite)))) return null;
  const candidates = demofeedV7Candidates(scope).filter(r => r.kind === "core");
  const matches = evidence.flatMap(e => {
    const source = urlOf(e.sourceUrl);
    if (!source || hostOf(source) !== hostOf(buyerSite) || !detailPath.test(source.pathname) ||
      !trustedCrawler.has(e.channel) || !fresh(e.capturedAt, now) || !e.capturedAt || e.excerpt.length < 24 ||
      !purchaseSignal.test(e.excerpt) || notForSale.test(e.excerpt)) return [];
    const ranked = candidates.map(row => ({ row, rank: scoreRow(row, e.excerpt) }))
      .filter(r => r.rank > 0).sort((a, b) => b.rank - a.rank);
    const best = ranked[0];
    if (!best || best.rank === ranked[1]?.rank) return [];
    return [{ evidence: e, source, best }];
  }).sort((a, b) => b.best.rank - a.best.rank);
  const found = matches[0];
  if (!found) return null;
  const { row } = found.best;
  const excerpt = found.evidence.excerpt.replace(/\s+/g, " ").trim().slice(0, 400);
  const card: DemoFeedV7Card = {
    provider, buyerSite: buyerSite.origin, buyerUrl: found.source.origin + found.source.pathname,
    buyerExcerpt: excerpt, capturedAt: found.evidence.capturedAt!,
    sku: row.sku, catalogPage: row.page, availability: "catalog-listed",
  };
  return { card, product: factOf(row, scope), evidence: { excerpt, sourceUrl: card.buyerUrl } };
}

export function demofeedV7ResearchBlock(company: { website?: string; name?: string }, strategy: unknown, draft?: DemoFeedV7DraftBinding, now = new Date()) {
  if (!isDemoFeedBrand(company)) return null;
  if (!strategy || typeof strategy !== "object") return block;
  const s = strategy as { evidenceCard?: DemoFeedV7Card; corroboration?: DemoFeedV7Corroboration; draftBinding?: string; usedProductSkus?: unknown };
  const c = s.evidenceCard;
  if (!c || c.provider !== provider || c.availability !== "catalog-listed" || !c.buyerUrl || !c.buyerSite || !c.buyerExcerpt || !fresh(c.capturedAt, now)) return block;
  const source = urlOf(c.buyerUrl), buyer = urlOf(c.buyerSite);
  const row = demofeedV7.records.find(r => r.sku === c.sku && r.kind === "core" && r.page === c.catalogPage);
  if (!source || !buyer || hostOf(source) !== hostOf(buyer) || (hostOf(buyer) === "demo-pet.example" || platformSite(hostOf(buyer))) ||
    !detailPath.test(source.pathname) || !purchaseSignal.test(c.buyerExcerpt) || notForSale.test(c.buyerExcerpt) ||
    !row || !scoreRow(row, c.buyerExcerpt) || !Array.isArray(s.usedProductSkus) || !s.usedProductSkus.includes(c.sku)) return block;
  const proof = s.corroboration;
  if (!proof?.web || !proof.kb || proof.web.source !== "demofeed-website" || proof.kb.source !== "demofeed-kb-b" ||
    proof.web.sku !== c.sku || proof.kb.sku !== c.sku || proof.web.url !== row.websiteUrl || proof.kb.officialUrl !== row.websiteUrl ||
    !proof.kb.knowledgeBaseId || !proof.kb.documentId || !checkedToday(proof.kb.checkedAt, now) || !checkedToday(proof.web.checkedAt, now) ||
    !draft?.companyId || !draft.customerId || !draft.tenantId || !draft.recipient || !draft.subject || !draft.body ||
    s.draftBinding !== bindDemoFeedV7Draft(c, proof, draft)) return block;
  const body = emailParts(draft.body, company.name).comparable;
  const skuWords = [...new Set(body.toUpperCase().split(/[^A-Z0-9-]+/).filter(v => /^PAW-[A-Z0-9]+-[A-Z0-9-]+$/.test(v)))];
  if (skuWords.length !== 1 || skuWords[0] !== c.sku || (body.match(/[?？]/g) || []).length !== 1) return block;
  // Buyer product should appear in the actual opening, not the internal note or our later offer.
  const opening = body.split(/(?:\r?\n){2,}/).map(b => b.trim()).filter(Boolean)
    .find(b => !/^[^\r\n]{1,100},$/.test(b)) || "";
  const anchored = descriptors(opening);
  const observed = descriptors(c.buyerExcerpt);
  const shared = [...anchored].filter(w => observed.has(w));
  const capacityMatch = liters(opening).some(v => liters(c.buyerExcerpt).includes(v));
  if (!opening || !rules[row.series]?.test(opening) || !(shared.length >= 2 || shared.length >= 1 && capacityMatch)) return block;
  const p = factOf(row, row.series);
  if (productClaimIssues(`${draft.subject}\n${body}`, [{ ...p, material: "", sourceQuote: row.name }], row.series).length) return block;
  return null;
}
