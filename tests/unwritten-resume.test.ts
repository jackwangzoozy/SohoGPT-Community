/**
 * 0049 复现：背调判定合格后，任务行先被标成 "drafted"，然后才去写信。中间被打断（部署重启、进程退出、
 * 写入冲突）时任务行停在 "drafted" 却没有信，之后的每一轮都把它当“处理过”跳过，永远不会再写——
 * 页面上就是“合格 28、只写了 20”。这里直接造出“被打断后”的任务行（真实流程里没法稳定复现重启）。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { drainAutopilot, runCampaigns } from "../lib/autopilot/tick";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import type { ChatMessage } from "../lib/ai";

before(setupDb);
after(teardownDb);

test("合格却没写成信的客户（任务行停在 drafted），下一轮会重新写", { timeout: 60_000 }, async () => {
  const prev = process.env.AUTOPILOT_WAIT_MS;
  process.env.AUTOPILOT_WAIT_MS = "300";
  try {
    const user = await createUser(1000);
    const t = tenant(user.id);
    await t.companies.insert({ id: "co1", name: "示例家纺有限公司", product: "hotel linen", advantage: "short hotel runs", description: "", website: "https://hemu.test", signature: "He Mu", createdAt: new Date() });
    await t.customers.insert({
      id: "lead1", companyName: "Palace Hotel Supply", email: "buyer@palace.test", country: "沙特",
      notes: "luxury hotel linen rooms in Riyadh for a documented palace purchasing program", website: "", phone: "", stage: "新线索", source: "manual", updatedAt: new Date(),
    });
    await t.campaigns.insert({
      id: "camp", status: "running", countries: JSON.stringify(["沙特"]), buyerTypes: JSON.stringify(["连锁酒店"]), keywords: "hotel linen", excluded: "",
      budgetMode: "fixed_credits", budgetValue: 100, pace: "balanced", automation: "full", smtpId: "", dailyCap: 20, createdAt: new Date(),
      autonomy: "draft", capCredits: 100, companyId: "co1",
    });

    // 被打断后的样子：合格、打了分、状态 drafted，但没有信
    await t.campaignJobs.insert({ id: "job1", campaignId: "camp", customerId: "lead1", unitId: "", status: "drafted", emailId: "", qualified: true, score: 88, reason: "", error: "", createdAt: new Date() });
    await t.customers.update("lead1", { qualified: true, fitScore: 88 });
    const complete = async (messages: ChatMessage[]) => JSON.stringify(mockEmailFromMessages(messages));
    await runCampaigns(new Date("2026-10-19T12:01:00Z"), complete);
    await drainAutopilot();
    const mails = await t.emails.list({});
    assert.deepEqual(mails.map((m) => m.to), ["buyer@palace.test"], "第二轮要把这家拿回来写信");
    const job2 = await t.campaignJobs.find(eq(schema.campaignJobs.customerId, "lead1"));
    assert.equal(job2!.emailId, mails[0]!.id);
    assert.equal((await t.campaignJobs.list({ where: eq(schema.campaignJobs.campaignId, "camp") })).length, 1, "不会给同一家再开一条任务行");
    const camp = await t.campaigns.get("camp");
    assert.equal(camp!.creditsSpent, 10, "只有写成的那封扣 10 积分");
  } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_WAIT_MS;
    else process.env.AUTOPILOT_WAIT_MS = prev;
  }
});
