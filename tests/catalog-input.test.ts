import assert from "node:assert/strict";
import { test } from "node:test";
import { channelById, estimateUsd } from "../lib/actors/catalog";
import { parseChannelMix } from "../lib/markets";

const params = { keywords: ["led lighting"], location: "Riyadh", country: "SA", limit: 5, handles: ["https://www.instagram.com/acme"] };

/**
 * 启动费只认 actor 自己的 `actor-start` 事件，不是平台的 `apify-actor-start`。
 * 两个名字差一个前缀，价格差 100 倍：crawler-google-places 的 actor-start 是 $0.007，
 * 平台事件只有 $0.00005。之前差点把 0.007「修正」成 0.0002，等于把闸门低估 35 倍。
 */
test("启动费按 actor 的 actor-start 事件算，不跟平台的 apify-actor-start 混淆", () => {
  const mapActors = channelById("maps")!.actors;
  assert.equal(mapActors[0]!.startupUsd, 0.007);
  assert.equal(mapActors[0]!.unitUsd, 0.004);
  // 5 个地点：0.007 + 5×0.004 = 0.027
  assert.equal(estimateUsd(mapActors[0]!, { keywords: ["led lighting"], location: "Riyadh", limit: 5 }), 0.027);
});

test("TikTok 渠道已整体下线，不留残留", () => {
  assert.equal(channelById("tiktok"), undefined);
  // 老活动里存的 "tiktok" 要被静默丢掉，不能变成一条无效采集
  assert.deepEqual(parseChannelMix(["maps", "tiktok"]), ["maps"]);
});

test("领英、谷歌地图、WhatsApp、Instagram、Facebook 的输入都带上 actor 认的字段", () => {
  const maps = channelById("maps")!.actors[0]!.build(params);
  assert.deepEqual(maps.searchStringsArray, ["led lighting"]);
  assert.equal(maps.locationQuery, "Riyadh");
  assert.equal(maps.maxCrawledPlacesPerSearch, 5);
  assert.equal(maps.countryCode, "sa");
  assert.equal(maps.language, "en");

  const mapsPlain = channelById("maps")!.actors[0]!.build({ keywords: ["lamp"], location: "Jeddah", limit: 3 });
  assert.equal("countryCode" in mapsPlain, false);

  const linkedin = channelById("linkedin")!.actors[0]!.build(params);
  assert.equal(linkedin.scraperMode, "full");
  assert.equal(linkedin.searchQuery, "led lighting");
  assert.equal(linkedin.maxItems, 5);
  assert.deepEqual(linkedin.locations, ["Riyadh"]);
  const linkedinFallback = channelById("linkedin")!.actors[1]!.build(params);
  assert.equal(linkedinFallback.queryType, "keyword");
  assert.deepEqual(linkedinFallback.keywords, ["led lighting"]);
  assert.equal(linkedinFallback.limit, 5);

  const wa = channelById("whatsapp")!.actors[0]!.build(params);
  assert.deepEqual(wa.queries, ["led lighting"]);
  assert.equal(wa.maxItems, 5);
  assert.equal(wa.includePhones, false);
  assert.equal(wa.defaultCountry, "SA");

  const social = channelById("social")!.actors[0]!.build(params);
  assert.deepEqual(social.usernames, ["acme"]);

  const fb = channelById("facebook")!.actors[0]!.build(params);
  assert.deepEqual(fb.categories, ["led lighting"]);
  assert.equal(fb.searchType, "pages");
  assert.equal(fb.resultsLimit, 5);
  assert.deepEqual(fb.locations, ["Riyadh"]);
  const fbNoLoc = channelById("facebook")!.actors[0]!.build({ keywords: ["cafe"], limit: 2 });
  assert.equal("locations" in fbNoLoc, false);
});
