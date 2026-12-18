import { test } from "node:test";
import assert from "node:assert/strict";
import { demofeedBuyerResearch, demofeedResearchAllowsPaidContact, demofeedV7Evidence } from "../lib/demofeed-v7";
import { prioritizeBuyerCrawlerLinks } from "../lib/buyer-site-path";
import { chooseOutreachStrategy } from "../lib/outreach-strategy";
const now = new Date("2026-12-18T00:00:00Z");
const brand = {name:"DEMOFEED",website:"https://demo-pet.example"};
const buyer = "https://buyer.example";
const scope = "pet water fountains";
const fact = (path: string, excerpt: string, overrides: Record<string,string> = {}) => ({
  sourceUrl:buyer+path, excerpt, channel:"content", capturedAt:"2026-12-17T00:00:00Z", ...overrides,
});

test("missing and uncertain site evidence hold expensive contact work, not a negative ICP assertion", () => {
  for (const [site, evidence, stage] of [
    ["", [], "no_official_site"],
    ["https://amazon.com", [], "no_official_site"],
    [buyer, [fact("/", "We occasionally mention pet water fountains in blog articles.")], "awaiting_official_evidence"],
    [buyer, [fact("/collections/pet-products", "Available pet food pouches, cat litter and pet coats.")], "awaiting_official_evidence"],
    [buyer, [fact("/collections/pet-products", "Our collection includes pet water fountains.", {channel:"search"})], "awaiting_official_evidence"],
    [buyer, [fact("/collections/pet-products", "Our collection includes pet water fountains.", {sourceUrl:"https://buyer.example.evil.invalid/collections/pet-products"})], "awaiting_official_evidence"],
  ] as const) {
    const result = demofeedBuyerResearch(scope, site, [...evidence], now);
    assert.equal(result.stage, stage);
    assert.equal(demofeedResearchAllowsPaidContact(result), false);
  }
});

test("recent buyer-owned category unlocks contact stage, not SKU matching or sending", () => {
  const observations = [fact("/collections/pet-fountains", "Browse the pet water fountains in our pet hydration collection.")];
  const result = demofeedBuyerResearch(scope, buyer, observations, now);
  assert.equal(result.stage, "category_observed");
  assert.equal(demofeedResearchAllowsPaidContact(result), true);
  assert.equal(demofeedV7Evidence(scope, buyer, observations, now), null);
  assert.deepEqual(result.categories, ["Water Fountains"]);
});

test("observed band needs two unique own-site prices in the same explicitly observed currency", () => {
  const a = fact("/products/fountain-a", "4 L wireless stainless steel water fountain. USD 29.99. In stock.");
  const b = fact("/products/fountain-b", "5.5 L wireless stainless steel water fountain. USD 39.99. In stock.");
  const c = fact("/products/fountain-c", "8 L wireless stainless steel water fountain. $95. In stock.");
  const duplicate = { ...a, sourceUrl: a.sourceUrl+"?utm_campaign=x" };
  const result = demofeedBuyerResearch(scope, buyer, [a, b, c, duplicate], now);
  assert.equal(result.stage, "listing_observed");
  assert.equal(result.listingCount, 3);
  assert.deepEqual(result.retailBand, {currency:"USD",min:29.99,max:39.99,median:34.99,count:2});
  assert.equal(demofeedBuyerResearch(scope,buyer,[a,{...b,excerpt:b.excerpt.replace("USD","CAD")}],now).retailBand, null);
  assert.equal(demofeedBuyerResearch(scope,buyer,[a,{...b,excerpt:b.excerpt.replace("USD","starting at USD")}],now).retailBand, null);
  assert.equal(demofeedBuyerResearch(scope,buyer,[a,duplicate],now).retailBand, null);
});

test("reallocates within crawler budget: contact and one product before ordinary pages, no private/cart paths", () => {
  const paths = ["/about", "/collections/pets", "/blog", "/service", "/contact", "/products/4l-fountain", "/cart", "/account/login"];
  const out = prioritizeBuyerCrawlerLinks(paths.map(x => buyer+x));
  assert.deepEqual(out.slice(0,4), [buyer+"/contact",buyer+"/products/4l-fountain",buyer+"/about",buyer+"/collections/pets"]);
  assert.ok(out.every(x => !/login|cart/.test(x)));
});

test("DEMOFEED draft planning keeps one CTA and review evidence, other brands unaffected", () => {
  const research = { business:"Pet retailer", fitScore:90, fitReasons:[], contacts:[], evidence:[], social:[], gaps:[], status:"ready" as const };
  const held = chooseOutreachStrategy({ product:scope, advantage:"", research, companyIdentity:brand, buyerWebsite:buyer });
  assert.equal(held.strategy.ctaId, "specs");
  assert.equal(held.strategy.buyerResearch?.stage, "awaiting_official_evidence");
  assert.deepEqual(held.products, []);
  const defaultBrand = chooseOutreachStrategy({product:scope,advantage:"",research});
  assert.equal(defaultBrand.strategy.buyerResearch, undefined);
  assert.equal(defaultBrand.strategy.ctaId,"shortlist");
});
