import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { POST } from "../app/api/autopilot/campaigns/route";
import { applyCampaignAction } from "../lib/autopilot/actions";
import { drainAutopilot, runCampaigns } from "../lib/autopilot/tick";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import { tenant } from "../lib/tenancy";
import { call, createTestBrand, createUser, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

test("恢复旧任务后从官网补查一次，已评客户下次扫描写一封草稿并只扣一次", async (ctx) => {
  const user = await createUser(100);
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  await t.companies.update(companyId, { product: "hotel linen", advantage: "short hotel runs" });
  const created = await call(POST, "POST", "/api/autopilot/campaigns", {
    cookie: user.cookie, body: { countries: ["沙特"], buyerTypes: ["连锁酒店"], companyId, channels: ["contacts"], autonomy: "draft", budgetValue: 20, scoreThreshold: 50 },
  });
  assert.equal(created.status, 200);
  const id = String(created.json.id);
  await applyCampaignAction(t, user.id, id, "start");
  await applyCampaignAction(t, user.id, id, "pause");
  for (const site of ["palace-linen", "no-contact"]) {
    // 重建旧版已经关闭的任务行。
    await t.customers.insert({ id: site, companyName: "Palace Hotel Supply", country: "SA", website: "https://" + site + ".example.com",
      email: "", phone: "", notes: "luxury hotel linen rooms in Riyadh for a documented palace purchasing program",
      stage: "新线索", source: "manual", qualified: true, updatedAt: new Date() });
    await t.campaignJobs.insert({ id: site, campaignId: id, customerId: site, status: "no_email", qualified: true, score: 88, createdAt: new Date() });
  }
  const urls: string[] = [];
  ctx.mock.method(globalThis, "fetch", async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    return new Response(url.includes("palace-linen.example.com") ? "<footer>info@palace-linen.example.com</footer>" : "<footer>Phone only</footer>",
      { headers: { "content-type": "text/html" } });
  });
  const tick = async () => {
    await runCampaigns(new Date(), async (messages) => JSON.stringify(mockEmailFromMessages(messages)));
    await drainAutopilot();
  };
  await tick();
  assert.deepEqual([...urls], []);
  await applyCampaignAction(t, user.id, id, "resume");
  await tick();
  assert.equal((await t.customers.get("palace-linen"))!.email, "info@palace-linen.example.com");
  // 其它市场的较新线索不能挤掉本任务已合格、已补到邮箱的客户。
  await t.customers.insert(Array.from({ length: 81 }, (_, i) => ({
    id: "other-" + i, companyName: "Other market " + i, country: "US", stage: "新线索",
    source: "manual", updatedAt: new Date(Date.now() + 1000),
  })));
  await tick();
  assert.equal((await t.emails.list()).length, 1, "已补到邮箱的客户在下一次扫描写出草稿");
  for (let i = 0; i < 2; i++) await tick();
  // 只看正文页请求：抓取器会先问 robots.txt（URL 里同样带域名），那不是「重抓正文」
  const pageHits = urls.filter((url) => url.includes("no-contact.example.com") && !url.includes("/robots.txt"));
  assert.equal(pageHits.length, 1);
  const mails = await t.emails.list();
  assert.deepEqual(mails.map((m) => [m.to, m.status, m.companyId, m.campaignId]), [["info@palace-linen.example.com", "draft", companyId, id]]);
  assert.equal((await t.campaigns.get(id))!.creditsSpent, 10);
  assert.equal((await t.campaignJobs.get("palace-linen"))!.emailId, mails[0]!.id);
  assert.equal((await t.campaignJobs.get("no-contact"))!.status, "no_email");
});
