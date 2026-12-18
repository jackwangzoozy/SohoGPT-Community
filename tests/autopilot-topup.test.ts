import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb, createUser, createTestBrand } from "./helpers";
import { tenant } from "../lib/tenancy";
import { applyCampaignAction } from "../lib/autopilot/actions";
import { endText, resolveEndCode } from "../lib/autopilot/budget";
import { progressLabel } from "../lib/autopilot/dashboard";

before(setupDb);
after(teardownDb);

async function campaign(t: ReturnType<typeof tenant>, id: string, companyId: string, extra: Record<string, unknown>) {
  await t.campaigns.insert({
    id,
    status: "done",
    countries: JSON.stringify(["沙特"]),
    buyerTypes: JSON.stringify(["酒店用品批发商"]),
    keywords: "",
    excluded: "",
    budgetMode: "fixed_credits",
    budgetValue: 200,
    capCredits: 200,
    pace: "balanced",
    automation: "draft_only",
    smtpId: "",
    smtpIds: "[]",
    dailyCap: 20,
    createdAt: new Date(),
    companyId,
    excludeDomains: "[]",
    autonomy: "draft",
    channels: "[]",
    ...extra,
  });
}

test("追加预算：预算用完、手动停止的任务加积分后都接着跑（0051 起）；非固定预算的不行", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  await campaign(t, "spent", companyId, { pauseReason: "done:budget", creditsSpent: 205 });
  const r = await applyCampaignAction(t, user.id, "spent", "top_up", undefined, { budgetValue: 300 });
  assert.equal(r.status, 200);
  const c = await t.campaigns.get("spent");
  assert.equal(c?.status, "running");
  assert.equal(c?.capCredits, 505, "从已花的 205 往上加，而不是从旧预算 200");
  assert.equal(c?.pauseReason, "");

  await campaign(t, "stopped", companyId, { pauseReason: "stopped" });
  assert.equal((await applyCampaignAction(t, user.id, "stopped", "top_up", undefined, { budgetValue: 100 })).status, 200);
  assert.equal((await t.campaigns.get("stopped"))!.status, "running");

  await campaign(t, "goal", companyId, { budgetMode: "qualified_leads", goalQualifiedLeads: 10, capCredits: null, pauseReason: "done:goal" });
  assert.equal((await applyCampaignAction(t, user.id, "goal", "top_up", undefined, { budgetValue: 100 })).status, 409);
  assert.equal((await applyCampaignAction(t, user.id, "spent", "top_up", undefined, { budgetValue: 0 })).status, 400);
});

test("结束原因和线索进度用人话说清楚", () => {
  const code = (pauseReason: string, extra: Partial<Parameters<typeof resolveEndCode>[0]> = {}) => resolveEndCode({ status: "done", pauseReason, ...extra });
  assert.equal(resolveEndCode({ status: "running", pauseReason: "" }), null);
  assert.equal(endText(null), "");
  assert.match(endText(code("done:budget"), 200), /预算已用完（200 积分）/);
  assert.match(endText(code("stopped")), /手动停止/);
  assert.match(endText(code("done:goal")), /目标/);

  // 0034 之前结束的任务：pause_reason 为空，先看事件，再看预算，都对不上就说没记录，不猜成手动停止
  assert.equal(code("", { events: [{ type: "completed", payload: JSON.stringify({ reason: "budget" }) }] }), "budget");
  assert.equal(code("", { events: [{ type: "completed", payload: JSON.stringify({ reason: "goal" }) }] }), "goal");
  assert.equal(code("", { events: [{ type: "stopped", payload: "{}" }] }), "stopped");
  assert.equal(code("", { mode: "fixed", capCredits: 200, creditsSpent: 200 }), "budget");
  assert.equal(code("", { mode: "fixed", capCredits: 200, creditsSpent: 120 }), "unknown");
  assert.equal(code("", { events: [{ type: "completed", payload: "坏数据" }], mode: "fixed", capCredits: 200, creditsSpent: 200 }), "budget");
  assert.match(endText("unknown"), /没有记录结束原因/);
  assert.doesNotMatch(endText("unknown"), /手动/);

  assert.equal(progressLabel("合格", "done", "draft", ""), "已写信·待确认");
  assert.equal(progressLabel("合格", "done", "sent", ""), "已发送");
  assert.match(progressLabel("合格", "done", "sent", "感兴趣"), /客户已回复/);
  assert.equal(progressLabel("不合格", "done", "", ""), "不合格");
  assert.equal(progressLabel("合格", "done", "rejected", "", "信息不准：编造认证"), "已退回·信息不准：编造认证");
  assert.equal(progressLabel("合格", "done", "rejected", ""), "已退回");
});
