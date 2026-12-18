/**
 * 静态守卫：防止以后新增/修改接口时绕过租户访问层。
 * - app/api/** 不得直接 import "@/lib/db"（只能用 @/lib/tenancy）
 * - 每个路由文件必须经过 authed() / open() / requireUser()
 * - asSystem()（绕过 RLS）只允许出现在白名单文件里
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(__dirname, "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const routes = walk(join(root, "app", "api")).filter((f) => /route\.tsx?$/.test(f));

const SYSTEM_ALLOWED = new Set([
  "app/api/auth/login/route.ts",
  "app/api/auth/register/route.ts",
  "app/api/auth/send-code/route.ts",
  "app/api/auth/reset-password/route.ts",
  "app/api/billing/redeem/route.ts",
  "app/api/billing/redeem-codes/route.ts",
  "app/api/billing/notify/[provider]/route.ts",
  // 管理后台：跨租户读写用户、积分、充值码与套餐；每个接口第一行 requireAdmin（ADMIN_EMAILS 白名单）
  "app/api/admin/users/route.ts",
  "app/api/admin/users/[id]/credits/route.ts",
  "app/api/admin/users/[id]/route.ts",
  "app/api/admin/redeem-codes/route.ts",
  "app/api/admin/packages/route.ts",
]);

test("有路由文件可检查", () => {
  assert.ok(routes.length >= 20, `只找到 ${routes.length} 个路由文件`);
});

for (const file of routes) {
  const rel = relative(root, file).split("\\").join("/");
  const src = readFileSync(file, "utf8");

  test(`${rel}: 不直接访问 @/lib/db`, () => {
    assert.doesNotMatch(src, /from\s+["']@\/lib\/db(\/index)?["']/);
    assert.doesNotMatch(src, /readSessionUserId/);
  });

  test(`${rel}: 经过鉴权包装`, () => {
    assert.match(src, /\b(authed|open|requireUser)\s*[<(]/);
  });

  test(`${rel}: asSystem 仅限白名单`, () => {
    if (/\basSystem\s*\(/.test(src)) assert.ok(SYSTEM_ALLOWED.has(rel), `${rel} 使用了 asSystem，需加入白名单并说明理由`);
  });
}
