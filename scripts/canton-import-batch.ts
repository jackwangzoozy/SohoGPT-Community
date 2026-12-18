/**
 * 广交会三批名单导入 / 专用批次标记 / 只出草稿（Task4+5 可执行适配器）。
 *
 * 默认只预览；写库必须 `--apply` 且带 `--user --brand --batch --sha256`。
 *
 * 红线：
 *   · 只收「相关度 中/高 + 邮箱列表（更新）有语法有效邮箱 + 切入点 + 平台记录ID」；不合格逐行拒绝并给原因；
 *   · 去重/建客户**只用正式口径** `importCustomerEntries`（内部：用户行锁 + customerIdentityKeys 邮箱/域名/同国家同名）；
 *   · 批次成员在**同一条事务**里挂上（`onRow` 钩子），不会先出现新线索再晚标；
 *   · 一家公司一个成员，所有候选邮箱保留；只写 draft，不排队、不评分、不调 Tavily 之外的服务。
 */
import fs from "node:fs";
import crypto from "node:crypto";
import { tenant } from "@/lib/tenancy";
import { importCustomerEntries } from "@/lib/customer-entry";
import { addBatchMembers, runTavilyBatchOnce } from "@/lib/tavily-batch";

export type ManifestRow = {
  platformId?: string;
  name?: string;
  sourceRow?: string;
  sourceRowNo?: string;
  actualWorksheetRow?: string;
  relevance?: string;
  emails?: string[];
  cutpoint?: string;
  country?: string;
  contactName?: string;
  website?: string;
  phone?: string;
  sourceFile?: string;
  riskFlags?: string[];
};

export type ManifestShape = {
  task4: {
    totalPassed?: number;
    emailPairs?: number;
    batches: { file: string; passed?: number; rows: ManifestRow[] }[];
  };
};

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
export const ACCEPTED_RELEVANCE = new Set(["高", "中"]);

export type RowCheck = { ok: true; emails: string[] } | { ok: false; reason: string };

/**
 * 逐行验收（preview 与 apply 共用同一套，不允许两套标准）：
 * 相关度必须是 高/中、至少一个语法有效邮箱、切入点非空、平台记录ID非空。
 */
export function checkRow(r: ManifestRow): RowCheck {
  const rel = String(r.relevance ?? "").trim();
  if (!ACCEPTED_RELEVANCE.has(rel)) return { ok: false, reason: `相关度=${rel || "空"}（只收 高/中）` };
  const emails = (r.emails ?? []).map((e) => String(e).trim().toLowerCase()).filter((e) => EMAIL_RE.test(e));
  if (!emails.length) return { ok: false, reason: "邮箱列表（更新）没有语法有效邮箱" };
  if (!String(r.cutpoint ?? "").trim()) return { ok: false, reason: "切入点为空" };
  if (!String(r.platformId ?? "").trim()) return { ok: false, reason: "缺少平台记录ID" };
  return { ok: true, emails };
}

export function loadManifest(path: string, sha256?: string): ManifestShape {
  const bytes = fs.readFileSync(path);
  if (sha256) {
    const actual = crypto.createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256) throw new Error(`清单哈希不符：期望 ${sha256}，实际 ${actual}`);
  }
  return JSON.parse(bytes.toString("utf8")) as ManifestShape;
}

export type PreviewResult = {
  companies: number;
  emails: number;
  uniqueEmails: number;
  accepted: number;
  rejected: { batch: string; platformId: string; name: string; reason: string }[];
  perBatch: { file: string; companies: number; accepted: number; emails: number }[];
};

export function previewManifest(m: ManifestShape): PreviewResult {
  const rejected: PreviewResult["rejected"] = [];
  let companies = 0;
  let accepted = 0;
  const all: string[] = [];
  const perBatch = m.task4.batches.map((b) => {
    let acc = 0;
    let mail = 0;
    for (const r of b.rows) {
      companies++;
      const chk = checkRow(r);
      if (!chk.ok) rejected.push({ batch: b.file, platformId: String(r.platformId ?? ""), name: String(r.name ?? ""), reason: chk.reason });
      else {
        acc++;
        accepted++;
        mail += chk.emails.length;
        all.push(...chk.emails);
      }
    }
    return { file: b.file, companies: b.rows.length, accepted: acc, emails: mail };
  });
  return { companies, emails: all.length, uniqueEmails: new Set(all).size, accepted, rejected, perBatch };
}

export type ImportReceipt = {
  batch: string;
  added: number;
  duplicate: number;
  invalid: number;
  membershipsAdded: number;
  membershipsExisting: number;
  rows: { row: number; status: string; customerId?: string; member: "added" | "existing" | "rejected"; reason: string; platformId?: string; sourceRow?: string }[];
};

/**
 * 导入一批（`apply=false` 只做校验，不写库）。
 *
 * 计数一律来自 `importCustomerEntries` 的逐行结果与钩子里的实际写入，
 * 不在 commit 前累计，避免「失败也 +1」。
 */
export async function importBatch(
  userId: string,
  companyId: string,
  batchId: string,
  rows: ManifestRow[],
  opts: { apply: boolean; sourceFile: string; sourceSha256?: string; manifestSha256?: string; sheetName?: string },
): Promise<ImportReceipt> {
  const checked = rows.map((r) => ({ r, chk: checkRow(r) }));
  const rejected = checked.filter((x) => !x.chk.ok);
  const usable = checked.filter((x) => x.chk.ok) as { r: ManifestRow; chk: { ok: true; emails: string[] } }[];
  const receipt: ImportReceipt = {
    batch: opts.sourceFile,
    added: 0, duplicate: 0, invalid: rejected.length,
    membershipsAdded: 0, membershipsExisting: 0,
    rows: rejected.map((x) => ({ row: Number(x.r.sourceRowNo ?? x.r.sourceRow ?? 0), status: "rejected", member: "rejected" as const, reason: (x.chk as { reason: string }).reason })),
  };
  if (!opts.apply) return receipt;

  const t = tenant(userId);
  const byRow = new Map<number, ManifestRow>();
  const payload = usable.map(({ r, chk }, idx) => {
    // 稳定内部行键：sourceRowNo 可能缺失/重复，不能拿它当 key（会压行）
    const rowNumber = idx + 1;
    byRow.set(rowNumber, r);
    return {
      rowNumber,
      companyName: r.name ?? "",
      contactName: r.contactName ?? "",
      email: chk.emails[0]!,
      website: r.website ?? "",
      phone: r.phone ?? "",
      country: r.country ?? "",
      notes: `切入点：${r.cutpoint ?? ""}\n邮箱候选：${chk.emails.join("；")}`,
    };
  });

  const memberState = new Map<number, "added" | "existing">();
  const summary = await importCustomerEntries(t, userId, payload, companyId, async (s, result) => {
    const src = byRow.get(result.row);
    if (!src || !result.customerId) return;
    const emails = (src.emails ?? []).map((e) => String(e).trim().toLowerCase()).filter((e) => EMAIL_RE.test(e));
    const added = await addBatchMembers(s, {
      userId,
      companyId,
      batchId,
      members: [{
        customerId: result.customerId,
        cutpoint: String(src.cutpoint ?? ""),
        platformId: String(src.platformId ?? ""),
        sourceRow: String(src.sourceRowNo ?? src.sourceRow ?? ""),
        sourceSheet: String(opts.sheetName ?? src.sourceFile ?? ""),
        sourceFile: opts.sourceFile,
        relevance: String(src.relevance ?? ""),
        emailCandidates: emails,
        riskFlags: Array.isArray(src.riskFlags) ? src.riskFlags : [],
        sourceMeta: {
          sourceXlsx: opts.sourceFile,
          sourceXlsxSha256: opts.sourceSha256 ?? "",
          manifestSha256: opts.manifestSha256 ?? "",
          sheet: String(opts.sheetName ?? ""),
          actualWorksheetRow: String(src.actualWorksheetRow ?? ""),
          sourceRowNo: String(src.sourceRowNo ?? src.sourceRow ?? ""),
          derivedSheetFile: String(src.sourceFile ?? ""),
        },
      }],
    });
    memberState.set(result.row, added ? "added" : "existing");
    if (added) receipt.membershipsAdded++;
    else receipt.membershipsExisting++;
  });

  /**
   * 回执唯一口径：按源行顺序逐行给状态。
   * usable 行对应 formal 结果（行键=usable 内序号），其余行为本地校验拒绝；行数必须等于源行数。
   */
  const reasonByRow = new Map<ManifestRow, string>();
  for (const { r, chk } of checked) if (!chk.ok) reasonByRow.set(r, (chk as { reason: string }).reason);
  const formalByRow = new Map(summary.results.map((r) => [r.row, r]));
  receipt.rows = rows.map((r, idx) => {
    const usableIdx = usable.findIndex((u) => u.r === r);
    const f = usableIdx >= 0 ? formalByRow.get(usableIdx + 1) : undefined;
    const base = { platformId: String(r.platformId ?? ""), sourceRow: String(r.sourceRowNo ?? r.sourceRow ?? "") };
    if (f) return { row: idx + 1, status: f.status, customerId: f.customerId, member: f.customerId ? (memberState.get(usableIdx + 1) ?? "existing") : "rejected", reason: f.reason, ...base };
    return { row: idx + 1, status: "invalid", member: "rejected" as const, reason: reasonByRow.get(r) ?? "本地校验未通过", ...base };
  });
  receipt.added = summary.added;
  receipt.duplicate = summary.duplicate;
  receipt.invalid = receipt.rows.filter((r) => r.status === "invalid").length;
  if (receipt.rows.length !== rows.length) throw new Error(`回执行数 ${receipt.rows.length} 与源行 ${rows.length} 不一致`);
  return receipt;
}

export async function researchDraftBatch(userId: string, companyId: string, batchId: string, limit = 50) {
  return runTavilyBatchOnce(tenant(userId), { userId, companyId, batchId, limit });
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (k: string, d = "") => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? String(argv[i + 1] ?? d) : d;
  };
  const mode = arg("mode", "preview");
  const manifestPath = arg("manifest");
  if (!manifestPath) throw new Error("必须给 --manifest");
  const sha = arg("sha256");
  const manifest = loadManifest(manifestPath, sha);

  if (mode === "preview") {
    console.log(JSON.stringify({ mode, ...previewManifest(manifest) }, null, 2));
    return;
  }
  const userId = arg("user");
  const companyId = arg("brand");
  const batchId = arg("batch");
  const apply = argv.includes("--apply");
  if (!userId || !companyId || !batchId) throw new Error("写操作必须给 --user --brand --batch");
  if (!apply) throw new Error("写库必须显式 --apply");
  if (!sha) throw new Error("写库必须用 --sha256 绑定已审清单");

  if (mode === "import") {
    const inputsPath = arg("inputs-manifest");
    const inputsDir = arg("inputs-dir");
    if (!inputsPath) throw new Error("import 必须给 --inputs-manifest（已审三批的原表清单）");
    const inputs = JSON.parse(fs.readFileSync(inputsPath, "utf8")) as { workbooks: { file: string; sha256: string }[] };
    if (inputs.workbooks.length !== manifest.task4.batches.length) throw new Error("原表清单与批次数量不匹配");
    for (const [i, b] of manifest.task4.batches.entries()) {
      const wb = inputs.workbooks[i]!;
      // 每批必须对应自己的原表，并**实核 bytes sha**，不接受调用方随手填字符串
      if (inputsDir) {
        const p = `${inputsDir.replace(/[\/]$/, "")}/${wb.file}`;
        const bytes = fs.readFileSync(p);
        const actual = crypto.createHash("sha256").update(bytes).digest("hex");
        if (actual !== wb.sha256) throw new Error(`第 ${i + 1} 批原表哈希不符：${wb.file}`);
      } else {
        throw new Error("import 必须给 --inputs-dir 才能实核原表 bytes");
      }
      const r = await importBatch(userId, companyId, batchId, b.rows, {
        apply, sourceFile: wb.file, sourceSha256: wb.sha256, manifestSha256: sha, sheetName: b.file,
      });
      console.log(JSON.stringify(r));
    }
    return;
  }
  if (mode === "research-draft") {
    // 白名单：只允许跑清单里出现过的平台记录ID，防止任意 batch 混入其它成员
    const allowed = new Set(manifest.task4.batches.flatMap((b) => b.rows.map((r) => String(r.platformId ?? ""))));
    const t = tenant(userId);
    const members = await t.batchMemberships.list({ where: (await import("drizzle-orm")).eq((await import("@/lib/db")).schema.batchMemberships.batchId, batchId) });
    const outside = members.filter((m) => !allowed.has(m.platformId));
    if (outside.length) throw new Error(`批次里有 ${outside.length} 个成员不在已审清单内，拒绝执行`);
    const receipts = await researchDraftBatch(userId, companyId, batchId, Number(arg("limit", "50")));
    const summary = receipts.reduce((a, r) => ((a[r.outcome] = (a[r.outcome] ?? 0) + 1), a), {} as Record<string, number>);
    console.log(JSON.stringify({ mode, total: receipts.length, summary }, null, 2));
    return;
  }
  throw new Error(`未知 mode：${mode}`);
}

if (process.argv[1] && process.argv[1].endsWith("canton-import-batch.ts")) {
  main().catch((e) => { console.error(String((e as Error)?.message ?? e)); process.exit(1); });
}
