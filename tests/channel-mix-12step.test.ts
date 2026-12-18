/**
 * 12 步链路的渠道口径（2026-11-29 对齐）：
 *
 *   发现（第 3/5 步）：只有 Google 地图 + 网页搜索，海关是固定步骤；
 *   找负责人（第 7/8/9 步）：memo23 领英员工搜索 → bluesky profileUrls 按人换邮箱 → Google 补 /in/；
 *   补邮箱（第 10/11 步）：官网公开邮箱（自建爬虫，免费）→ Tavily 定向搜正文。
 *
 * 旧的三条外围采集渠道（LinkedIn / Facebook / WhatsApp 的公司搜索与号码核验）已经整体下线，
 * 所以它们不能继续出现在任务可勾选的渠道组合里。**但**第 7 步的员工搜索和第 8 步的
 * profileUrls 用的是独立的 actor（channel 标记仍写 linkedin），不能跟着一起被删掉 ——
 * 这份测试就是把这两件事分开钉住。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANNEL_IDS, DEFAULT_MIX, resolveChannelMix } from "../lib/markets";
import { decisionMakerCall, profileEmailLookupCall, prospectCalls } from "../lib/autopilot/prospect";
import { PERSON_STAGES } from "../lib/autopilot/people";
import { DECISION_MAKERS } from "../lib/actors/catalog";

test("渠道组合只剩四条主渠道：地图、网页搜索、官网邮箱、官网正文", () => {
  assert.deepEqual([...CHANNEL_IDS], ["maps", "search", "contacts", "content"]);
  assert.deepEqual([...DEFAULT_MIX], ["maps", "search", "contacts", "content"]);
});

test("老任务里存着 linkedin/facebook/whatsapp：静默丢掉，落回默认组合", () => {
  assert.deepEqual(resolveChannelMix(["linkedin", "facebook", "whatsapp"]), [...DEFAULT_MIX]);
  assert.deepEqual(resolveChannelMix(["maps", "linkedin"]), ["maps"]);
});

test("发现渠道不再产出领英/Facebook 公司搜索，海关仍是固定步骤", () => {
  const calls = prospectCalls({ country: "US", buyerType: "宠物用品分销商" }, ["pet bowl"], 5, ["maps", "search"], 1);
  const ids = calls.map((c) => c.channel);
  assert.ok(ids.includes("customs"), "海关是固定步骤，不看渠道组合");
  assert.ok(ids.includes("maps"));
  assert.ok(ids.includes("search"));
  assert.ok(!ids.includes("linkedin"), "领英公司搜索已下线，不能靠发现渠道再跑起来");
  assert.ok(!ids.includes("facebook"), "Facebook 公司搜索已下线");
  assert.ok(!ids.includes("whatsapp"), "WhatsApp 号码核验已下线");
});

test("第 7/8 步必须留着：员工搜索与 profileUrls 按人换邮箱", () => {
  assert.ok(PERSON_STAGES.includes("linkedin"), "第 7 步 memo23 领英员工搜索");
  assert.ok(PERSON_STAGES.includes("profile"), "第 8 步 bluesky profileUrls 按人补邮箱");
  const dm = decisionMakerCall(["Chewy"], "US");
  assert.equal(dm?.actorId, DECISION_MAKERS.actorId);
  const profile = profileEmailLookupCall(["https://www.linkedin.com/in/someone"]);
  assert.ok(profile, "有个人主页就必须能起一次按人补邮箱");
});
