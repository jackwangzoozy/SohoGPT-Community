/**
 * 首页「添加第一家公司」这条路。
 *
 * 它跟「配置公司档案」走同一套建档状态机，区别只有一个：点它的时候用户还没有任何公司，
 * 所以前端先建一条**占位公司**再把对话绑上去（状态机按公司存进度，没有公司就没地方落）。
 * 两个地方最容易坏，各钉一条：
 *   1) 占位公司必须能只靠一个名字建出来（要是在这里加了必填校验，按钮就点不动了）；
 *   2) 占位名必须在确认写入时被真名覆盖（否则公司永远叫「我的公司」）。
 *      但已经自己命名的公司，草案里的品牌名**不能**覆盖 —— 那是用户的语义。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import * as settings from "../app/api/settings/route";
import { STEP, onboardingTurn, profileStatus, statusLines, type CompanyLike } from "../lib/onboarding";
import { PLACEHOLDER_COMPANY_NAME, isPlaceholderCompanyName } from "../lib/company-placeholder";

before(setupDb);
after(teardownDb);

const base = (patch: Partial<CompanyLike> = {}): CompanyLike => ({
  id: "c1",
  name: PLACEHOLDER_COMPANY_NAME,
  product: "",
  description: "",
  advantage: "",
  website: "",
  signature: "",
  mainCategories: "",
  onboardingStep: "",
  onboardingData: "",
  ...patch,
});

test("只给一个名字就能建出占位公司，其余字段留空等建档补", async () => {
  const u = await createUser();
  const r = await call(settings.POST, "POST", "/api/settings", {
    cookie: u.cookie,
    body: { action: "company.save", name: PLACEHOLDER_COMPANY_NAME },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const id = String(r.json.id);

  const row = await tenant(u.id).companies.get(id);
  assert.ok(row, "占位公司没建成");
  assert.equal(row!.name, PLACEHOLDER_COMPANY_NAME);
  assert.equal(row!.product, "");
  assert.equal(row!.website, "");
  // 还没进过建档流程 → 第一次发送会走「报现状 + 提问」
  assert.equal(row!.onboardingStep, "");

  const status = profileStatus(row as unknown as CompanyLike, { total: 0, verified: 0 });
  assert.equal(status.hasProfile, false);
  assert.match(statusLines(status), /尚未建立/);
});

test("确认写入时，草案里的真名会覆盖占位名", async () => {
  const company = base({
    onboardingStep: STEP.REVIEW,
    onboardingData: JSON.stringify({ draft: { name: "深圳某某科技有限公司", product: "猫砂,猫抓板" } }),
  });
  const result = await onboardingTurn({ company, answer: "确认", mailboxes: { total: 0, verified: 0 } });
  assert.equal(result.done, true);
  assert.equal(result.step, STEP.DONE);
  assert.equal(result.patch?.name, "深圳某某科技有限公司");
  assert.equal(result.patch?.product, "猫砂,猫抓板");
  assert.match(result.message, /已写入公司档案/);
});

test("已经自己命过名的公司：草案里的品牌名不许覆盖", async () => {
  const company = base({
    name: "乌塘仙品荔",
    onboardingStep: STEP.REVIEW,
    onboardingData: JSON.stringify({ draft: { name: "Guangdong Litchi Co., Ltd.", product: "妃子笑" } }),
  });
  const result = await onboardingTurn({ company, answer: "确认", mailboxes: { total: 0, verified: 0 } });
  assert.equal(result.done, true);
  assert.equal(result.patch?.name, undefined, "用户自己起的名字被官网品牌名覆盖了");
  assert.equal(result.patch?.product, "妃子笑");
});

test("占位名的判定：空串和占位名算占位，别的都不算", () => {
  assert.equal(isPlaceholderCompanyName(""), true);
  assert.equal(isPlaceholderCompanyName("   "), true);
  assert.equal(isPlaceholderCompanyName(PLACEHOLDER_COMPANY_NAME), true);
  assert.equal(isPlaceholderCompanyName("我的公司（深圳）"), false);
  assert.equal(isPlaceholderCompanyName("DEMOFEED"), false);
});
