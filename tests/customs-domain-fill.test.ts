/**
 * 12 步链路第 4 步：海关（ImportYeti）的提单里**只有买家公司名、没有官网域名**
 * （0114 起全部没有：买家是从供应商提单的收货人拆出来的，只有名字、到港日期和品名）。
 *
 * 没有域名，后面每一步都走不动：抓不了联系页、按域名找不了人、写不了个性化正文。
 * 所以「补域名」必须紧跟在**入库**后面，而不是挂在补邮箱车道里 —— 那条道有
 * `upgradeOnly`（预算只够写信时整段不跑）和 need_contact 取件门槛，新线索一旦错过
 * 就永远停在「没官网」上，谁也捡不回来。
 *
 * 这份测试钉死三件事：
 *   ① 海关结果一入库（finalizeRun）就补域名，跟补邮箱车道开不开无关；
 *   ② Tavily 报错 ≠ 查无此司：平台抖动**不能**写永久 miss 标记，否则这家永远补不上；
 *   ③ 别的渠道入库、或这批没有新公司时，不花这笔钱。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { finalizeRun } from "../lib/actors/runs";
import { fillCustomsWebsites } from "../lib/autopilot/customs-website";
import { CompanyWebsiteError } from "../lib/search";
import { tenant } from "../lib/tenancy";
import { markProviderChanged } from "../lib/api-center/runtime";
import { DOMAIN_FILL_COOLDOWN_MS } from "../lib/autopilot/customs-website";
import { createUser, setupDb, teardownDb } from "./helpers";

// 供应商可用性有缓存：模块顶部就把 Key 设好，并在建库后刷一次，否则「有账户/有 Key」会被判成没配置
process.env.TAVILY_API_KEY = process.env.TAVILY_API_KEY || "test-tavily-key";

before(async () => { await setupDb(); await markProviderChanged(); });
after(teardownDb);

const KNOWLEDGE_PREFIX = "https://tavily.com/knowledge/company/";
const MISS_PREFIX = "tavily-miss:";

/**
 * 一条**普通网页搜索结果**（0121 把 `searchCompanyWebsite` 换成真实网页证据之后的口径：
 * 只认首页形态 + 公司名能对上 + 地区不冲突；旧 `tavily.com/knowledge/...` 档案只是兼容通道）。
 */
function knowledge(name: string, website: string) {
  const domain = website.replace(/^https?:\/\//, "").replace(/\/$/, "");
  return {
    results: [
      {
        title: `${name} - official site`,
        url: `https://${domain}/`,
        score: 0.98,
        content: `${name} is an importer and distributor. Headquarters: United States (US). Country: US.`,
      },
    ],
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** 一行真实的供应商数据：它的提单收货人就是海关买家 */
const supplierRow = {
  name: "Hangzhou Tianyuan Pet Products",
  type: "supplier",
  country: "China",
  detailUrl: "supplier/hangzhou-tianyuan-pet-products",
  recentBols: [
    {
      Consignee_Name: "Chewy",
      company_address_country: "United States of America",
      date_formatted: "11/04/2026",
      Product_Description: "Pet Accessories Cat Toy Cotton Toy Pet Bed",
    },
  ],
};

async function insertRun(userId: string, channel: string, rows: unknown[]) {
  const id = crypto.randomUUID();
  await tenant(userId).actorRuns.insert({
    id,
    actorId: channel === "customs" ? "silentflow/importyeti-scraper" : "compass/crawler-google-places",
    channel,
    status: "SUCCEEDED",
    imported: false,
    rawSample: JSON.stringify(rows),
    budgetUsd: 0.42,
    actualUsd: 0.14,
    createdAt: new Date(),
    finishedAt: new Date(),
  });
  return id;
}

function withTavilyKey() {
  const before = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "test-tavily-key";
  return () => {
    if (before === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = before;
  };
}

test("海关结果一入库就补域名，不等补邮箱车道", async (ctx) => {
  const restore = withTavilyKey();
  try {
    const user = await createUser();
    const hits: string[] = [];
    ctx.mock.method(globalThis, "fetch", async (input: unknown) => {
      const url = String(input);
      hits.push(url);
      return json(knowledge("Chewy Inc", "https://www.chewy.com/"));
    });

    const runId = await insertRun(user.id, "customs", [supplierRow]);
    await finalizeRun(user.id, runId);

    const t = tenant(user.id);
    const leads = await t.customers.list();
    assert.equal(leads.length, 1, "提单收货人应当入库成一条线索");
    assert.equal(leads[0]!.channel, "customs");
    assert.equal(leads[0]!.website, "https://chewy.com", "入库后必须立刻把官网域名补齐");
    assert.ok(hits.some((url) => url.includes("/search")), "补域名要真的调 Tavily 公司知识库");

    const sources = await t.leadSources.list();
    assert.ok(
      // 新的证据标签是 web-evidence（真实网页搜索）；历史行的 knowledge-company 仍然兼容
      sources.some((s) => s.actorId === "tavily/web-evidence" || s.actorId === "tavily/knowledge-company"),
      "补到域名要留一条可追溯的证据",
    );
  } finally {
    restore();
  }
});

test("Tavily 报错不等于查无此司：不写永久 miss 标记，下一轮还能补", async (ctx) => {
  const restore = withTavilyKey();
  try {
    const user = await createUser();
    // 平台故障（5xx）：这不是「知识库里没有这家公司」，不能按查无结果落永久标记
    ctx.mock.method(globalThis, "fetch", async () => new Response("upstream down", { status: 500 }));

    const runId = await insertRun(user.id, "customs", [supplierRow]);
    await finalizeRun(user.id, runId);

    const t = tenant(user.id);
    const leads = await t.customers.list();
    assert.equal(leads.length, 1);
    assert.equal(leads[0]!.website, "", "平台故障时域名当然补不上，留空即可");
    const misses = (await t.leadSources.list()).filter((s) => String(s.sourceUrl).startsWith(MISS_PREFIX));
    assert.equal(misses.length, 0, "Tavily 抖动一次就写永久 miss，这家线索以后永远不会再被补域名");
  } finally {
    restore();
  }
});

test("查无此司 vs 平台故障：只有 null 才落永久 miss，抛异常必须留空可重试（注入式，不打网络）", async () => {
  const restore = withTavilyKey();
  try {
    const user = await createUser();
    const t = tenant(user.id);
    const addLead = (id: string, companyName: string) =>
      t.customers.insert({ id, companyName, channel: "customs", email: "", stage: "新线索", updatedAt: new Date() });
    await addLead("miss-co", "No Such Co");
    await addLead("flaky-co", "Flaky Supply");

    const seen: string[] = [];
    const lookup = async (name: string) => {
      seen.push(name);
      // 平台故障：抛异常，不是「查无此司」
      if (name === "Flaky Supply") throw new Error("tavily 502");
      return null;
    };

    assert.equal(await fillCustomsWebsites(t, lookup), 0, "两家都没补到域名");
    const misses = (await t.leadSources.list()).filter((s) => String(s.sourceUrl).startsWith(MISS_PREFIX));
    assert.deepEqual(misses.map((m) => m.customerId), ["miss-co"], "只有「确实没有」才落标记；平台故障要留空等下一轮");

    // 下一批（冷却期内）：两家都不查 —— 查无此司的永久跳过，故障那家要先等冷却
    seen.length = 0;
    await fillCustomsWebsites(t, lookup);
    assert.equal(seen.length, 0, "冷却期内不再撞同一家");
    // 过了冷却：故障那家才重试；查无此司的仍然不查
    await fillCustomsWebsites(t, (name) => { seen.push(name); return Promise.resolve(null); }, );
    assert.equal(seen.length, 0, "同一轮内仍受冷却约束");
    const later = Date.now() + DOMAIN_FILL_COOLDOWN_MS + 1;
    const { fillCustomsWebsiteBatch } = await import("../lib/autopilot/customs-website");
    await fillCustomsWebsiteBatch(t, async (name) => { seen.push(name); throw new Error("tavily 502"); }, later);
    assert.deepEqual(seen, ["Flaky Supply"], "冷却过后只重试故障那家；已确认查无此司的不重复付费");
  } finally {
    restore();
  }
});

test("额度/鉴权这类硬失败直接收工：这一批不再挨家撞，也不落 miss", async () => {
  const restore = withTavilyKey();
  try {
    const user = await createUser();
    const t = tenant(user.id);
    const addLead = (id: string, companyName: string) =>
      t.customers.insert({ id, companyName, channel: "customs", email: "", stage: "新线索", updatedAt: new Date() });
    await addLead("q-1", "Alpha Trading");
    await addLead("q-2", "Beta Trading");
    await addLead("q-3", "Gamma Trading");

    const seen: string[] = [];
    const lookup = async (name: string) => {
      seen.push(name);
      // 账号池的「额度用尽」：换账户也一样，三家全打一遍只是白等
      throw new CompanyWebsiteError("quota", "Tavily 额度不足");
    };
    assert.equal(await fillCustomsWebsites(t, lookup), 0);
    assert.deepEqual(seen, ["Alpha Trading"], "硬失败第一下就收工，不挨家重试");
    const misses = (await t.leadSources.list()).filter((s) => String(s.sourceUrl).startsWith(MISS_PREFIX));
    assert.equal(misses.length, 0, "额度不足不是「查无此司」，一家都不能落永久 miss");
  } finally {
    restore();
  }
});

test("没配账户也没配 Key：整条车道静默跳过，一家都不查", async () => {
  const saved = process.env.TAVILY_API_KEY;
  delete process.env.TAVILY_API_KEY;
  try {
    await markProviderChanged(); // 可用性有缓存：删了 Key 要刷一次
    const user = await createUser();
    const t = tenant(user.id);
    await t.customers.insert({ id: "nc-1", companyName: "No Key Co", channel: "customs", email: "", stage: "新线索", updatedAt: new Date() });
    const seen: string[] = [];
    assert.equal(await fillCustomsWebsites(t, async (name) => { seen.push(name); return null; }), 0);
    assert.deepEqual(seen, [], "没配置就不该发起任何查询");
  } finally {
    if (saved === undefined) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved;
  }
});

test("别的渠道入库不触发补域名；海关这批没有新公司也不调 Tavily", async (ctx) => {
  const restore = withTavilyKey();
  try {
    const user = await createUser();
    const hits: string[] = [];
    ctx.mock.method(globalThis, "fetch", async (input: unknown) => {
      hits.push(String(input));
      return json(knowledge("Example Pet Supply", "https://example-pet.test/"));
    });

    // ① 地图渠道进来的一家公司，同样没有官网 —— 补域名是海关专属的动作，不能顺手花在别的渠道上
    const mapsRun = await insertRun(user.id, "maps", [
      { title: "Example Pet Supply", url: "https://maps.google.com/place/example-pet", country: "US" },
    ]);
    await finalizeRun(user.id, mapsRun);
    const t = tenant(user.id);
    assert.equal((await t.customers.list()).length, 1, "地图线索要真的入库，否则这条用例等于没测");
    assert.equal(hits.filter((url) => url.includes("/search")).length, 0, "非海关渠道不该调 Tavily 补域名");

    // ② 海关 run 里一条买家都没拆出来（供应商行没有提单）→ 没有待补的线索，也不该花这笔钱
    const emptyRun = await insertRun(user.id, "customs", [{ name: "Some Supplier", type: "supplier", country: "China" }]);
    await finalizeRun(user.id, emptyRun);
    assert.equal(hits.filter((url) => url.includes("/search")).length, 0, "没有新公司时不该发起 Tavily 查询");
  } finally {
    restore();
  }
});
