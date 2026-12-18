/**
 * 0067 复现：50 积分的任务扣了 60（线上 0065 验收：6 封草稿、campaign.creditsSpent=50、流水 6 × −10）。
 * 原因：同一轮并行写多封；一封写完时任务已被判“预算用完”，任务记不上，账户却已经扣了。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, schema, userRow } from "./helpers";
import { tenant } from "../lib/tenancy";
import { runCampaigns } from "../lib/autopilot/tick";
import { parseModelEmail } from "../lib/write-email";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import type { ChatMessage } from "../lib/ai";

before(setupDb);
after(teardownDb);

async function complete(messages: ChatMessage[]) {
  const email = mockEmailFromMessages(messages);
  assert.ok(email);
  assert.equal(parseModelEmail(JSON.stringify(email), JSON.stringify(messages)).ok, true);
  return JSON.stringify(email);
}

async function seed(k: string, creditsSpent: number, leads: number) {
  const user = await createUser(1000);
  const t = tenant(user.id);
  await t.companies.insert({ id: `co-${k}`, name: "示例家纺有限公司", product: "hotel linen", advantage: "short hotel runs", description: "", website: "https://hemu.test", signature: "He Mu", createdAt: new Date() });
  for (let i = 0; i < leads; i++) {
    await t.customers.insert({
      id: `${k}-l${i}`, companyName: `Riyadh Palace Hotel ${i}`, email: `buyer${i}@${k}-palace.test`, country: "沙特",
      notes: "luxury hotel linen rooms in Riyadh for a documented palace purchasing program", website: "", phone: "", stage: "新线索", source: "manual", updatedAt: new Date(),
    });
  }
  await t.campaigns.insert({
    id: `camp-${k}`, status: "running", countries: JSON.stringify(["沙特"]), buyerTypes: JSON.stringify(["连锁酒店"]), keywords: "hotel linen", excluded: "",
    budgetMode: "fixed_credits", budgetValue: 50, capCredits: 50, creditsSpent, pace: "balanced", automation: "draft_only", smtpId: "", dailyCap: 20,
    createdAt: new Date(), autonomy: "draft", companyId: `co-${k}`,
  });
  return { user, t, campaignId: `camp-${k}` };
}

async function charged(userId: string) {
  return (await tenant(userId).transactions.list({ limit: 100 })).filter((x) => x.note === "托管写信").reduce((n, x) => n - x.delta, 0);
}

test("复现：预算只剩 1 封、有 4 家可写：只写 1 封、只扣 10，任务记账和账户扣费一致", async () => {
  const { user, t, campaignId } = await seed("one", 40, 4);
  for (let i = 0; i < 3; i++) await runCampaigns(new Date("2026-10-22T12:00:00Z"), complete);
  const camp = (await t.campaigns.get(campaignId))!;
  assert.ok(camp.creditsSpent <= 50, `任务记账 ${camp.creditsSpent}`);
  assert.equal(await charged(user.id), camp.creditsSpent - 40, "账户扣的 = 任务记的");
  const live = (await t.emails.list({ limit: 50 })).filter((m) => m.status === "draft");
  assert.equal(live.length, (camp.creditsSpent - 40) / 10, "留下的草稿数 = 扣费封数");
  assert.equal((await userRow(user.id))!.credits, 1000 - (camp.creditsSpent - 40));
});

test("复现：信写到一半任务被判“预算用完/已结束”：这封不扣钱、撤销草稿、不算进今日积分，追加预算后能重写", async () => {
  const { user, t, campaignId } = await seed("race", 0, 1);
  // 模型写信时，另一轮把任务标成“已完成”（线上 23:46:52 完成、23:46:58 还出了一封）
  const racing = async (messages: ChatMessage[]) => {
    await t.campaigns.update(campaignId, { status: "done", pauseReason: "done:budget" });
    return complete(messages);
  };
  await runCampaigns(new Date("2026-10-22T12:00:00Z"), racing as never);
  assert.equal(await charged(user.id), 0, "没付上钱就不扣");
  assert.equal((await t.campaigns.get(campaignId))!.creditsSpent, 0);
  const mails = await t.emails.list({ limit: 10 });
  assert.equal(mails.filter((m) => m.status === "draft").length, 0);
  assert.ok(mails.every((m) => m.status !== "cancelled" || m.idempotencyKey === ""), "撤销的草稿不挡重写");
  const drafted = await t.campaignEvents.list({ where: eq(schema.campaignEvents.type, "lead_drafted") });
  assert.equal(drafted.length, 0, "今日积分按“已生成草稿”算，撤销的不算");
  const job = (await t.campaignJobs.list({ limit: 5 }))[0]!;
  assert.equal(job.status, "writing");
  assert.equal(job.emailId, "");

  // 追加预算、继续：重写这一家并正常扣 10
  await t.campaigns.update(campaignId, { status: "running", pauseReason: "" });
  await runCampaigns(new Date("2026-10-22T12:05:00Z"), complete);
  assert.equal(await charged(user.id), 10);
  assert.equal((await t.emails.list({ limit: 10 })).filter((m) => m.status === "draft").length, 1);
});
