import { and, eq, inArray, lt, lte, ne, or } from "drizzle-orm";
import { schema } from "@/lib/db";
import { batchMemberExclusion } from "@/lib/tavily-batch";
import { betterEmail, rankEmails } from "@/lib/email-kind";
import { sameCountry, resolveChannelMix } from "@/lib/markets";
import type { Tenant } from "@/lib/tenancy";
import { robotsStoreFor, websiteContactPage } from "@/lib/actors/self-crawl";
import { needsRecipientEnrichment } from "./contact-enrichment";
import { publicWebsite } from "./prospect";
import { domainExcluded, jsonStringList } from "./budget";

/**
 * 海关补域名（12 步链路第 4 步）已搬到 `./customs-website`：调用点从「补邮箱车道」
 * 前移到「采集结果入库」（`lib/actors/runs.ts` 的 finalizeRun），因为那个文件引用本文件
 * 会经过 self-crawl 绕成一个环。这里只剩第 10 步：官网公开邮箱。
 */

/** 每次只补一小批。成功读取（包括空页）只查一次；网络故障十分钟后可重试一次。 */
export async function recoverWebsiteContacts(t: Tenant, c: typeof schema.campaigns.$inferSelect,
  units: { country: string; buyerType: string }[]) {
  if (process.env.SELF_CRAWL === "off") return;
  const contactUnits = units.filter(() => resolveChannelMix(c.channels).includes("contacts"));
  if (!contactUnits.length) return;
  const jobs = schema.campaignJobs;
  const leads = schema.customers;
  const now = new Date();
  // Task5：本品牌 Tavily 专用批次成员不抓网站联系人（免费抓取也不做，避免资料升级绕道）
  const eligible = and(eq(jobs.userId, c.userId), eq(jobs.campaignId, c.id), eq(jobs.qualified, true), eq(jobs.emailId, ""),
    inArray(jobs.status, ["need_contact", "no_email"]), or(eq(jobs.websiteContactAttempts, 0),
      and(lt(jobs.websiteContactAttempts, 2), lte(jobs.websiteContactNextAt, now))));
  const rows = await t.atomic((_, tx) => tx.select({ jobId: jobs.id, attempts: jobs.websiteContactAttempts, lead: leads })
    .from(jobs).innerJoin(leads, and(eq(leads.id, jobs.customerId), eq(leads.userId, jobs.userId)))
    .where(and(eligible, batchMemberExclusion(c.companyId), ne(leads.website, ""), eq(leads.stage, "新线索")))
    .orderBy(jobs.websiteContactAttempts, jobs.createdAt, jobs.id).limit(12));
  /**
   * 1129「找人优先」：不再只看「完全没邮箱」。
   *
   * 以前这里写死 `email = ''`——结果是找人一旦把某条线索的邮箱填上（哪怕是买来一个没用的
   * 公共信箱），这一步就永远不会再碰它，免费的抓取等于死了。现在按「缺不缺一个能写信的
   * 收件人」判：空的、公共信箱、部门信箱、客服信箱都要，纯个人样式的地址不再重复抓
   * （把一个人的名字换成另一个公共信箱是负收益）。
   * 取 12 条再筛到 6 条，避免整批都是个人信箱时空跑一趟。
   */
  const pending = rows.filter((r) => needsRecipientEnrichment(r.lead.email)).slice(0, 6);
  if (!pending.length) return;
  const excluded = [...jsonStringList(c.excludeDomains), ...jsonStringList(c.excluded)];
  const robots = robotsStoreFor(c.userId);
  /**
   * 1129：Hunter 的「库里有没有这个域名的邮箱」免费预检已下线。
   *
   * 那个预检本来是省钱用的（Hunter 回 0 条就跳过整趟抓取），但它本身就是一次 Hunter 调用，
   * 而且抓取走的是自建爬虫（不按次计费）。弃用 Hunter 后这里一律照抓，抓不到就按 10 分钟冷却再试。
   */
  await Promise.all(pending.map(async ({ jobId, attempts, lead }) => {
    const url = publicWebsite(lead.website);
    const unit = contactUnits.find((u) => sameCountry(u.country, lead.country));
    const allowed = url && unit && !domainExcluded(url, "", excluded);
    const nextAt = new Date(now.getTime() + 10 * 60_000);
    const claimed = await t.campaignJobs.updateWhere(and(eligible, eq(jobs.id, jobId), eq(jobs.websiteContactAttempts, attempts))!,
      { websiteContactAttempts: attempts + 1, websiteContactNextAt: allowed ? nextAt : null });
    if (!claimed || !allowed) return;
    const result = await websiteContactPage(url, robots);
    if (result.retry && attempts === 0) return;
    await t.atomic(async (s) => {
      await s.campaignJobs.update(jobId, { websiteContactNextAt: null });
      const emails = rankEmails(result.emails);
      if (!emails.length) return;
      const best = emails[0]!;
      const current = String(lead.email || "").trim();
      /**
       * 1129：只换更好的。空邮箱照写；已有公共/部门信箱时，只有用途更靠前（采购 > 业务 > 通用）
       * 的地址才覆盖；已验证过的地址一律不动——抓来的只能是 public_found，不该把核验结论盖掉。
       */
      const canWrite = !current || (needsRecipientEnrichment(current) && lead.emailConfidence !== "verified" && betterEmail(best, current));
      if (!canWrite) return;
      const updated = await s.customers.updateWhere(and(eq(leads.id, lead.id), eq(leads.email, lead.email), eq(leads.website, lead.website), eq(leads.stage, "新线索"))!,
        { email: best, emailConfidence: "public_found", emailProvider: "website", emailConfirmedAt: null, altEmails: JSON.stringify(rankEmails([...emails.slice(1), ...jsonStringList(lead.altEmails), current].filter(Boolean)).filter((e) => e && e !== best)), updatedAt: new Date() });
      if (updated) await s.leadSources.insert({
        id: crypto.randomUUID(), customerId: lead.id, runId: "website-contact-" + jobId, actorId: "self/website-crawler",
        channel: "contacts", sourceUrl: result.url, evidence: JSON.stringify({ emails, via: "官网公开邮箱", replaced: current || undefined }),
        fields: JSON.stringify(["email"]), confidence: "high", tags: JSON.stringify([current ? "官网补邮箱（升级）" : "官网补邮箱"]), createdAt: new Date(),
      });
    });
  }));
}
