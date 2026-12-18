import { authed, schema } from "@/lib/tenancy";
import { desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { customerIdentityKeys, normalizedCustomer } from "@/lib/customer-import";
import { importCustomerEntries, insertCustomerEntry, linkImportedCustomer } from "@/lib/customer-entry";
import { decorateForBoard, deleteCustomer, recordCustomerEvent } from "@/lib/customers";
import { applyLeadReport } from "@/lib/apply-research";
import { REPORT_SECTIONS } from "@/lib/research-report";
import { STAGES } from "@/lib/stats";
import { emailNeedsHumanReview } from "@/lib/write-email";
import { EMAIL_LANGUAGES } from "@/lib/mail-language";
import { emailConfidenceLabel, type EmailConfidence } from "@/lib/search/types";
import { emailPurpose, excludedMailboxReason, junkMailboxReason, normalizeEmail, sharedMailbox } from "@/lib/email-kind";
import { saveColdContactIdentity, saveEmailContactReview } from "@/lib/email-contact-review";
import { verifyRecipientForContact } from "@/lib/recipient-check";
import { emailBelongsToSite, freeMailbox } from "@/lib/lead-identity";
import { isRelevantProcurementRole, onCompanySite } from "@/lib/outreach-recipient";
import { sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 沟通语言覆盖：只收支持的 6 种，其它值一律存空串（= 按国家自动推断）。
 * 不把脏值写进库，免得写信时才在某处 `normalizeLanguage` 悄悄退回英文。
 */
function langOrEmpty(value?: string): string {
  const v = String(value ?? "").trim().toLowerCase();
  return (EMAIL_LANGUAGES as readonly string[]).includes(v) ? v : "";
}


const csvCell = (v: unknown) => {
  let s = String(v ?? "");
  if (/^[\s]*[=+@-]/.test(s)) s = "'" + s; // 防 CSV 公式注入
  return `"${s.replaceAll('"', '""')}"`;
};

export const GET = authed(async ({ t, uid, req }) => {
  const url = new URL(req.url);

  const companyId = url.searchParams.get("companyId") ?? "";
  if (companyId && !(await t.companies.get(companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });
  let rows = await t.customers.list({ orderBy: desc(schema.customers.updatedAt) });
  if (companyId) {
    const links = await t.customerCompanyLinks.list({ where: eq(schema.customerCompanyLinks.companyId, companyId) });
    const ids = links.map((link) => link.customerId);
    rows = ids.length ? await t.customers.list({ where: inArray(schema.customers.id, ids), orderBy: desc(schema.customers.updatedAt) }) : [];
  }

  if (url.searchParams.get("format") === "csv") {
    const header = ["公司", "联系人", "网站", "邮箱", "电话", "WhatsApp", "国家", "阶段", "来源", "备注"];
    const body = rows.map((c) => [c.companyName, c.contactName, c.website, c.email, c.phone, c.whatsapp, c.country, c.stage, c.source, c.notes]);
    const csv = "\ufeff" + [header, ...body].map((r) => r.map(csvCell).join(",")).join("\r\n");
    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="customers.csv"`,
      },
    });
  }

  const stage = url.searchParams.get("stage");
  const q = url.searchParams.get("q")?.toLowerCase();
  let list = rows;
  if (stage && STAGES.includes(stage as never)) list = list.filter((c) => c.stage === stage);
  if (q) {
    const tokens = q.split(/\s+/).filter(Boolean);
    list = list.filter((c) => {
      const tags = c.tags || "";
      const hay = [c.companyName, c.website, c.email, c.country, c.contactName, c.notes, tags].join(" ").toLowerCase();
      return tokens.every((token) => hay.includes(token));
    });
  }
  const customers = await decorateForBoard(uid, list, companyId);
  return Response.json({ customers, stages: STAGES, total: rows.length });
});

const Body = z.object({
  action: z.enum(["create", "update", "delete", "import", "research", "priority", "not_target", "confirm_email", "verify_email_recipient"]),
  section: z.string().max(40).optional(),
  id: z.string().optional(),
  companyName: z.string().max(200).optional(),
  contactName: z.string().trim().max(200).optional(),
  website: z.string().max(500).optional(),
  email: z.string().max(200).optional(),
  phone: z.string().max(60).optional(),
  whatsapp: z.string().max(60).optional(),
  country: z.string().max(80).optional(),
  /** 沟通语言覆盖：空 = 按国家推断；否则 en/es/de/fr/it/zh */
  language: z.string().max(8).optional(),
  stage: z.string().optional(),
  notes: z.string().max(10000).optional(),
  companyId: z.string().optional(),
  expectedUpdatedAt: z.string().optional(),
  reviewNote: z.string().trim().max(1000).optional(),
  recordColdEvidence: z.boolean().optional(),
  forceRecipientVerification: z.boolean().optional(),
  contactRole: z.string().trim().max(200).optional(),
  sourceUrl: z.string().trim().max(500).optional(),
  rows: z.array(z.record(z.string(), z.unknown())).max(500).optional(),
});

export const POST = authed(async ({ t, uid, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const b = parsed.data;
  if (b.companyId && !(await t.companies.get(b.companyId))) return Response.json({ error: "公司不存在" }, { status: 404 });

  if (b.action === "create") {
    const email = (b.email || "").trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return Response.json({ error: "邮箱格式无效" }, { status: 400 });
    /**
     * 2026-11-27：手工录入也要过结构垃圾判定。以前这里只看格式，
     * `facebook@公司域名`、`emailhello@公司域名` 都能存进去 —— 自动采集拦住了，
     * 但人从网页上复制粘贴照样能把同类地址带进来。
     */
    const junkReason = email ? junkMailboxReason(email) : "";
    if (junkReason) return Response.json({ error: junkReason }, { status: 422 });
    if (!b.companyName && !b.website && !email) return Response.json({ error: "至少填写公司名、网站或邮箱" }, { status: 400 });

    const input = normalizedCustomer(b);
    if (!input.value) return Response.json({ error: input.error }, { status: 400 });
    return t.atomic(async (s, tx) => {
    await tx.execute(sql`select id from users where id=${uid} for update`);
    const keys = new Set(customerIdentityKeys(input.value));
    const existing = await s.customers.list();
    const duplicate = existing.find(c => customerIdentityKeys(c).some(k => keys.has(k)));
    if (duplicate) {
      if (!b.companyId) return Response.json({ error: "客户已存在" }, { status: 409 });
      await linkImportedCustomer(s, duplicate.id, b.companyId);
      return Response.json({ ok: true, customer: duplicate, linked: true });
    }
    const row = await insertCustomerEntry(s, input.value, "manual", b.companyId, {
      language: langOrEmpty(b.language), stage: b.stage && STAGES.includes(b.stage as never) ? b.stage : "新线索",
    });
    return Response.json({ ok: true, customer: row });
    });
  }

  if (b.action === "update") {
    if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
    const c = await t.customers.get(b.id);
    if (!c) return Response.json({ error: "客户不存在" }, { status: 404 });

    // 乐观锁：客户端带着旧版本时间戳时，若已被别人改过就拒绝
    if (b.expectedUpdatedAt && new Date(b.expectedUpdatedAt).getTime() !== new Date(c.updatedAt).getTime()) {
      return Response.json({ error: "该客户已被更新，请刷新后重试", conflict: true }, { status: 409 });
    }
    if (b.stage && !STAGES.includes(b.stage as never)) return Response.json({ error: "无效阶段" }, { status: 400 });

    const patch: Partial<typeof schema.customers.$inferInsert> = { updatedAt: new Date() };
    if (b.language !== undefined) patch.language = langOrEmpty(b.language);
    for (const k of ["companyName", "contactName", "website", "email", "phone", "whatsapp", "country", "stage", "notes"] as const) {
      const v = b[k];
      if (v !== undefined) patch[k] = k === "email" ? v.toLowerCase() : v;
    }
    // 换地址后，旧地址的验证和用途确认都失效；手工录入不等于核验通过。
    if (patch.email !== undefined && patch.email !== c.email) {
      const junkReason = patch.email ? junkMailboxReason(String(patch.email)) : "";
      if (junkReason) return Response.json({ error: junkReason }, { status: 422 });
      patch.emailConfidence = "";
      patch.emailConfirmedAt = null;
    }
    await t.atomic(async (s) => {
      await s.customers.update(c.id, patch);
      if (patch.stage && patch.stage !== c.stage) await recordCustomerEvent(s, c.id, "stage_changed", { from: c.stage, to: patch.stage });
      if (patch.notes !== undefined && patch.notes !== c.notes) await recordCustomerEvent(s, c.id, "notes_updated");
    });
    return Response.json({ ok: true });
  }

  if (b.action === "verify_email_recipient") {
    if (!b.id || !b.email) return Response.json({ error: "缺少客户或当前邮箱" }, { status: 400 });
    const c = await t.customers.get(b.id);
    if (!c || normalizeEmail(c.email) !== normalizeEmail(b.email)) return Response.json({ error: "收件地址已变化，请刷新核对" }, { status: 409 });
    const address = normalizeEmail(c.email);
    const blocked = excludedMailboxReason(address);
    if (blocked || freeMailbox(address) || !emailBelongsToSite(address, c.website))
      return Response.json({ error: blocked || "先核对公司官网与邮箱归属，此地址不能标为精准收件人" }, { status: 422 });
    const result = await verifyRecipientForContact(t, c.id, address, { force: b.forceRecipientVerification });
    if (!result.verified) return Response.json({ verification: result.verification,
      error: result.reason || (result.verification.status === "not_configured" ? "尚未配置逐地址验证服务；MX 结果不能替代。未发邮件或调用验证服务。"
        : result.risk === "catch_all" ? "邮箱域全收，不能证明这个地址真实有效" : "未取得可核实的地址验证结论") }, { status: 422 });
    return Response.json({ ok: true, verification: result.verification,
      message: result.verification.source === "cache" ? "沿用当前地址近期的有效验证；这一步未排期或发送邮件。" : "已核验当前地址；这一步未排期或发送邮件。" });
  }

  // 人工确认邮箱：Hunter 额度用完后走 Tavily 兜底，拿到的是 public_found，系统不自动发。
  // 用户看过来源、点了确认，之后这个邮箱就不再被拦（customers.email_confirmed_at）。
  if (b.action === "confirm_email") {
    if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
    return t.atomic(async (s, tx) => {
    await tx.execute(sql`select id from customers where id=${b.id} and user_id=${uid} for update`);
    const c = await s.customers.get(b.id!);
    if (!c) return Response.json({ error: "客户不存在" }, { status: 404 });
    if (!c.email.trim()) return Response.json({ error: "这家还没有收件邮箱，先在客户看板补上再确认" }, { status: 422 });
    if (!b.email || normalizeEmail(b.email) !== normalizeEmail(c.email)) return Response.json({ error: "收件地址已变化，请刷新后核对并确认当前地址" }, { status: 409 });
    const blocked = excludedMailboxReason(c.email);
    if (blocked) return Response.json({ error: blocked }, { status: 422 });
    const purposeReview = emailPurpose(c.email).needsReview || (b.recordColdEvidence === true && sharedMailbox(c.email));
    if (b.recordColdEvidence) {
      if ((b.reviewNote || "").trim().length < 8 || !b.sourceUrl || !onCompanySite(b.sourceUrl, c.website) ||
          freeMailbox(c.email) || !emailBelongsToSite(c.email, c.website)) {
        return Response.json({ error: "请提供客户官网的证据链接，并记录当前邮箱的归属／用途依据（至少 8 个字）" }, { status: 422 });
      }
      if (!sharedMailbox(c.email) && (!c.contactName.trim() || !b.contactRole || !isRelevantProcurementRole(b.contactRole))) {
        return Response.json({ error: "请先在客户档案补齐姓名，再填写当前采购相关岗位；不把猜测当负责人。" }, { status: 422 });
      }
    }
    if (purposeReview && (b.reviewNote || "").trim().length < 8) return Response.json({ error: "请说明邮箱来源，以及适合采购合作或转交联系的依据（至少 8 个字）" }, { status: 422 });
    if (b.sourceUrl) {
      try { if (!["http:", "https:"].includes(new URL(b.sourceUrl).protocol)) throw new Error(); }
      catch { return Response.json({ error: "来源链接须为有效的 http 或 https 网页" }, { status: 422 }); }
    }
    const wasReview = emailNeedsHumanReview(c.emailConfidence, c.emailConfirmedAt);
    const at = new Date();
    await s.customers.update(c.id, { emailConfirmedAt: at, updatedAt: at });
    if (purposeReview) await saveEmailContactReview(s, c, b.reviewNote!, b.sourceUrl || "", at);
    if (b.recordColdEvidence && !sharedMailbox(c.email))
      await saveColdContactIdentity(s, c, b.contactRole!, b.reviewNote!, b.sourceUrl!, at);
    await recordCustomerEvent(s, c.id, "email_confirmed", {
      email: c.email,
      confidence: c.emailConfidence || "manual",
      neededReview: wasReview,
    });
    return Response.json({
      ok: true,
      email: c.email,
      confidence: c.emailConfidence,
      label: c.emailConfidence ? emailConfidenceLabel(c.emailConfidence as EmailConfidence) : "手工录入",
      neededReview: wasReview,
      message: "已记录当前地址的人工确认；连通性、内容质量与发送规则仍会检查",
    });
    });
  }

  if (b.action === "research" || b.action === "priority" || b.action === "not_target") {
    if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
    const c = await t.customers.get(b.id);
    if (!c) return Response.json({ error: "客户不存在" }, { status: 404 });
    if (b.action === "priority") {
      const tags = new Set<string>();
      try {
        const parsed = JSON.parse(c.tags) as unknown;
        if (Array.isArray(parsed)) for (const tag of parsed) if (typeof tag === "string") tags.add(tag);
      } catch {
        /* ignore */
      }
      tags.add("重点跟进");
      await t.customers.update(c.id, { stage: "跟进中", tags: JSON.stringify([...tags]), updatedAt: new Date() });
      await recordCustomerEvent(t, c.id, "stage_changed", { from: c.stage, to: "跟进中", reason: "重点跟进" });
      return Response.json({ ok: true });
    }
    if (b.action === "not_target") {
      await t.customers.update(c.id, {
        stage: "失败",
        qualifiedBy: "user_reject",
        qualified: false,
        fitReason: "不是目标客户",
        updatedAt: new Date(),
      });
      await recordCustomerEvent(t, c.id, "stage_changed", { from: c.stage, to: "失败", reason: "不是目标客户" });
      return Response.json({ ok: true });
    }
    const section = b.section && (REPORT_SECTIONS as readonly string[]).includes(b.section) ? b.section : undefined;
    const linked = await t.customerCompanyLinks.list({ where: eq(schema.customerCompanyLinks.customerId, c.id) });
    const contextCompanyId = b.companyId || (linked.length === 1 ? linked[0]!.companyId : "");
    const company = contextCompanyId ? await t.companies.get(contextCompanyId) : undefined;
    const applied = await applyLeadReport(uid, c.id, { companyId: company?.id, product: company?.product || "", section });
    if (!applied) return Response.json({ error: "客户不存在" }, { status: 404 });
    return Response.json({ ok: true, pendingAssessment: applied.pendingAssessment, qualified: applied.assessment?.qualified ?? null, reasons: applied.screened.reasons, report: applied.report.text });
  }

  if (b.action === "delete") {
    if (!b.id) return Response.json({ error: "缺少 id" }, { status: 400 });
    if (!(await deleteCustomer(uid, b.id))) return Response.json({ error: "客户不存在" }, { status: 404 });
    return Response.json({ ok: true });
  }

  // import
  if (!b.rows?.length) return Response.json({ error: "没有可导入的行" }, { status: 400 });
  return Response.json(await importCustomerEntries(t, uid, b.rows, b.companyId));
});
