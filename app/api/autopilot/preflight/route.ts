import { apifyToken } from "@/lib/env";
import { resolveCampaignBrand } from "@/lib/company-bind";
import { authed, schema } from "@/lib/tenancy";
import { brandProfileGaps } from "@/lib/brand-gaps";
import { desc } from "drizzle-orm";
import { secretOf } from "@/lib/mail";
import { autoSendGate } from "@/lib/autopilot/trust";
import { autonomyFrom, buildChecks } from "@/lib/autopilot/checks";
import { estimateOutput, normalizeBudgetMode, normalizePace } from "@/lib/autopilot/budget";
import { searchLayerFirst } from "@/lib/autopilot/sourcing";
import { companySearchAvailable } from "@/lib/search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 预检查：区分阻塞和警告。没有 Apify 时，只要已有线索和公司资料就可以启动。 */
export const GET = authed(async ({ t, req }) => {
  const p = new URL(req.url).searchParams;
  const countries = (p.get("countries") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 12);
  const buyerTypes = (p.get("buyerTypes") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 8);
  const budgetValue = Math.max(1, Math.min(100000, Number(p.get("budgetValue") || 200)));
  const mode = normalizeBudgetMode(p.get("budgetMode")) ?? "fixed";
  const autonomy = autonomyFrom(p.get("automation"), p.get("autonomy"));
  const pace = normalizePace(p.get("pace"));
  let smtpId = p.get("smtpId") || "";

  const smtp = await t.smtpAccounts.list();
  const companies = await t.companies.list();
  const user = await t.me();
  const leads = await t.customers.list();
  const mailboxes = smtp.map((s) => ({
    id: s.id,
    email: s.email,
    configured: Boolean(secretOf(s)),
    dailyLimit: s.dailyLimit,
  }));
  if (autonomy === "send" && !smtpId && mailboxes.length === 1) smtpId = mailboxes[0]!.id;

  const binding = await resolveCampaignBrand(t, { companyId: p.get("companyId"), smtpId, smtpIds: p.get("smtpIds") });
  const body = buildChecks({
    brandError: binding.reason,
    countries,
    buyerTypes,
    mode,
    balance: user?.credits ?? 0,
    reserveCredits: mode === "reserve" ? budgetValue : 0,
    capCredits: mode === "fixed" ? budgetValue : 0,
    goalQualifiedLeads: mode === "goal" ? budgetValue : 0,
    creditsSpent: 0,
    pace,
    autonomy,
    smtpId,
    mailboxes,
    companies: companies.map((c) => ({ id: c.id, name: c.name, product: c.product })),
    leadCount: leads.filter((l) => l.email).length,
    apifyConfigured: Boolean(apifyToken()),
    companySearchConfigured: searchLayerFirst() && companySearchAvailable(),
    dailyCapCredits: Math.max(0, Number(p.get("dailyCapCredits") || 0)),
    dailyCapPerMailbox: Math.max(0, Number(p.get("dailyCap") || 0)),
  });

  // 用户自己的历史：背调过多少家、写出多少封、跑了多久（只算结束了的轮次）
  const rounds = await t.campaignRounds.list({ orderBy: desc(schema.campaignRounds.startedAt), limit: 200 });
  const done = rounds.filter((r) => r.finishedAt);
  const history = {
    researched: done.reduce((n, r) => n + (r.researched || 0), 0),
    drafted: done.reduce((n, r) => n + (r.drafted || 0), 0),
    hours: done.reduce((n, r) => n + Math.max(0, (r.finishedAt!.getTime() - r.startedAt.getTime()) / 3_600_000), 0),
  };
  const output = estimateOutput({
    projectedCredits: body.estimate.projectedCredits,
    pace,
    dailyCapCredits: Math.max(0, Number(p.get("dailyCapCredits") || 0)),
    history,
  });

  const autoSend = await autoSendGate(t);
  if (autonomy === "send" && !autoSend.unlocked) {
    body.blocks = [...body.blocks, autoSend.message];
    body.ready = false;
  }

  body.warnings = [...body.warnings, ...brandProfileGaps(binding.company)];

  const { units: unitChecks, ...rest } = body;
  return Response.json({
    ...rest,
    unitChecks,
    units: rest.estimate.units,
    countries,
    buyerTypes,
    estimatedCredits: rest.estimate.projectedCredits,
    output,
    autoSend,
    balance: user?.credits ?? 0,
  });
});
