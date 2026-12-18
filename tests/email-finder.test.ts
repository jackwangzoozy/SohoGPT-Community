/**
 * 第 10/14/15 步换供应商（2026-11-21）的解析层回归。
 *
 * 样本全部来自**真实试跑**（2026-11-21，openai.com 2 位高管 $0.0065），
 * 不是按文档编的 —— 因为这三个 actor 最容易踩的坑正是「任务成功、字段读不出来」：
 *   · b2bdata 查不到时给的是一行 {status:"no_results"}，不是空数组；
 *   · neuralverge 查不到时 found:false，但**照样计费一条**；
 *   · blueskyscraper 查不到时数据集可能是空的，也可能是一行 {type:"notice"}。
 * 解析层必须把这三种「没查到」都识别出来，且绝不造出空人。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { bareDomain, emailFinderCall, executiveCall, identityCall, parseB2bExecutives, parseBlueskyProfiles, parseNeuralvergeIdentity } from "../lib/actors/email-finder";

/** 2026-11-21 真实返回（b2bdata，openai.com） */
const B2B_HIT = {
  inputDomain: "openai.com",
  fullName: "Kevin Weil",
  title: "Chief Product Officer",
  seniority: "c_suite",
  country: "us",
  location: "Portola Valley, California, United States",
  linkedinUrl: "https://linkedin.com/in/kevinweil",
  workEmail: "kevin@openai.com",
  workEmailStatus: "current_company_matched",
  emailAvailabilityFlag: true,
  leadScore: 100,
  matchMethod: "domain_matched_work_email",
  confidence: "medium",
};
/** 2026-11-21 真实返回（b2bdata，假域名） */
const B2B_MISS = {
  inputDomain: "hemu-fabric.com",
  status: "no_results",
  message: "No executive with a work email matching hemu-fabric.com was found.",
};
/** 2026-11-21 真实返回（neuralverge，查了但没数据） */
const NV_MISS = { email: "satya.nadella@microsoft.com", found: false, message: "The lookup ran successfully but the source returned no data." };

test("b2bdata：真实命中样本能读出姓名/职位/邮箱/领英，并且只认 workEmail", () => {
  const people = parseB2bExecutives([B2B_HIT]);
  assert.equal(people.length, 1);
  assert.deepEqual(
    { name: people[0]!.name, title: people[0]!.title, email: people[0]!.email, url: people[0]!.linkedinUrl },
    { name: "Kevin Weil", title: "Chief Product Officer", email: "kevin@openai.com", url: "https://linkedin.com/in/kevinweil" },
  );
});

test("b2bdata：no_results 那一行不是人，必须解析成空数组（否则会造出空联系人和假报价）", () => {
  assert.deepEqual(parseB2bExecutives([B2B_MISS]), []);
  assert.deepEqual(parseB2bExecutives([]), []);
  // 真实调用里两种结构可能同时出现，命中的那条要留下
  assert.equal(parseB2bExecutives([B2B_MISS, B2B_HIT]).length, 1);
});

test("neuralverge：found=false 一律当没查到；找到了才给身份，且兼容嵌套字段", () => {
  assert.equal(parseNeuralvergeIdentity([NV_MISS]), null, "查了但没数据也是没查到");
  const hit = parseNeuralvergeIdentity([{ email: "a@boxdemo.test", found: true, firstName: "Sara", lastName: "Noor", position: "Purchasing Manager", company: "Riyadh Linen", linkedin: "https://linkedin.com/in/sara" }])!;
  assert.deepEqual([hit.fullName, hit.title, hit.company, hit.linkedinUrl], ["Sara Noor", "Purchasing Manager", "Riyadh Linen", "https://linkedin.com/in/sara"]);
  // 有的实现把身份塞在 person/data/result 里
  const nested = parseNeuralvergeIdentity([{ found: true, person: { fullName: "Omar Sebal", title: "Owner" } }])!;
  assert.equal(nested.fullName, "Omar Sebal");
  assert.equal(nested.title, "Owner");
});

test("blueskyscraper：notice/空数据集都当没查到，不造空人", () => {
  assert.deepEqual(parseBlueskyProfiles([]), []);
  assert.deepEqual(parseBlueskyProfiles([{ type: "notice", kind: "no-results", input: "x.com", error: "no people found" }]), []);
  const hit = parseBlueskyProfiles([{ fullName: "Khalid Omar", headline: "Procurement Manager at Gulf Stay", email: "khalid@gulfstay.test", profileUrl: "https://linkedin.com/in/khalid" }]);
  assert.deepEqual([hit[0]!.name, hit[0]!.title, hit[0]!.email], ["Khalid Omar", "Procurement Manager at Gulf Stay", "khalid@gulfstay.test"]);
});

test("起任务的输入：一次一个域名/一封邮箱，域名先规范化，估算费用可报价", () => {
  const exec = executiveCall("https://www.client086.test/about?ref=1", { maxPeople: 3 })!;
  assert.equal(exec.actorId, "b2bdata/executive-email-finder-by-domain");
  assert.equal(exec.input.domain, "client086.test", "带协议、www、路径的地址要先剥成裸域名");
  assert.equal(exec.input.maxExecutives, 3);
  assert.deepEqual(exec.input.executiveLevels, ["c_suite", "vp", "director"]);
  assert.ok(exec.estimatedUsd > 0 && exec.estimatedUsd < 0.03);
  assert.equal(emailFinderCall("client086.test")!.purpose, "email");

  const id = identityCall("Purchasing@client086.test")!;
  assert.equal(id.actorId, "neuralverge/neuralverge-email-enrichment");
  assert.equal(id.input.email, "purchasing@client086.test", "邮箱统一小写");

  // 没有可查的东西就别起任务：域名不成形、邮箱不合法、公司名（不是域名）都要挡住
  assert.equal(executiveCall(""), null);
  assert.equal(executiveCall("Riyadh Linen Trading"), null);
  assert.equal(identityCall("not-an-email"), null);
  assert.equal(bareDomain("https://www.a.com:8443/x"), "a.com");
});

test("第15步改成批量接口：一次送多家公司、去重、按人均价估费，回来再按职位过滤决策人", async () => {
  const { execBatchCall, isDecisionTitle } = await import("../lib/actors/email-finder");
  const call = execBatchCall(
    ["https://www.client086.test/about", "gulfstay.com", "client086.test", "not a domain"],
    { country: "Saudi Arabia", maxPeoplePerCompany: 2 },
  )!;
  assert.equal(call.actorId, "blueskyscraper/linkedin-profile-email-finder");
  assert.deepEqual(call.input.companies, ["client086.test", "gulfstay.com"], "去重、剥成裸域名、挡掉不是域名的输入");
  assert.equal(call.input.maxProfilesPerCompany, 2);
  assert.equal(call.input.maxItems, 4, "上限 = 公司数 × 每家人数");
  assert.equal(call.input.findEmail, true, "不查邮箱这一步就白跑了");
  assert.deepEqual(call.input.locations, ["Saudi Arabia"]);
  assert.ok((call.input.jobTitles as string[]).includes("purchasing"), "职位词要宽，太窄会一个人都搜不到（实测踩过）");
  assert.ok(Math.abs(call.estimatedUsd - 4 * 0.008) < 1e-9);
  assert.equal(execBatchCall([]), null);

  assert.equal(isDecisionTitle("Purchasing Manager"), true);
  assert.equal(isDecisionTitle("Head of Procurement"), true);
  assert.equal(isDecisionTitle("Owner"), true);
  assert.equal(isDecisionTitle("Software Engineer"), false);
  assert.equal(isDecisionTitle(""), false);
});

/* ---------------- 2026-11-29：按人补邮箱（profileUrls 模式） ----------------
 *
 * 实测结论（run 2nhndhBtPZtpr4r03）：
 *   `companies` 域名模式 → `0 of 0 profile(s) read, 0 with a work e-mail`，花了钱什么都没拿到；
 *   `profileUrls` 模式 → 传 satyanadella 的主页直接返回
 *   `{type:"profile", email:"satya@microsoft.com", confidence:"verified", emailStatus:"mailbox-verified"}`。
 * 免费档一个 run 只有 2 次邮箱核验，多传的 profile 退化成 `type:"no-match"` + `hasEmail:false`（不计费）。
 */

test("按人补邮箱：只收 linkedin.com/in 个人主页，一次最多 2 个，按「找到才计费」估预算", async () => {
  const { profileEmailCall, linkedinProfileUrl, MAX_PROFILES_PER_RUN } = await import("../lib/actors/email-finder");
  assert.equal(linkedinProfileUrl("https://www.linkedin.com/in/satyanadella"), "https://www.linkedin.com/in/satyanadella");
  assert.equal(linkedinProfileUrl("linkedin.com/in/foo/?originalSubdomain=us"), "https://linkedin.com/in/foo");
  assert.equal(linkedinProfileUrl("https://www.linkedin.com/company/microsoft"), "", "公司页换不到邮箱，不能占核验名额");
  assert.equal(linkedinProfileUrl("Satya Nadella"), "");

  const call = profileEmailCall([
    "https://www.linkedin.com/in/a",
    "https://www.linkedin.com/in/a/",
    "https://www.linkedin.com/company/microsoft",
    "https://www.linkedin.com/in/b",
    "https://www.linkedin.com/in/c",
  ])!;
  assert.equal(call.actorId, "blueskyscraper/linkedin-profile-email-finder");
  assert.equal(call.input.findEmail, true, "开 findEmail（actor 默认值）就会核验邮箱");
  assert.equal(call.input.payOnlyForEmails, undefined, "不再依赖 payOnlyForEmails");
  assert.equal(call.input.emailMatch, "best");
  assert.deepEqual(call.input.profileUrls, ["https://www.linkedin.com/in/a", "https://www.linkedin.com/in/b"], "去重 + 只留 2 个（免费档核验上限）");
  assert.equal(call.input.companies, undefined, "不能再走域名模式");
  assert.equal(MAX_PROFILES_PER_RUN, 2);
  assert.ok(Math.abs(call.estimatedUsd - 2 * 0.008) < 1e-9, "按人 $0.008，不按找到的邮箱算");
  assert.equal(profileEmailCall(["https://www.linkedin.com/company/microsoft"]), null);
  assert.equal(profileEmailCall([]), null);
});
