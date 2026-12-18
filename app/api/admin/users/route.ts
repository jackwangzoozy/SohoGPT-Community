import { desc, sql } from "drizzle-orm";
import { isAdminEmail, requireAdmin } from "@/lib/admin";
import { asSystem, authed, schema } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 全部用户 + 积分、消耗、发信、充值汇总，以及顶部总览。 */
export const GET = authed(async ({ uid }) => {
  await requireAdmin(uid);
  const data = await asSystem(async (tx) => {
    const users = await tx
      .select({
        id: schema.users.id,
        email: schema.users.email,
        name: schema.users.name,
        company: schema.users.company,
        credits: schema.users.credits,
        tokensUsed: schema.users.tokensUsed,
        createdAt: schema.users.createdAt,
      })
      .from(schema.users)
      .orderBy(desc(schema.users.createdAt));
    const spent = await tx
      // 净消耗 = 扣费 − 退回（对话预扣退回、采集多扣退回），管理员扣减不算消耗
      .select({ userId: schema.transactions.userId, n: sql<number>`coalesce(sum(-${schema.transactions.delta}), 0)::int` })
      .from(schema.transactions)
      .where(sql`${schema.transactions.kind} in ('spend', 'refund')`)
      .groupBy(schema.transactions.userId);
    const sent = await tx
      .select({ userId: schema.emails.userId, n: sql<number>`count(*)::int` })
      .from(schema.emails)
      .where(sql`${schema.emails.status} = 'sent'`)
      .groupBy(schema.emails.userId);
    const paid = await tx
      .select({ userId: schema.orders.userId, cents: sql<number>`coalesce(sum(${schema.orders.priceCents}), 0)::int` })
      .from(schema.orders)
      .where(sql`${schema.orders.status} = 'paid'`)
      .groupBy(schema.orders.userId);
    const brands = await tx.select({ userId: schema.companies.userId, name: schema.companies.name }).from(schema.companies);
    const boxes = await tx.select({ userId: schema.smtpAccounts.userId, email: schema.smtpAccounts.email }).from(schema.smtpAccounts);
    return { users, spent, sent, paid, brands, boxes };
  });
  const by = (rows: { userId: string; n?: number; cents?: number }[], key: "n" | "cents") => new Map(rows.map((r) => [r.userId, Number(r[key] ?? 0)]));
  const spent = by(data.spent, "n");
  const sent = by(data.sent, "n");
  const paid = by(data.paid, "cents");
  const users = data.users.map((u) => ({
    ...u,
    admin: isAdminEmail(u.email),
    creditsSpent: spent.get(u.id) ?? 0,
    emailsSent: sent.get(u.id) ?? 0,
    paidCents: paid.get(u.id) ?? 0,
    brands: data.brands.filter((b) => b.userId === u.id).map((b) => b.name),
    mailboxes: data.boxes.filter((b) => b.userId === u.id).map((b) => b.email),
  }));
  const since = Date.now() - 7 * 24 * 3600 * 1000;
  const overview = {
    users: users.length,
    newThisWeek: users.filter((u) => new Date(u.createdAt).getTime() >= since).length,
    creditsOutstanding: users.reduce((n, u) => n + u.credits, 0),
    creditsSpent: users.reduce((n, u) => n + u.creditsSpent, 0),
    emailsSent: users.reduce((n, u) => n + u.emailsSent, 0),
    revenueCents: users.reduce((n, u) => n + u.paidCents, 0),
  };
  return Response.json({ overview, users });
});
