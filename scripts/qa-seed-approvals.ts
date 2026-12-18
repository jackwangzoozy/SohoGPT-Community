/**
 * 给“待确认”页做线上验收用的隔离测试数据（0035）。不调模型、不采集、不发信。
 *
 *   QA_USER_EMAIL=你的测试账号 npx tsx scripts/qa-seed-approvals.ts           # 建数据
 *   QA_USER_EMAIL=你的测试账号 npx tsx scripts/qa-seed-approvals.ts --cleanup # 验收完删掉
 *
 * 建出来的东西：
 * - 一个单独的品牌「QA测试品牌（0035）」，不动你已有的公司资料；
 * - 一个“已停止”的托管任务（标题含 QA测试），停止状态不能继续，所以不会去找真实客户、不会扣积分；
 * - 3 条线索和 3 封待确认的信，收件人都是 @douhe-qa.example。
 *   .example 是保留的演示域名：发信代码对它直接拒发，信也没绑发信邮箱，
 *   所以就算点了“通过”、发信队列跑到它，也只会变成“未能发送”，不会有任何邮件发出去。
 * 只打印行数和 id，不打印任何密钥或授权码。
 */
import { and, eq, inArray, like } from "drizzle-orm";
import { schema } from "../lib/db";
import { asSystem, tenant } from "../lib/tenancy";

const MARK = "QA-0035";
const DOMAIN = "douhe-qa.example";

async function main() {
  const email = (process.env.QA_USER_EMAIL || "").trim().toLowerCase();
  if (!email) throw new Error("请设置 QA_USER_EMAIL（用来验收的账号邮箱）");
  const [user] = await asSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email)).limit(1));
  if (!user) throw new Error("找不到这个账号");
  const t = tenant(user.id);

  if (process.argv.includes("--cleanup")) {
    const camps = await t.campaigns.list({ where: eq(schema.campaigns.keywords, MARK) });
    const ids = camps.map((c) => c.id);
    const jobs = ids.length ? await t.campaignJobs.list({ where: inArray(schema.campaignJobs.campaignId, ids) }) : [];
    const mailIds = jobs.map((j) => j.emailId).filter(Boolean);
    const n = {
      emails: mailIds.length ? await t.emails.removeWhere(inArray(schema.emails.id, mailIds)) : 0,
      jobs: ids.length ? await t.campaignJobs.removeWhere(inArray(schema.campaignJobs.campaignId, ids)) : 0,
      events: ids.length ? await t.campaignEvents.removeWhere(inArray(schema.campaignEvents.campaignId, ids)) : 0,
      campaigns: ids.length ? await t.campaigns.removeWhere(inArray(schema.campaigns.id, ids)) : 0,
      customers: await t.customers.removeWhere(like(schema.customers.email, `%@${DOMAIN}`)),
      companies: await t.companies.removeWhere(and(eq(schema.companies.name, `QA测试品牌（0035）`))!),
    };
    console.log("已清理", JSON.stringify(n));
    return;
  }

  if ((await t.campaigns.list({ where: eq(schema.campaigns.keywords, MARK) })).length) {
    throw new Error("这个账号里已经有 QA 测试任务了，先 --cleanup 再建");
  }
  const companyId = crypto.randomUUID();
  await t.companies.insert({ id: companyId, name: "QA测试品牌（0035）", product: "bed linens, duvet inserts, pillows", advantage: "", description: "QA test brand, not a real company", website: "", signature: "", createdAt: new Date() });
  const campaignId = crypto.randomUUID();
  await t.campaigns.insert({
    id: campaignId, status: "done", pauseReason: "stopped", countries: JSON.stringify(["QA测试"]), buyerTypes: JSON.stringify(["隔离数据"]),
    keywords: MARK, excluded: "", budgetMode: "fixed_credits", budgetValue: 0, capCredits: 0, pace: "balanced", automation: "draft_only",
    smtpId: "", smtpIds: "[]", dailyCap: 0, createdAt: new Date(), companyId, excludeDomains: "[]", autonomy: "draft", channels: "[]",
  });
  const sign = "Sales Team\nQA测试品牌（0035）";
  const rows = [
    { key: "approve", company: "QA Approve Buyer", subject: "Bedding options for your hotel range", text: `This is an isolated QA letter for the approve path.\n\nWould you like a product list for your hotel range?\n\n${sign}` },
    { key: "edit", company: "QA Edit Buyer", subject: "Linen supply for your stores", text: `This is an isolated QA letter for the edit path.\n\nShall I send our linen catalogue?\n\n${sign}` },
    { key: "return", company: "QA Return Buyer", subject: "Home textiles for your shops", text: `This is an isolated QA letter for the return path.\n\nCould we share a few samples?\n\n${sign}` },
  ];
  const out: Record<string, string> = {};
  for (const r of rows) {
    const customerId = crypto.randomUUID();
    const mailId = crypto.randomUUID();
    const to = `qa-${r.key}@${DOMAIN}`;
    await t.customers.insert({ id: customerId, companyName: r.company, email: to, country: "Saudi Arabia", notes: `[${MARK}] 隔离测试线索`, stage: "新线索", updatedAt: new Date() });
    await t.emails.insert({ id: mailId, smtpId: "", to, subject: r.subject, subjects: JSON.stringify([r.subject]), text: r.text, status: "draft", createdAt: new Date(), companyId, campaignId, origin: "autopilot" });
    await t.campaignJobs.insert({ id: crypto.randomUUID(), campaignId, customerId, status: "drafted", emailId: mailId, qualified: true, score: 85, reason: "QA 隔离数据", createdAt: new Date() });
    out[r.key] = mailId;
  }
  console.log(`已建好：任务 ${campaignId}`);
  console.log(`待确认 3 封：通过 ${out.approve} / 编辑 ${out.edit} / 退回 ${out.return}`);
}

main().then(() => process.exit(0), (e) => { console.error((e as Error).message); process.exit(1); });
