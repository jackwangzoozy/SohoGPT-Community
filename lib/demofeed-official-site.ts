import { demofeedV7 } from "./demofeed-v7";
export type DemoFeedWebsiteEvidence = { source: "demofeed-website"; sku: string; url: string; checkedAt: string };

/** Shopify's read-only product JSON can corroborate the exact SKU. No buyer context, cookies, or prices are sent downstream. */
export async function corroborateDemoFeedSkuFromWebsite(
  input: { sku: string; officialUrl: string },
  opts: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<DemoFeedWebsiteEvidence | null> {
  const row = demofeedV7.records.find(p => p.sku === input.sku && p.websiteUrl === input.officialUrl && p.kind === "core");
  if (!row) return null;
  let url: URL;
  try { url = new URL(row.websiteUrl); } catch { return null; }
  if (url.origin !== "https://demo-pet.example" || !/^\/products\/[a-z0-9-]+$/.test(url.pathname) || url.search || url.hash) return null;
  try {
    const response = await (opts.fetchImpl ?? fetch)(url.origin + url.pathname + ".js", {
      method: "GET", headers: { accept: "application/json" }, credentials: "omit", redirect: "error",
      signal: AbortSignal.timeout(4500), cache: "no-store",
    });
    if (!response.ok || !response.headers.get("content-type")?.match(/application\/(?:json|javascript)/i) || !response.body) return null;
    const limit = 512 * 1024;
    if (Number(response.headers.get("content-length") || 0) > limit) return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let length = 0, payload = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { await reader.cancel(); return null; }
      payload += decoder.decode(value, { stream: true });
    }
    const parsed = JSON.parse(payload + decoder.decode()) as { handle?: unknown; variants?: { sku?: unknown; skuSupplier?: unknown; title?: unknown; options?: unknown }[] };
    if (parsed.handle !== url.pathname.split("/").at(-1) || !Array.isArray(parsed.variants)) return null;
    const exact = parsed.variants.filter(v => typeof v?.sku === "string" && v.sku.trim().toUpperCase() === row.sku);
    if (exact.length !== 1) return null;
    const capacityMl = (s: string) => [...s.matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(ml|l)\b/ig)].map(n => Number(n[1]) * (n[2].toLowerCase() === "l" ? 1000 : 1));
    const catalog = capacityMl(row.capacity || row.name);
    const site = capacityMl([exact[0].title, ...(Array.isArray(exact[0].options) ? exact[0].options : [])].filter(v => typeof v === "string").join(" "));
    if (catalog.length && site.length && !catalog.some(n => site.includes(n))) return null;
    return { source: "demofeed-website", sku: row.sku, url: row.websiteUrl, checkedAt: (opts.now ?? new Date()).toISOString() };
  } catch { return null; }
}
