import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb, createUser, createTestBrand } from "./helpers";
import { tenant } from "../lib/tenancy";
import { applyCampaignAction } from "../lib/autopilot/actions";
import { estimatePlan, resolveBudget, spendableCredits } from "../lib/autopilot/budget";

before(setupDb);
after(teardownDb);

/**
 * 详情页「调整预算」只传一个 budgetValue。
 * resolveBudget 里 reserveCredits / capCredits / goalQualifiedLeads **优先于** budgetValue，
 * 建任务时这三列已经写死 —— 所以 adjust_budget 必须按当前模式同步到对应那一列，
 * 否则界面上改了数字，实际限额一点没变（这个 bug 修之前就是这么静默失效的）。
 */
async function campaign(
  t: ReturnType<typeof tenant>,
  id: string,
  companyId: string,
  extra: Record<string, unknown>,
) {
  await t.campaigns.insert({
    id,
    status: "running",
    countries: JSON.stringify(["沙特"]),
    buyerTypes: JSON.stringify(["进口商/分销商"]),
    keywords: "",
    excluded: "",
    budgetMode: "fixed_credits",
    budgetValue: 200,
    capCredits: 200,
    reserveCredits: null,
    goalQualifiedLeads: null,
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

test("固定预算：调整预算真的改动上限（不是只写 budgetValue）", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  await campaign(t, "fixed", companyId, {});

  const r = await applyCampaignAction(t, user.id, "fixed", "adjust_budget", undefined, { budgetValue: 500 });
  assert.equal(r.status, 200);

  const c = await t.campaigns.get("fixed");
  const b = resolveBudget(c!);
  assert.equal(b.mode, "fixed");
  assert.equal(b.capCredits, 500);
  assert.equal(
    spendableCredits({ mode: b.mode, balance: 1000, reserveCredits: b.reserveCredits, capCredits: b.capCredits, creditsSpent: 0 }),
    500,
  );
});

test("保留余额：调的是「留多少不动」，留得越多可用越少", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  await campaign(t, "reserve", companyId, { budgetMode: "keep_balance", budgetValue: 100, capCredits: null, reserveCredits: 100 });

  const r = await applyCampaignAction(t, user.id, "reserve", "adjust_budget", undefined, { budgetValue: 400 });
  assert.equal(r.status, 200);

  const b = resolveBudget((await t.campaigns.get("reserve"))!);
  assert.equal(b.mode, "reserve");
  assert.equal(b.reserveCredits, 400);
  // 余额 1000，留 400 不动 → 还能花 600（方向跟固定预算相反）
  assert.equal(
    spendableCredits({ mode: b.mode, balance: 1000, reserveCredits: b.reserveCredits, capCredits: b.capCredits, creditsSpent: 0 }),
    600,
  );
});

test("合格线索目标：调的是目标条数，不是积分", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  await campaign(t, "goal", companyId, { budgetMode: "qualified_leads", budgetValue: 50, capCredits: null, goalQualifiedLeads: 50 });

  const r = await applyCampaignAction(t, user.id, "goal", "adjust_budget", undefined, { budgetValue: 120 });
  assert.equal(r.status, 200);

  const b = resolveBudget((await t.campaigns.get("goal"))!);
  assert.equal(b.mode, "goal");
  assert.equal(b.goalQualifiedLeads, 120);
});

test("切模式：body 里带 budgetMode 时模式真的换了，数值落到新模式的列上", async () => {
  const user = await createUser();
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  // 原本是固定预算 200（capCredits = 200）
  await campaign(t, "switch", companyId, {});

  const r = await applyCampaignAction(t, user.id, "switch", "adjust_budget", undefined, {
    budgetMode: "qualified_leads",
    budgetValue: 30,
  });
  assert.equal(r.status, 200);

  const b = resolveBudget((await t.campaigns.get("switch"))!);
  assert.equal(b.mode, "goal");
  assert.equal(b.goalQualifiedLeads, 30);
  // 旧模式的列留着不影响判定（resolveBudget 只看 mode 对应的那一列）
  assert.equal(b.capCredits, 200);
});

test("三种模式的预计消耗口径：保留余额是减、固定是封顶、目标是条数×10", () => {
  const base = {
    units: 1, balance: 1000, creditsSpent: 0,
    pace: "balanced" as const, autonomy: "draft" as const,
    dailyCapCredits: 0, dailyCapPerMailbox: 0,
  };
  assert.equal(estimatePlan({ ...base, mode: "reserve", reserveCredits: 400, capCredits: 0, goalQualifiedLeads: 0 }).projectedCredits, 600);
  assert.equal(estimatePlan({ ...base, mode: "fixed", reserveCredits: 0, capCredits: 300, goalQualifiedLeads: 0 }).projectedCredits, 300);
  assert.equal(estimatePlan({ ...base, mode: "goal", reserveCredits: 0, capCredits: 0, goalQualifiedLeads: 20 }).projectedCredits, 200);
  // 余额不够时三种模式都封在余额上
  assert.equal(estimatePlan({ ...base, balance: 50, mode: "goal", reserveCredits: 0, capCredits: 0, goalQualifiedLeads: 20 }).projectedCredits, 50);
});
