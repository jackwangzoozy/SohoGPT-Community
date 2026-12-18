import { and, eq, sql } from "drizzle-orm";
import { schema, type Tenant, type TenantRepos } from "./tenancy";
import { customerIdentityKeys, normalizedCustomer, importSummary, type CustomerInput, type ImportRowResult } from "./customer-import";
import { recordCustomerEvent } from "./customers";

/** 由调用方在事务内执行；手动新增与名单导入走同一创建函数。 */
export async function insertCustomerEntry(t: TenantRepos, input: CustomerInput, source: "manual" | "import", companyId = "", extras: { language?: string; stage?: string } = {}) {
  const id = crypto.randomUUID();
  const now = new Date();
  await t.customers.insert({ ...input, ...extras, id, companyName: input.companyName || input.website || input.email,
    source, stage: extras.stage || "新线索", updatedAt: now });
  if (companyId) await t.customerCompanyLinks.insert({ id: crypto.randomUUID(), companyId, customerId: id, createdAt: now });
  await recordCustomerEvent(t, id, "created", { source });
  return (await t.customers.get(id))!;
}

export async function linkImportedCustomer(t: TenantRepos, customerId: string, companyId: string) {
  if (!companyId) return;
  const link = await t.customerCompanyLinks.find(and(eq(schema.customerCompanyLinks.customerId, customerId), eq(schema.customerCompanyLinks.companyId, companyId))!);
  if (!link) await t.customerCompanyLinks.insert({ id: crypto.randomUUID(), companyId, customerId, createdAt: new Date() });
  // 品牌导入确证：已有 manual 客户被本品牌正式导入时，不覆 source/资料，只留一条带 companyId 的事件。
  // 幂等：同一 (customer, company) 只写一条，重导入不膨胀。
  const done = await t.customerEvents.list({
    where: and(eq(schema.customerEvents.customerId, customerId), eq(schema.customerEvents.type, "import_linked"))!,
  });
  if (!done.some((e) => String(e.payload ?? "").includes(`"companyId":"${companyId}"`))) {
    await recordCustomerEvent(t, customerId, "import_linked", { companyId });
  }
}

/** 每批一个事务，响应丢失后重试也只识别为重复；已有资料绝不覆盖。 */
export async function importCustomerEntries(
  t: Tenant,
  userId: string,
  rows: Record<string, unknown>[],
  companyId = "",
  /** 同一事务内的逐行钩子（0124 批次成员标记用）；不传 = 行为完全不变 */
  onRow?: (s: Parameters<Parameters<Tenant["atomic"]>[0]>[0], result: ImportRowResult) => Promise<void>,
) {
  return t.atomic(async (s, tx) => {
    await tx.execute(sql`select id from users where id=${userId} for update`);
    const existing = await s.customers.list();
    const keys = new Map(existing.flatMap(c => customerIdentityKeys(c).map(k => [k, c.id] as const)));
    const results: ImportRowResult[] = [];
    for (const [i, raw] of rows.entries()) {
      const row = Number.isSafeInteger(raw.rowNumber) && Number(raw.rowNumber) > 0 ? Number(raw.rowNumber) : i + 1;
      const parsed = normalizedCustomer({ ...raw, companyName: raw.companyName ?? raw.name ?? raw.company, website: raw.website ?? raw.url });
      if (!parsed.value) { results.push({ row, status: "invalid", reason: parsed.error }); continue; }
      const identity = customerIdentityKeys(parsed.value);
      const duplicate = identity.map(k => keys.get(k)).find(Boolean);
      if (duplicate) {
        await linkImportedCustomer(s, duplicate, companyId);
        const hit = { row, status: "duplicate" as const, customerId: duplicate, reason: "已有相同邮箱、官网域名或同国家同名公司；已关联当前品牌，原资料保留" };
        results.push(hit);
        if (onRow) await onRow(s, hit);
        continue;
      }
      const created = await insertCustomerEntry(s, parsed.value, "import", companyId);
      identity.forEach(k => keys.set(k, created.id));
      const added = { row, status: "added" as const, customerId: created.id, reason: "已新增" };
      results.push(added);
      if (onRow) await onRow(s, added);
    }
    return { ok: true, ...importSummary(results), results };
  });
}
