import { checkRecipient } from "@/lib/recipient-check";
import { authed } from "@/lib/tenancy";
import { resolveCampaignBrand } from "@/lib/company-bind";
import { z } from "zod";
import { draftPersonalized } from "@/lib/autopilot/pipeline";
import { templateDraft } from "@/lib/draft";
import { applyCompanySignature } from "@/lib/outreach-signature";
import { batchDraftCustomer } from "@/lib/customer-batch-draft";
import { isCustomerResearchMode, type CustomerResearchMode } from "@/lib/customer-research-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  customerId: z.string(),
  companyId: z.string().optional(),
  batch: z.boolean().optional(),
  /** auto：有官网才核实；website_apify：官网优先+Apify 补查；directory：不抓不搜直接写 */
  researchMode: z.custom<CustomerResearchMode>((v) => isCustomerResearchMode(v)).optional(),
});

/** 生成开发信：优先个性化；失败则回退模板并标明。 */
export const POST = authed(async ({ t, uid, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });
  if (parsed.data.batch) {
    if (!parsed.data.companyId) return Response.json({ error: "请先选择发信品牌" }, { status: 400 });
    return Response.json(await batchDraftCustomer(uid, parsed.data.customerId, parsed.data.companyId, undefined, { researchMode: parsed.data.researchMode }));
  }

  const lead = await t.customers.get(parsed.data.customerId);
  if (!lead) return Response.json({ error: "客户不存在" }, { status: 404 });

  const { company, reason } = await resolveCampaignBrand(t, parsed.data);
  if (!company) return Response.json({ error: reason, code: "select_brand" }, { status: 409 });

  if (!lead.email.trim()) return Response.json({ error: "客户没有收件邮箱，无法写信" }, { status: 422 });
  const recipient = await checkRecipient(t, lead.email);
  if (recipient.reason) return Response.json({ error: recipient.reason }, { status: 422 });
  const saved = await draftPersonalized(uid, lead.id, "", "manual", undefined, { companyId: company.id, recipient }).catch(() => null);
  if (saved?.skipped) {
    return Response.json({ error: saved.reason || "低于合格线，未写信", score: saved.score, qualified: false, pendingAssessment: saved.qualified == null }, { status: 422 });
  }
  if (saved && !saved.degraded) {
    const mail = await t.emails.get(saved.id);
    if (mail) {
      return Response.json({
        ok: true,
        companyId: company.id,
        subject: mail.subject,
        body: mail.text,
        to: lead.email,
        customer: lead,
        id: mail.id,
        personalized: true,
        fallback: false,
        held: saved.held,
      });
    }
  }

  if (!(await t.companies.get(company.id))) return Response.json({ error: "品牌已失效，请重新选择" }, { status: 409 });
  const draft = templateDraft(company, lead);
  const signed = applyCompanySignature(company, draft.body);
  const note = "已回退为模板：个性化生成失败或模型不可用，请核对后再发。";
  const subjects = [draft.subject, `Specifications for ${lead.companyName || "your team"}`, `MOQ overview ${lead.country || ""}`.trim()].slice(0, 3);
  if (saved?.id) {
    await t.emails.update(saved.id, {
      subject: draft.subject,
      subjects: JSON.stringify(subjects),
      ...signed,
      degraded: true,
      origin: "manual",
      personalization: note,
    });
  }
  return Response.json({
    ok: true,
    subject: draft.subject,
    body: signed.text,
    to: lead.email,
    customer: lead,
    id: saved?.id,
    personalized: false,
    companyId: company.id,
    recipientRisk: recipient.risk,
    fallback: true,
    note,
  });
});
