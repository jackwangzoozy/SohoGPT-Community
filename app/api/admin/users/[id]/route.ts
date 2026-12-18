import { mailSafetyConfig } from "@/lib/mail-safety";
import { and, desc, eq, sql } from "drizzle-orm";
import { requireAdmin } from "@/lib/admin";
import { secretOf } from "@/lib/mail";
import { asSystem, authed, schema } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 管理员查看一个用户：公司资料、发信邮箱（不含授权码）、托管任务、发信统计和最近的邮件。
 * 授权码永远不返回，只给“是否已配置”。
 */
export const GET = authed<{ id: string }>(async ({ uid, params }) => {
  await requireAdmin(uid);
  const id = params.id;
  const data = await asSystem(async (tx) => {
    const [user] = await tx
      .select({ id: schema.users.id, email: schema.users.email, name: schema.users.name, company: schema.users.company, position: schema.users.position, credits: schema.users.credits, createdAt: schema.users.createdAt })
      .from(schema.users)
      .where(eq(schema.users.id, id));
    if (!user) return null;
    const companies = await tx.select().from(schema.companies).where(eq(schema.companies.userId, id)).orderBy(schema.companies.createdAt);
    const boxes = await tx.select().from(schema.smtpAccounts).where(eq(schema.smtpAccounts.userId, id));
    const campaigns = await tx
      .select({ id: schema.campaigns.id, status: schema.campaigns.status, countries: schema.campaigns.countries, buyerTypes: schema.campaigns.buyerTypes, companyId: schema.campaigns.companyId, creditsSpent: schema.campaigns.creditsSpent, createdAt: schema.campaigns.createdAt })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.userId, id))
      .orderBy(desc(schema.campaigns.createdAt))
      .limit(20);
    const week = new Date(Date.now() - 7 * 86400_000);
    const sentWhere = and(eq(schema.emails.userId, id), sql`${schema.emails.status} in ('sent', 'unknown')`);
    const [stats] = await tx
      .select({
        sent: sql<number>`count(*)::int`,
        sent7d: sql<number>`count(*) filter (where coalesce(${schema.emails.sendingAt}, ${schema.emails.createdAt}) >= ${week.toISOString()}::timestamptz)::int`,
        bounced: sql<number>`count(*) filter (where ${schema.emails.error} like '退信%')::int`,
      })
      .from(schema.emails)
      .where(sentWhere);
    const [replies] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.customers)
      .where(and(eq(schema.customers.userId, id), sql`${schema.customers.replyIntent} not in ('', '自动回复', '退订')`));
    const [drafts] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.emails)
      .where(and(eq(schema.emails.userId, id), eq(schema.emails.status, "draft")));
    const recent = await tx
      .select({ id: schema.emails.id, to: schema.emails.to, subject: schema.emails.subject, text: schema.emails.text, status: schema.emails.status, error: schema.emails.error, origin: schema.emails.origin, companyId: schema.emails.companyId, smtpId: schema.emails.smtpId, createdAt: schema.emails.createdAt, sendingAt: schema.emails.sendingAt, qualityScore: schema.emails.qualityScore })
      .from(schema.emails)
      .where(and(eq(schema.emails.userId, id), sql`${schema.emails.status} <> 'received'`))
      .orderBy(desc(schema.emails.createdAt))
      .limit(30);
    return { user, companies, boxes, campaigns, stats, replies: replies?.n ?? 0, drafts: drafts?.n ?? 0, recent };
  });
  if (!data) return Response.json({ error: "用户不存在" }, { status: 404 });
  const brandName = new Map(data.companies.map((c) => [c.id, c.name]));
  const boxEmail = new Map(data.boxes.map((b) => [b.id, b.email]));
  const sent = data.stats?.sent ?? 0;
  return Response.json({
    user: data.user,
    companies: data.companies.map((c) => ({ id: c.id, name: c.name, product: c.product, description: c.description, advantage: c.advantage, website: c.website, signature: c.signature, tone: c.tone, whatsapp: c.whatsapp })),
    mailboxes: data.boxes.map((b) => {
      let ids: string[] = [];
      try {
        ids = JSON.parse(b.companyIds) as string[];
      } catch {
        ids = [];
      }
      return { id: b.id, email: b.email, host: b.host, dailyLimit: b.dailyLimit, paused: b.paused, pauseReason: b.pauseReason, configured: Boolean(secretOf(b)), brands: ids.map((x) => brandName.get(x)).filter(Boolean) };
    }),
    campaigns: data.campaigns.map((c) => ({ ...c, brand: brandName.get(c.companyId) || "", countries: JSON.parse(c.countries || "[]") as string[], buyerTypes: JSON.parse(c.buyerTypes || "[]") as string[] })),
    stats: {
      sent,
      sent7d: data.stats?.sent7d ?? 0,
      bounced: data.stats?.bounced ?? 0,
      bounceThresholdPercent: mailSafetyConfig.bounceRate * 100,
      bounceRate: sent ? Math.round(((data.stats?.bounced ?? 0) / sent) * 1000) / 10 : null,
      replies: data.replies,
      drafts: data.drafts,
    },
    recent: data.recent.map((m) => ({ ...m, text: m.text.slice(0, 3000), brand: brandName.get(m.companyId) || "", from: boxEmail.get(m.smtpId) || "" })),
  });
});
