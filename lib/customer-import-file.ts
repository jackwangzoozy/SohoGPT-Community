import { IMPORT_FILE_BYTES, IMPORT_ROW_LIMIT } from "./customer-import";

export type CustomerImportSheet = { name: string; rows: unknown[][] };
export async function readCustomerSheets(bytes: ArrayBuffer | Uint8Array, fileName: string): Promise<CustomerImportSheet[]> {
  if (!/\.(xlsx|csv)$/i.test(fileName)) throw new Error("请选择 .xlsx 或 .csv 文件");
  if (bytes.byteLength > IMPORT_FILE_BYTES) throw new Error("名单文件不能超过 10 MB，请拆分后导入");
  const { read, utils } = await import("xlsx");
  let source: ArrayBuffer | Uint8Array | string = bytes;
  if (/\.csv$/i.test(fileName)) {
    try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { source = new TextDecoder("gb18030").decode(bytes); }
  }
  const workbook = read(source, { type: typeof source === "string" ? "string" : "array", sheetRows: IMPORT_ROW_LIMIT + 52, cellHTML: false, cellFormula: false });
  const sheets = workbook.SheetNames.map(name => {
    const sheet = workbook.Sheets[name];
    if (sheet["!fullref"] && utils.decode_range(sheet["!fullref"]).e.r >= IMPORT_ROW_LIMIT + 51) throw new Error("工作表超过 10,000 条，请拆分后导入");
    // range:0 保留开头的空白行，来源行号必须与 Excel 一致。
    return { name, rows: utils.sheet_to_json<unknown[]>(sheet, { header: 1, range: 0, defval: "", raw: false, blankrows: true }) };
  }).filter(s => s.rows.some(r => r.some(c => String(c).trim())));
  if (!sheets.length) throw new Error("文件中没有可读取的客户资料");
  return sheets;
}
