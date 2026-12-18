import { test } from "node:test";
import assert from "node:assert/strict";
import { corroborateDemoFeedSkuFromWebsite } from "../lib/demofeed-official-site";
import { demofeedV7 } from "../lib/demofeed-v7";

const core = demofeedV7.records.find(x => x.sku === "PAW-ZN-YS004")!;
const input = { sku: core.sku, officialUrl: core.websiteUrl };
const handle = new URL(core.websiteUrl).pathname.split("/").at(-1);
const now = new Date("2026-12-17T00:00:00Z");
const reply = (variants: unknown[]) => new Response(JSON.stringify({ handle, variants }), { headers: { "content-type": "application/json" } });

test("official product endpoint requires the unique exact variant and returns no price data", async () => {
  const evidence = await corroborateDemoFeedSkuFromWebsite(input, {
    now,
    fetchImpl: async (url, opts) => {
      assert.equal(url, core.websiteUrl + ".js");
      assert.equal(opts?.credentials, "omit");
      assert.equal(opts?.redirect, "error");
      return reply([{ sku: core.sku, title: "11 L", price: 123, compare_at_price: 999 }]);
    },
  });
  assert.deepEqual(evidence, { source: "demofeed-website", sku: core.sku, url: core.websiteUrl, checkedAt: now.toISOString() });
});
test("variant suffix, duplicate exact variants, conflicting capacity or transport failures cannot confirm the SKU", async () => {
  for (const variants of [
    [{ sku: core.sku + "-US", title: "11 L" }],
    [{ sku: core.sku, title: "11 L" }, { sku: core.sku, title: "11 L" }],
    [{ sku: core.sku, title: "4 L" }],
  ]) assert.equal(await corroborateDemoFeedSkuFromWebsite(input, { fetchImpl: async () => reply(variants) }), null);
  assert.equal(await corroborateDemoFeedSkuFromWebsite(input, { fetchImpl: async () => { throw new Error("offline"); } }), null);
});
test("untrusted URLs and RFQ rows are rejected before the network call", async () => {
  const rfq = demofeedV7.records.find(x => x.kind === "rfq")!;
  let called = false;
  const opts = { fetchImpl: async () => { called = true; return reply([]); } };
  assert.equal(await corroborateDemoFeedSkuFromWebsite({ sku: input.sku, officialUrl: "https://demo-pet.example.not-company.invalid/products/x" }, opts), null);
  assert.equal(await corroborateDemoFeedSkuFromWebsite({ sku: rfq.sku, officialUrl: rfq.websiteUrl }, opts), null);
  assert.equal(called, false);
});
