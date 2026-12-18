/**
 * 补邮箱分流：本地服务型买家不走 b2bdata / bluesky 两档。
 *
 * 依据（2026-11-27 宠物慢食碗任务）：两档共 36 次运行、补到 0 个邮箱 ——
 * 兽医诊所、训犬学校这类机构没有采购岗，LinkedIn 上也没有公司档案，
 * 而两档按人计费，等于每次都在为「查无此人」付启动费。
 *
 * 这里守住的关键是**不误伤**：零售门店、批发商、贴牌商、线上卖家必须保持全链路，
 * 尤其不能因为英文词根把 hospitality（酒店业）认成 hospital。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isLocalServiceBuyer } from "../lib/autopilot/contact-enrichment";

test("服务型买家：兽医/动物医院/训犬被识别", () => {
  assert.equal(isLocalServiceBuyer("宠物医院/兽医诊所 采购慢食碗盘用于处方"), true);
  assert.equal(isLocalServiceBuyer("宠物训练与行为矫正机构 采购慢食碗盘作为"), true);
  assert.equal(isLocalServiceBuyer("Veterinary clinics in Texas"), true);
  assert.equal(isLocalServiceBuyer("animal hospital chain"), true);
  assert.equal(isLocalServiceBuyer("dog grooming and boarding"), true);
});

test("采购型买家：一个都不能被误判", () => {
  const buyers = [
    "宠物用品批发分销商 采购慢食碗盘用于区域",
    "宠物连锁零售门店采购 进货慢食碗盘做店内",
    "宠物用品自有品牌贴牌商 OEM/私标采购",
    "跨境宠物用品线上卖家 批量采购慢食碗盘做",
    "pet retail chain",
    "wholesale distributor",
  ];
  for (const b of buyers) assert.equal(isLocalServiceBuyer(b), false, `不该被当成服务型：${b}`);
});

test("词根不越界：hospitality / onboarding 不能被当成 hospital / boarding", () => {
  assert.equal(isLocalServiceBuyer("连锁酒店 hospitality group"), false);
  assert.equal(isLocalServiceBuyer("酒店用品供应商，hotel supplies & OS&E"), false);
  assert.equal(isLocalServiceBuyer("onboarding partner program"), false);
  assert.equal(isLocalServiceBuyer(""), false);
});
