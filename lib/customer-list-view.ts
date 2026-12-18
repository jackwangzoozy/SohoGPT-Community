export const CUSTOMER_PAGE_SIZE = 30;
export const customerListTotal = (rows: readonly unknown[]) => rows.length;

/** 列表与看板共用同一分页口径；空结果为 0 页，数据缩减后自动落到最后有效页。 */
export function customerListPage<T>(rows: readonly T[], requestedPage: number) {
  const total = customerListTotal(rows);
  const pages = Math.ceil(total / CUSTOMER_PAGE_SIZE);
  const page = pages ? Math.min(pages, Math.max(1, Number.isFinite(requestedPage) ? Math.trunc(requestedPage) : 1)) : 0;
  const start = page ? (page - 1) * CUSTOMER_PAGE_SIZE : 0;
  return { total, pages, page, first: total ? start + 1 : 0, last: Math.min(start + CUSTOMER_PAGE_SIZE, total), rows: rows.slice(start, start + CUSTOMER_PAGE_SIZE) };
}

export function customerListCounts(rows: readonly { stage: string }[]) {
  const stages: Record<string, number> = {};
  for (const row of rows) stages[row.stage] = (stages[row.stage] || 0) + 1;
  return { total: customerListTotal(rows), stages };
}

type SortableCustomer = { id: string; companyName: string; country: string; updatedAt: string; fitScore?: number | null };
const compareText = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base", numeric: true });
/** 国家留空的客户始终在最后，同国以公司名、id 保持稳定，翻页不会随机换位。 */
export function sortCustomerList<T extends SortableCustomer>(rows: readonly T[], sortBy: string): T[] {
  return [...rows].sort((a, b) => {
    if (sortBy === "country_asc" || sortBy === "country_desc") {
      const ac = a.country.trim(), bc = b.country.trim();
      if (!ac !== !bc) return ac ? -1 : 1;
      const country = compareText(ac, bc);
      if (country) return country * (sortBy === "country_desc" ? -1 : 1);
      return compareText(a.companyName, b.companyName) || compareText(a.id, b.id);
    }
    const difference = sortBy === "score" ? (b.fitScore ?? -1) - (a.fitScore ?? -1) : new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    return difference || compareText(a.id, b.id);
  });
}

export function customerCountryOptions(rows: readonly { country: string }[]) {
  return [...new Set(rows.map(r => r.country).filter(c => c.trim()))].sort(compareText);
}
