/**
 * 补域名的两个边界（2026-11-29 Codex 复核提出）：
 *
 *   ① 旧写法「取最旧的 40 家 → 内存里用 miss 集合过滤 → 取前 10」有饥饿：
 *      前 40 家如果都已被确认「查无此司」，`pending` 就是空数组，
 *      **第 41 家起永远轮不到**，而它们恰恰是更晚进来、更缺域名的线索。
 *   ② miss 只读了最近 500 条，超出窗口的老 miss 会被当成「没查过」重复花钱。
 *
 * 修法是「先排除、再 limit」：把 miss 判断做进 SQL（`not exists`）。业务口径不变 ——
 * 确认查无此司的**仍然永久跳过**，只是不再占住批次名额、也不再受 500 条窗口限制。
 *
 * 数据全部用业务创建函数 `importCandidates()`（finalizeRun 内部用的同一个函数），不直接 INSERT。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { fillCustomsWebsites } from "../lib/autopilot/customs-website";
import { importCandidates } from "../lib/actors/leads";
import { CHANNELS } from "../lib/actors/catalog";
import { markProviderChanged } from "../lib/api-center/runtime";

// 必须在任何「供应商是否可用」的读取之前设好：`providerReadySync()` 会缓存环境变量的判断结果
process.env.TAVILY_API_KEY = "test-tavily-key";

before(async () => { await setupDb(); await markProviderChanged(); });
after(teardownDb);

const customs = CHANNELS.find((c) => c.id === "customs")!;
const MISS_PREFIX = "tavily-miss:";

/**
 * 一条海关买家候选（海关只给公司名，没有官网）。
 * `sourceUrl` 必须逐家不同：`matchCustomer()` 会按出处把同源候选并成一家，
 * 同一个 URL 会让 45 个买家缩成 1 个客户，测出来的「边界」是假的。
 */
function buyer(name: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return {
    companyName: name, website: "", emails: [], phone: "", country: "United States",
    sourceUrl: `https://www.importyeti.com/supplier/${slug}`, evidence: {}, fields: [],
    confidence: "medium" as const, reasons: [], tags: ["海关线索"], nameInferred: false, text: "",
  };
}

async function seed(userId: string, names: string[]) {
  const t = tenant(userId);
  await importCandidates(t, { id: `run-${crypto.randomUUID()}`, actorId: "silentflow/importyeti-scraper", channel: customs }, names.map(buyer), []);
  return t;
}

/** 跑 n 轮「查无此司」，把当前待补的全部落成永久 miss（每轮最多 10 家） */
async function missAll(t: ReturnType<typeof tenant>, rounds: number) {
  for (let i = 0; i < rounds; i++) await fillCustomsWebsites(t, async () => null);
}

async function missCount(t: ReturnType<typeof tenant>) {
  const rows = await t.leadSources.list();
  return rows.filter((r) => String(r.sourceUrl).startsWith(MISS_PREFIX)).length;
}

test("前 40 家都确认查无此司，也不挡第 41 家（排除做进 SQL，不占批次名额）", async () => {
  {
    const user = await createUser();
    const t = await seed(user.id, Array.from({ length: 45 }, (_, i) => `Buyer${String(i + 1).padStart(3, "0")}`));
    await missAll(t, 5); // 45 家 = 5 批 × 10
    assert.equal(await missCount(t), 45, "45 家都要落成永久 miss，前提成立");

    // 第 46 家：更晚进来的一家（业务创建函数）
    await seed(user.id, ["Buyer046"]);
    const calls: string[] = [];
    await fillCustomsWebsites(t, async (name) => {
      calls.push(name);
      return { name, website: "https://later46.test", domain: "later46.test", location: "", linkedin: "", sourceUrl: "https://tavily.com/knowledge/company/later46" };
    });
    assert.deepEqual(calls, ["Buyer046"], "前 40 家全是 miss 时，第 46 家必须照样被处理（旧写法这里一家都不会查）");
    const later = (await t.customers.list()).find((c) => c.companyName === "Buyer046")!;
    assert.equal(later.website, "https://later46.test", "补到的域名要真的写回客户");
  }
});

test("miss 超过 500 条：已确认查无此司的仍永久跳过，新客户照样推进", async () => {
  {
    const user = await createUser();
    const t = await seed(user.id, Array.from({ length: 510 }, (_, i) => `Buyer${String(i + 1).padStart(3, "0")}`));
    await missAll(t, 51); // 510 家 = 51 批 × 10
    assert.equal(await missCount(t), 510, "miss 已经超过旧的 500 条读取窗口");

    await seed(user.id, ["Buyer511"]);
    const calls: string[] = [];
    await fillCustomsWebsites(t, async (name) => {
      calls.push(name);
      return { name, website: "https://bulk511.test", domain: "bulk511.test", location: "", linkedin: "", sourceUrl: "https://tavily.com/knowledge/company/bulk511" };
    });
    assert.deepEqual(calls, ["Buyer511"], "只查新的一家；510 条 miss 一条都不重查，也不挡住它");
    assert.equal(await missCount(t), 510, "没有新增 miss");

    // 再跑一轮：没有任何待补的，就一次都不该查（旧写法会因为 miss 窗口丢了记录而重复收费）
    calls.length = 0;
    await fillCustomsWebsites(t, async (name) => { calls.push(name); return null; });
    assert.deepEqual(calls, [], "已经全部确认过的批次不能再花一次钱");
  }
});

test("补到的域名只填空：已有官网的客户不会被覆盖，也不会再查", async () => {
  {
    const user = await createUser();
    const t = await seed(user.id, ["Buyer001", "Buyer002"]);
    const withSite = (await t.customers.list()).find((c) => c.companyName === "Buyer001")!;
    await t.customers.update(withSite.id, { website: "https://already.test" });
    const calls: string[] = [];
    await fillCustomsWebsites(t, async (name) => {
      calls.push(name);
      return { name, website: "https://should-not-apply.test", domain: "should-not-apply.test", location: "", linkedin: "", sourceUrl: "x" };
    });
    assert.deepEqual(calls, ["Buyer002"], "有官网的不进待补集合");
    assert.equal((await t.customers.get(withSite.id))!.website, "https://already.test");
  }
});
