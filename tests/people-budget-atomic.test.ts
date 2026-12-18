/**
 * 找人阶段的「花谁的钱、按什么顺序花」——2026-11-29 复核后重钉。
 *
 * 三个必须成立的事实：
 *   ① `PERSON_STAGES` 只留 12 步表里的三步：第 7 步 memo23 员工搜索（linkedin）、
 *      第 8 步 bluesky profileUrls 按人换邮箱（profile）、第 9 步 Google 补 /in/（search）。
 *      旧第 14 步（按邮箱反查身份 identify）与旧第 15 步（按域名批量找决策人 exec）
 *      **不在 12 步表里**，而且每家公司 $1 的预占正好被这两步各 0.5 吃干净 ——
 *      结果老板点名要保留的 profileUrls 永远轮不到预算。
 *   ② 日名额必须在**事务内**原子判定：以前是先查今天占了几家、再在内存里 `dayLeft -= 1`，
 *      同一个任务并发跑两次就会各读各的、一起超上限。
 *   ③ 名额用完只是「今天先不做」，**不能**写成 `people_lookup` 的失败记录 ——
 *      那条记录会被 `nextPersonStep` 当成「这一步做过了、没结果」，最后 `markDone` 收尾，
 *      于是明天也不做了。这是「把忙记成查不到」最贵的版本。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
import { PERSON_STAGES, personRound } from "../lib/autopilot/people";

/**
 * 日名额压到 1 家，才验得出「原子」与「保留待办」。
 * 上限是**调用时**读环境变量（`contactUpgradeDailyCap()`），不是在 import 时快照 ——
 * 否则这行赋值落在静态 import 之后，用例会拿着默认的 300 跑，看起来全绿其实什么都没验。
 */
process.env.CONTACT_UPGRADE_DAILY_LOOKUPS = "1";

const budget = () => import("../lib/autopilot/contact-upgrade-budget");

before(setupDb);
after(teardownDb);

/**
 * 给既有任务再造一条「合格、有公共信箱、缺个人」的线索 + 任务行。
 *
 * 故意**不写 website**：`personRound` 里有一条守卫（有邮箱、有官网、想做找人）会把
 * 「补邮箱那边还没跑过」的线索判成 wait —— 那是给「info@ 升级成人名」准备的，
 * 会把预算路径整个绕过去，让这条用例假绿。
 *
 * `status` 默认 need_person（personRound 会捡）；要造「只占名额、不进本轮队列」的
 * 线索就传别的状态（如 `researched`）。
 */
async function addLead(f: Awaited<ReturnType<typeof generationFixture>>, id: string, status = "need_person") {
  const domain = `${id}.test`;
  await f.t.customers.insert({
    id,
    companyName: `Company ${id}`,
    website: "",
    email: `info@${domain}`,
    emailConfidence: "verified",
    contactName: "",
    country: "US",
    stage: "新线索",
    source: "manual",
    qualified: true,
    fitScore: 90,
    updatedAt: new Date(),
  });
  await f.t.campaignJobs.insert({
    id: `job-${id}`,
    campaignId: f.campaignId,
    customerId: id,
    status,
    qualified: true,
    score: 90,
    createdAt: new Date(),
  });
  return domain;
}

test("PERSON_STAGES 只保留 12 步表里的三步：linkedin / profile / search", () => {
  assert.deepEqual([...PERSON_STAGES], ["linkedin", "profile", "search"]);
  assert.equal(PERSON_STAGES.includes("identify" as never), false, "旧第 14 步（按邮箱反查身份）不在 12 步表里");
  assert.equal(PERSON_STAGES.includes("exec" as never), false, "旧第 15 步（按域名批量找决策人）不在 12 步表里");
  assert.ok(PERSON_STAGES.includes("profile"), "第 8 步 bluesky profileUrls 必须保留");
  assert.ok(PERSON_STAGES.includes("linkedin"), "第 7 步 memo23 员工搜索必须保留");
});

test("每家公司 $1 的预占要留得住第 7、8 步：两步各 0.5 都能拿到", async () => {
  const f = await generationFixture();
  const { claimContactUpgrade } = await budget();
  // 预占要求这家有任务行（campaign_jobs），fixture 自带的线索没有，另造一条
  await addLead(f, "cap-lead");
  const first = await claimContactUpgrade(f.user.id, f.campaignId, "cap-lead", 0.5, { now: Date.now() });
  const second = await claimContactUpgrade(f.user.id, f.campaignId, "cap-lead", 0.5, { now: Date.now() });
  const third = await claimContactUpgrade(f.user.id, f.campaignId, "cap-lead", 0.5, { now: Date.now() });
  assert.equal(first.ok, true, "第 7 步要能拿到 0.5");
  assert.equal(second.ok, true, "第 8 步要能拿到剩下的 0.5");
  assert.equal(third.ok, false);
  assert.equal(third.ok === false && third.reason, "company_cap", "第三步才该被公司级 $1 上限挡住");
});

test("日名额在事务里原子判定：并发 4 家只放行 1 家（上限 1）", async () => {
  const f = await generationFixture();
  const { claimContactUpgrade } = await budget();
  const ids = ["at-a", "at-b", "at-c", "at-d"];
  for (const id of ids) await addLead(f, id);
  const results = await Promise.all(ids.map((id) => claimContactUpgrade(f.user.id, f.campaignId, id, 0.5, { now: Date.now() })));
  assert.equal(results.filter((r) => r.ok).length, 1, "并发下不能各读各的把日名额读穿");
  const refused = results.filter((r) => !r.ok);
  assert.ok(refused.every((r) => r.ok === false && r.reason === "daily_cap"), "被拒的原因必须是日名额，不是预算");
});

test("同一家重复预占不重复占每日家数", async () => {
  const f = await generationFixture();
  const { claimContactUpgrade, contactUpgradeLookupsToday } = await budget();
  await addLead(f, "dup-lead");
  assert.equal((await claimContactUpgrade(f.user.id, f.campaignId, "dup-lead", 0.5, { now: Date.now() })).ok, true);
  assert.equal(await contactUpgradeLookupsToday(f.user.id, f.campaignId, Date.now()), 1);
  // 同一家的第二笔（给 profile 阶段）不该再算一个新家
  assert.equal((await claimContactUpgrade(f.user.id, f.campaignId, "dup-lead", 0.5, { now: Date.now() })).ok, true);
  assert.equal(await contactUpgradeLookupsToday(f.user.id, f.campaignId, Date.now()), 1, "同一家两笔只占一个家数");
});

test("名额用完：保留待办，不写 people_lookup 失败记录，也不 markDone 收尾", async () => {
  const f = await generationFixture();
  const { claimContactUpgrade } = await budget();
  // 先把这一天的唯一名额占掉（另一家线索；状态不是 need_person，所以本轮不会进 queue）
  await addLead(f, "eater", "researched");
  assert.equal((await claimContactUpgrade(f.user.id, f.campaignId, "eater", 0.5, { now: Date.now() })).ok, true);
  // 再放一条等着找人的线索
  await addLead(f, "waiter");

  const launched: unknown[] = [];
  await personRound(f.user.id, f.campaignId, {
    now: Date.now(),
    launch: async (_userId: string, call: unknown) => {
      launched.push(call);
      return { ok: true as const, runId: `run-${crypto.randomUUID()}` };
    },
  });

  const all = await f.t.leadSources.list();
  const failures = all.filter((s) => s.channel === "people_lookup" && /名额|预算/.test(s.evidence));
  assert.equal(failures.length, 0, "名额不足不能落成 people_lookup 的「查不到」");
  assert.equal(all.some((s) => s.runId === "people-done"), false, "被名额挡住不等于找人流程结束");
  assert.equal(launched.length, 0, "没有名额就不该发起任何 run");
  assert.equal((await f.t.campaignJobs.get("job-waiter"))!.status, "need_person", "名额不够只是今天先不做，线索必须留在待办里");
});
