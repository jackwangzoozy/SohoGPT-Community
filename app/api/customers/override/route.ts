import { checkRecipient } from "@/lib/recipient-check";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { authed, schema } from "@/lib/tenancy";
import { resolveCampaignBrand } from "@/lib/company-bind";
import { addressTaken, draftPersonalized } from "@/lib/autopilot/pipeline";
import { isSuppressed } from "@/lib/mail";
import { CREDIT_PER_LEAD } from "@/lib/autopilot/budget";
import { addCredits, spendCredits } from "@/lib/billing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  customerId: z.string().min(1),
  companyId: z.string().min(1).optional(),
  /** true = 我判断合格，按同样的标准写信；false = 撤销改判 */
  qualified: z.boolean(),
});

/**
 * 用户改判（0064）：系统判不合格、但用户觉得这家可以。改判后按同样的写作标准写一封信，
 * 一律留在“待确认”，用户自己决定发不发。重复、禁止联系的地址仍然不写。写成一封扣 CREDIT_PER_LEAD 积分，没写成不扣。
 */
export const POST = authed(async ({ t, uid, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });
  const lead = await t.customers.get(parsed.data.customerId);
  if (!lead) return Response.json({ error: "客户不存在" }, { status: 404 });

  if (!parsed.data.qualified) {
    await t.customers.update(lead.id, { qualifiedBy: "", updatedAt: new Date() });
    return Response.json({ ok: true, message: "已撤销改判；下次背调按系统判断" });
  }

  // 这家在哪个托管任务里：信放进那个任务的“待确认”，按那个任务的品牌写
  const job = (await t.campaignJobs.list({ where: eq(schema.campaignJobs.customerId, lead.id), orderBy: desc(schema.campaignJobs.createdAt), limit: 1 }))[0];
  const campaign = job ? await t.campaigns.get(job.campaignId) : undefined;
  const requested = parsed.data.companyId;
  const bound = campaign?.companyId || lead.ownerCompanyId;
  if (bound && requested && requested !== bound) return Response.json({ error: "选择的品牌与任务或客户归属不符" }, { status: 409 });
  const binding = await resolveCampaignBrand(t, campaign ?? { companyId: requested || bound });
  if (!binding.company) {
    const brands = !campaign && !bound ? (await t.companies.list()).map(({ id, name }) => ({ id, name })) : [];
    return Response.json({ error: binding.reason, brands }, { status: 409 });
  }
  const companyId = binding.company.id;

  // 先挡住改判也不能写的：禁止联系、这个品牌已经给这个邮箱写过（0066：以前先扣再退，流水里多一对 −10/+10，客户还留着“你改判合格”）
  if (lead.email.trim() && (await isSuppressed(uid, lead.email))) {
    return Response.json({ error: "这个邮箱在禁止联系名单里（退订或退信），改判也不能写信（没有扣积分）" }, { status: 422 });
  }
  if (lead.email.trim() && (await addressTaken(uid, lead.email, companyId))) {
    return Response.json({ error: "这个品牌已经给这个邮箱写过信，不再写第二封（没有扣积分）" }, { status: 422 });
  }

  const recipient = lead.email ? await checkRecipient(t, lead.email) : undefined;
  if (recipient?.reason) return Response.json({ error: recipient.reason }, { status: 422 });
  await t.customers.update(lead.id, { qualifiedBy: "user", updatedAt: new Date() });

  if (!lead.email.trim()) {
    // 没邮箱：标成合格，托管下一轮去补邮箱、电话和 WhatsApp
    await t.customers.update(lead.id, { qualified: true, fitReason: `你改判合格（系统原判：${lead.fitReason}）`.slice(0, 500) });
    if (job) await t.campaignJobs.update(job.id, { qualified: true, status: "need_contact", error: "" });
    return Response.json({ ok: true, needContact: true, message: "已改判合格。这家还没有邮箱，托管会接着找邮箱、电话和 WhatsApp，找到邮箱再写信" });
  }

  if (!(await spendCredits(uid, CREDIT_PER_LEAD, `改判合格写信：${lead.companyName || lead.email}`))) {
    return Response.json({ error: `积分不足：写一封信要 ${CREDIT_PER_LEAD} 积分，请先充值` }, { status: 402 });
  }
  if (job) await t.campaignJobs.update(job.id, { qualified: true, status: "writing", error: "" });
  const saved = await draftPersonalized(uid, lead.id, campaign?.id || "", "manual", undefined, {
    companyId, recipient,
    threshold: campaign?.scoreThreshold ?? undefined,
  }).catch(() => null);
  // 没写成（含 AI 只给了占位草稿）：退积分、撤掉占位草稿、客户和任务行都还原，用户稍后可以再点“改判合格”重试（0066）
  if (!saved?.id || saved.degraded) {
    await t.atomic((_s, tx) => addCredits(tx, uid, CREDIT_PER_LEAD, "refund", "改判合格写信未写成，退回积分")).catch(() => {});
    if (saved?.id) await t.emails.update(saved.id, { status: "cancelled", error: "改判后 AI 没写成，已撤销占位草稿", idempotencyKey: "" });
    // 写信前认领了品牌（冷却期从这里算）：没写成就把认领也还原
    await t.customers.update(lead.id, {
      qualifiedBy: lead.qualifiedBy,
      qualified: lead.qualified,
      fitScore: lead.fitScore,
      fitReason: lead.fitReason,
      ownerCompanyId: lead.ownerCompanyId,
      ownedAt: lead.ownedAt,
      touchedBy: lead.touchedBy,
    });
    if (job) await t.campaignJobs.update(job.id, { status: job.status, qualified: job.qualified, emailId: job.emailId, error: job.error, score: job.score, reason: job.reason });
    const why = saved?.degraded ? "AI 这次没写成" : saved?.reason ? `没写成：${saved.reason}` : "写信失败";
    return Response.json({ error: `${why}，请稍后再试（没有扣积分，客户保持原样）` }, { status: 422 });
  }
  if (campaign) {
    const count = await t.campaignJobs.count(and(eq(schema.campaignJobs.campaignId, campaign.id), eq(schema.campaignJobs.qualified, true))!);
    await t.campaigns.update(campaign.id, { qualifiedCount: count });
  }
  return Response.json({
    ok: true,
    emailId: saved.id,
    campaignId: campaign?.id || "",
    creditsCharged: CREDIT_PER_LEAD,
    message: campaign
        ? "已改判合格，信写好了，在这个任务的“待确认”里"
        : "已改判合格，信写好了，在“邮件管理”的草稿里",
  });
});
