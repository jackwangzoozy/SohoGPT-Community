/**
 * 受 RLS 约束的数据库角色名。
 *
 * 单独放一个文件是为了不被依赖关系缠住：`lib/tenancy.ts` 要它，`lib/db/tenant-access.ts`
 * 也要它，而后者被 `lib/db/index.ts` 引用 —— 放在一起就会绕成循环依赖。
 * 角色本身由迁移 0001_rls.sql 创建，这里只是名字。
 */
export const TENANT_ROLE = "sohobot_app";
