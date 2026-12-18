/**
 * 未达标阶段的全租户兜底池：名单导入的外来线索必须先自证同类（2026-11-28）。
 *
 * 背景：未达标时 runOne 会把「租户最近 80 条新线索」全拉来评分。
 * leadMatchesUnit 的规则是「notes/tags 里没提到任何买家类型就放行」，
 * 而采集来的线索 notes 是空串，所以它们对任何同国单元都放行——这是对的；
 * 但名单导入的化妆品、日杂进口商同样放行，一路进到背调，占掉名额再被判「产品不是核心采购品类」。
 * 2026-11-27 慢食碗任务 42 家不合格里，名单导入的 5 家全部不合格。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { outsiderAdmits } from "../lib/autopilot/budget";

const buyerTypes = ["宠物用品批发分销商"];
const countries = ["美国"];

test("名单导入：没提到本任务买家类型的外来线索挡掉", () => {
  assert.equal(outsiderAdmits({ source: "import", country: "美国", notes: "cosmetics importer, salon distributor" }, buyerTypes, countries), false);
  assert.equal(outsiderAdmits({ source: "import", country: "美国", notes: "", tags: "[]", companyName: "Glow Beauty Supply" }, buyerTypes, countries), false);
});

test("名单导入：写明了本任务买家类型的放行", () => {
  assert.equal(outsiderAdmits({ source: "import", country: "美国", notes: "宠物用品批发分销商" }, buyerTypes, countries), true);
  assert.equal(outsiderAdmits({ source: "import", country: "美国", tags: '["宠物用品批发分销商"]' }, buyerTypes, countries), true);
});

test("名单导入：国家不对的也不收", () => {
  assert.equal(outsiderAdmits({ source: "import", country: "巴西", notes: "宠物用品批发分销商" }, buyerTypes, countries), false);
});

test("采集线索和手动录入不拦（保持原来的宽松口径）", () => {
  // 采集线索的 source 是 run id
  assert.equal(outsiderAdmits({ source: "6f1c2b1e-1234-4a5b-8c9d-000000000000", country: "美国", notes: "" }, buyerTypes, countries), true);
  // 手动录入是用户点名加进来的
  assert.equal(outsiderAdmits({ source: "manual", country: "美国", notes: "" }, buyerTypes, countries), true);
  // 老数据没有 source
  assert.equal(outsiderAdmits({ source: "", country: "美国", notes: "" }, buyerTypes, countries), true);
});
