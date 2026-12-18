/**
 * AI 对话里的“帮我找邮箱”（0052）：给客户看板里还没有邮箱的公司联网查公开邮箱，查到的写回客户，并扣积分。
 *
 * 计费：每查到 1 家的邮箱扣 CHAT_EMAIL_CREDITS 积分（默认 2，约 ¥0.14）；没查到的不扣。
 * 只收对方自己域名下的邮箱（规则在 aiFindEmails 里），查不到就是查不到，不猜。
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { schema } from "@/lib/db";
import { tenant } from "@/lib/tenancy";
import { spendCredits } from "@/lib/billing";
import { aiFindEmails, aiFindEmailsDetailed } from "@/lib/actors/ai-discovery";
import { junkMailboxReason } from "@/lib/email-kind";
import type { EmailConfidence } from "@/lib/search/types";

export const chatEmailCredits = () => {
  const n = Number(process.env.CHAT_EMAIL_CREDITS);
  return Number.isInteger(n) && n >= 0 ? n : 2;
};

/** 一次最多查几家（联网查一批大约半分钟） */
export const EMAIL_LOOKUP_MAX = 10;

type Finder = typeof aiFindEmails;

export async function findEmailsForLeads(
  userId: string,
  opts: { leadIds?: string[]; limit?: number },
  deps: { find?: Finder; signal?: AbortSignal } = {},
) {
  const t = tenant(userId);
  const per = chatEmailCredits();
  const limit = Math.min(EMAIL_LOOKUP_MAX, Math.max(1, Math.floor(Number(opts.limit) || EMAIL_LOOKUP_MAX)));
  const ids = (opts.leadIds ?? []).filter(Boolean).slice(0, EMAIL_LOOKUP_MAX);
  const rows = ids.length
    ? await t.customers.list({ where: inArray(schema.customers.id, ids) })
    : await t.customers.list({ where: and(eq(schema.customers.email, ""))!, orderBy: desc(schema.customers.updatedAt), limit: 50 });
  const targets = rows.filter((r) => !r.email.trim() && r.website.trim()).slice(0, limit);
  const skippedNoSite = rows.filter((r) => !r.email.trim() && !r.website.trim()).length;
  if (!targets.length) {
    return { ok: false as const, error: skippedNoSite ? "这些公司都没有官网，没法查邮箱；先补官网或换一批公司" : "客户看板里没有“有官网、缺邮箱”的公司，不需要查" };
  }
  const me = await t.me();
  // 最坏情况全查到：先确认积分够，不够就少查几家
  if (per > 0 && (me?.credits ?? 0) < per) return { ok: false as const, error: `积分不足：查到 1 家邮箱扣 ${per} 积分，你还有 ${me?.credits ?? 0}。请先充值。` };
  const affordable = per > 0 ? Math.min(targets.length, Math.floor((me?.credits ?? 0) / per)) : targets.length;
  const batch = targets.slice(0, affordable);

  deps.signal?.throwIfAborted();
  const sites = batch.map((r) => ({ id: r.id, website: r.website, companyName: r.companyName }));
  const confidence: Record<string, EmailConfidence> = {};
  let found: Record<string, string[]> | null;
  if (deps.find) {
    // 测试注入：只给邮箱字符串
    found = await deps.find(sites);
  } else {
    const detailed = await aiFindEmailsDetailed(sites);
    found = detailed
      ? Object.fromEntries(Object.entries(detailed).map(([id, list]) => [id, list.map((e) => e.email)]))
      : null;
    for (const [id, list] of Object.entries(detailed ?? {})) if (list[0]) confidence[id] = list[0].confidence;
  }
  if (!found) return { ok: false as const, error: "查邮箱失败（Tavily 没有返回），请稍后再试（没有扣积分）" };

  const results: { leadId: string; company: string; email: string; website: string; phone: string }[] = [];
  for (const r of batch) {
    deps.signal?.throwIfAborted();
    const email = found[r.id]?.[0];
    if (!email) continue;
    // 对话里补邮箱也要过结构垃圾判定：这家返回的是社媒账号名或短链邮箱就不写，也不算这条的积分
    if (junkMailboxReason(email)) continue;
    if (per > 0 && !(await spendCredits(userId, per, `对话找邮箱：${r.companyName || r.website}`))) break;
    await t.customers.update(r.id, { email, emailConfidence: confidence[r.id] ?? "unverified", emailConfirmedAt: null, updatedAt: new Date() });
    results.push({ leadId: r.id, company: r.companyName, email, website: r.website, phone: r.phone || "" });
  }
  return {
    ok: true as const,
    data: {
      searched: batch.length,
      found: results.length,
      creditsCharged: results.length * per,
      perEmail: per,
      results,
      notFound: batch.filter((r) => !results.some((x) => x.leadId === r.id)).map((r) => r.companyName || r.website),
      skippedForCredits: targets.length - batch.length,
    },
  };
}
