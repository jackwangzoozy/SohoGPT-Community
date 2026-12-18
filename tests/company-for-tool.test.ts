import assert from "node:assert/strict";
import test from "node:test";
import { companyForTool } from "../lib/company-bind";
import type { TenantRepos } from "../lib/tenancy";

/**
 * 「这次该用哪家公司」的唯一口径：get_company / save_draft 都走 companyForTool。
 *
 * 用桩代替真实仓库：这一条不需要数据库，也不需要网络（真实 save_draft 会做 MX 查询，
 * 离线环境跑不了），只验证"没绑公司时绝不回退到列表第一条"这条规则本身。
 */
const rows = [{ id: "a", name: "第一家公司" }, { id: "b", name: "第二家公司" }];

function stub(calls: string[]) {
  return {
    companies: {
      get: async (id: string) => {
        calls.push("get:" + id);
        return rows.find((row) => row.id === id);
      },
      list: async () => {
        calls.push("list");
        return rows;
      },
    },
  } as unknown as TenantRepos;
}

test("项目对话按 companyId 取那一家，不会去翻列表", async () => {
  const calls: string[] = [];
  const company = await companyForTool(stub(calls), { companyId: "b" });
  assert.equal(company?.id, "b");
  assert.deepEqual(calls, ["get:b"]);
});

test("自动任务没有 companyId 时取第一家公司（调度侧不受影响）", async () => {
  const calls: string[] = [];
  const company = await companyForTool(stub(calls), { companyId: "", mode: "scheduled" });
  assert.equal(company?.id, "a");
  assert.deepEqual(calls, ["list"]);
});

test("普通对话一个都不给：既不拿列表第一条，也不偷偷读别人的档案", async () => {
  const calls: string[] = [];
  const company = await companyForTool(stub(calls), { companyId: "", mode: "chat" });
  assert.equal(company, undefined);
  assert.deepEqual(calls, []);
});

test("companyId 指向已删除的公司时留空，不回退到列表", async () => {
  const calls: string[] = [];
  const company = await companyForTool(stub(calls), { companyId: "missing" });
  assert.equal(company, undefined);
  assert.deepEqual(calls, ["get:missing"]);
});
