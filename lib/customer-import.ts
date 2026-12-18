import { z } from "zod";
import { junkMailboxReason } from "./email-kind";

export const CUSTOMER_FIELDS = [
  ["companyName", "公司名"], ["contactName", "联系人（选填）"], ["email", "邮箱"],
  ["website", "官网"], ["phone", "电话"], ["country", "国家 / 地区"], ["notes", "备注"],
] as const;
export type CustomerField = typeof CUSTOMER_FIELDS[number][0];
export type ColumnMapping = Record<CustomerField, number>;
export const IMPORT_FILE_BYTES = 10 * 1024 * 1024;
export const IMPORT_ROW_LIMIT = 10000;
export const IMPORT_BATCH_SIZE = 100;

const text = (limit: number, label: string) => z.string().trim().max(limit, { error: `${label}不能超过 ${limit} 个字符，请整理后再导入` }).default("");
export const customerInputSchema = z.object({
  companyName: text(200, "公司名"), contactName: text(200, "联系人"), email: text(200, "邮箱"), website: text(500, "官网"),
  phone: text(60, "电话"), country: text(80, "国家 / 地区"), notes: text(10000, "备注及原始资料"),
}).superRefine((r, ctx) => {
  if (!r.companyName && !r.website && !r.email) ctx.addIssue({ code: "custom", message: "至少填写公司名、网站或邮箱" });
  if (r.email && !/^[^\s@;,；，<>]+@[^\s@;,；，<>]+\.[^\s@;,；，<>]+$/.test(r.email)) {
    ctx.addIssue({ code: "custom", path: ["email"], message: "邮箱须为一个完整地址；多个邮箱请先选定一个收件地址" });
  }
  const junk = r.email ? junkMailboxReason(r.email) : "";
  if (junk) ctx.addIssue({ code: "custom", path: ["email"], message: junk });
  if (r.website) {
    try {
      const u = new URL(/^https?:\/\//i.test(r.website) ? r.website : `https://${r.website}`);
      if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || !u.hostname.includes(".") || /[\s；，;]/.test(r.website)) throw new Error();
    } catch { ctx.addIssue({ code: "custom", path: ["website"], message: "官网须为一个完整的网址" }); }
  }
});
export type CustomerInput = z.infer<typeof customerInputSchema>;

export function normalizedCustomer(input: Record<string, unknown>) {
  const parsed = customerInputSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues.map(i => i.message).join("；") } as const;
  const r = parsed.data;
  return { value: { ...r, email: r.email.toLowerCase(), website: r.website ? new URL(/^https?:\/\//i.test(r.website) ? r.website : `https://${r.website}`).href : "" } } as const;
}

/** 新增与名单导入共用，逐个身份匹配，不再只取 website || email 中的一个。 */
export function customerIdentityKeys(r: { companyName?: string; country?: string; website?: string; email?: string }) {
  const keys: string[] = [];
  const norm = (v = "") => v.trim().toLowerCase().replace(/\s+/g, " ");
  if (r.email?.trim()) keys.push(`email:${norm(r.email)}`);
  if (r.website?.trim()) {
    try { keys.push(`site:${new URL(/^https?:\/\//i.test(r.website) ? r.website : `https://${r.website}`).hostname.toLowerCase().replace(/^www\./, "")}`); }
    catch { /* 历史无效网址不参与域名去重 */ }
  }
  if (r.companyName?.trim()) keys.push(`name:${norm(r.companyName)}|${norm(r.country)}`);
  return keys;
}

const aliases: Record<CustomerField, string[]> = {
  companyName: ["公司名", "公司名称", "公司", "companyname", "company", "name"],
  contactName: ["联系人", "联系人姓名", "姓名", "contactname", "contact", "person"],
  email: ["邮箱", "邮箱原始", "电子邮箱", "电子邮件", "email", "e-mail", "邮箱列表"],
  website: ["官网", "官网原始", "网站", "网址", "website", "url"],
  phone: ["电话", "电话原始", "联系电话", "phone", "telephone", "tel"],
  country: ["国家", "国家或地区", "国家地区", "country", "region"],
  notes: ["备注", "notes", "note"],
};
const headerKey = (v: unknown) => String(v ?? "").trim().toLowerCase().replace(/[\s（）()/_]/g, "");
export function guessColumns(headers: unknown[]): ColumnMapping {
  return Object.fromEntries(CUSTOMER_FIELDS.map(([field]) => {
    const col = aliases[field].map(a => headers.findIndex(h => headerKey(h) === headerKey(a))).find(i => i >= 0);
    return [field, col ?? -1];
  })) as ColumnMapping;
}
export function guessHeaderRow(rows: unknown[][]) {
  let best = 0, score = 0;
  rows.slice(0, 50).forEach((r, i) => {
    const s = Object.values(guessColumns(r)).filter(c => c >= 0).length;
    if (s > score) { best = i; score = s; }
  });
  return best;
}

export type ImportPreviewRow = { row: number; input: Record<CustomerField, string>; error: string };
/** 保留原行号及所有原始列，不把历史名录误标成已核实资料。 */
export function mapImportRows(rows: unknown[][], headerRow: number, mapping: ColumnMapping, source: string): ImportPreviewRow[] {
  const headers = rows[headerRow] || [];
  const out: ImportPreviewRow[] = [];
  rows.slice(headerRow + 1).forEach((r, i) => {
    if (!r.some(c => String(c ?? "").trim())) return;
    const row = headerRow + i + 2;
    const input = Object.fromEntries(CUSTOMER_FIELDS.map(([f]) => [f, mapping[f] >= 0 ? String(r[mapping[f]] ?? "").trim() : ""])) as Record<CustomerField, string>;
    const raw = r.map((v, col) => v === "" || v == null ? "" : `${String(headers[col] || `第${col + 1}列`)}：${String(v)}`).filter(Boolean).join("\n");
    input.notes = [input.notes, `导入来源：${source}，第 ${row} 行。原始名单资料，未经核实。`, raw].filter(Boolean).join("\n");
    const parsed = normalizedCustomer(input);
    out.push({ row, input, error: parsed.error || "" });
  });
  return out;
}

export type ImportRowResult = { row: number; status: "added" | "duplicate" | "invalid"; customerId?: string; reason: string };
export function importSummary(results: ImportRowResult[]) {
  return results.reduce((n, r) => ({ ...n, [r.status]: n[r.status] + 1 }), { added: 0, duplicate: 0, invalid: 0 });
}
