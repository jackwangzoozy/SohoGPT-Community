import { z } from "zod";
import { aiCityPlan, citiesFor } from "@/lib/autopilot/city-plan";
import { aiSearchQueries } from "@/lib/actors/ai-discovery";
import { countryLocation } from "@/lib/markets";
import { searchWeb } from "@/lib/search";

const webUrl = z.url({ protocol: /^https?$/ });
export const marketPlanSchema = z.object({
  companyId: z.string().min(1).max(128),
  product: z.string().min(1).max(300),
  country: z.string().min(1).max(80),
  buyerType: z.string().min(1).max(80),
  cities: z.array(z.string().max(60)).max(120),
  keywords: z.array(z.string().max(140)).max(12),
  exclusions: z.array(z.string().max(100)).max(8),
  channels: z.array(z.enum(["search", "maps", "content", "contacts"])).min(1).max(4),
  evidence: z.array(z.object({
    topic: z.enum(["规模与进口", "买家与渠道", "准入"]),
    title: z.string().max(180),
    url: webUrl,
    excerpt: z.string().max(400),
  })).max(9),
  gaps: z.array(z.string().max(100)).max(3),
  createdAt: z.iso.datetime(),
});

export type MarketPlan = z.infer<typeof marketPlanSchema>;

const topics = [
  { label: "规模与进口", terms: "official import trade statistics customs market size HS UN Comtrade" },
  { label: "买家与渠道", terms: "industry association trade fair directory importers distributor retail channels" },
  { label: "准入", terms: "official customs tariff product requirements certification labelling government" },
] as const;

export async function buildMarketPlan(
  input: Pick<MarketPlan, "companyId" | "product" | "country" | "buyerType">,
  deps: { search?: typeof searchWeb; cities?: typeof aiCityPlan; queries?: typeof aiSearchQueries } = {},
): Promise<MarketPlan> {
  const countryEn = countryLocation(input.country) || input.country;
  const reference = citiesFor(input.country);
  const [cities, results] = await Promise.all([
    (deps.cities ?? aiCityPlan)({ ...input, countryEn, reference }),
    Promise.all(topics.map(async ({ label, terms }) => ({
      label,
      results: (await (deps.search ?? searchWeb)({
        query: `${countryEn} ${input.product} ${terms}`, count: 3,
      }).catch(() => null))?.items ?? [],
    }))),
  ]);
  const targetCities = cities?.length ? cities : reference;
  const queries = await (deps.queries ?? aiSearchQueries)({ ...input, countryEn, cities: targetCities.slice(0, 6), keywords: [input.product], round: 0 });
  const evidence = results.flatMap(({ label, results: items }) =>
    items.filter((item) => webUrl.safeParse(item.url).success && item.content.trim()).slice(0, 3)
      .map((item) => ({ topic: label, url: item.url, title: item.title.slice(0, 180), excerpt: item.content.slice(0, 400) }))
  );
  return marketPlanSchema.parse({
    ...input,
    cities: targetCities,
    keywords: [...new Set(queries?.length ? queries : [input.product, input.buyerType])].map((query) => query.slice(0, 140)).slice(0, 12),
    exclusions: ["directories", "marketplaces", "competitors"],
    channels: ["search", "maps", "content", "contacts"],
    evidence,
    gaps: topics.filter(({ label }) => !evidence.some((item) => item.topic === label)).map(({ label }) => `${label}暂无可引用材料`),
    createdAt: new Date().toISOString(),
  });
}
