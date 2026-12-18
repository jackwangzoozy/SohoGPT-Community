import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";

export async function customerIdsForCompany(t: TenantRepos, companyId: string) {
  if (!companyId) return [];
  const links = await t.customerCompanyLinks.list({ where: eq(schema.customerCompanyLinks.companyId, companyId) });
  return links.map((link) => link.customerId);
}

export async function linkCustomerToCompany(t: TenantRepos, customerId: string, companyId: string) {
  if (!companyId) return;
  if (!(await t.companies.get(companyId))) return;
  const exists = await t.customerCompanyLinks.find(and(
    eq(schema.customerCompanyLinks.customerId, customerId),
    eq(schema.customerCompanyLinks.companyId, companyId),
  )!);
  if (!exists) await t.customerCompanyLinks.insert({ id: crypto.randomUUID(), customerId, companyId, createdAt: new Date() });
}
