/** Reallocate within the existing crawl budget, not a second crawl. */
export function prioritizeBuyerCrawlerLinks(links: Iterable<string>) {
  const urls = [...links].filter(raw => {
    try { return !/(?:^|\/)(?:cart|checkout|login|account|sign-in|search)(?:\/|$)/i.test(new URL(raw).pathname); }
    catch { return false; }
  });
  function path(raw: string) { return new URL(raw).pathname; }
  const contact = urls.find(raw => /contact|اتصل/i.test(path(raw)));
  const product = urls.find(raw => /\/(?:products?|p|item)\/[^/]+\/?$/i.test(path(raw)));
  const preferred = [contact, product].filter((u): u is string => Boolean(u));
  return [...new Set([...preferred, ...urls])];
}