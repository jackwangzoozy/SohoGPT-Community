import { summarizeUnwritten } from "./unwritten";
import { campaignMailStage, type WorkflowMail } from "../email-workflow";

type Job = { customerId: string; emailId: string; qualified: boolean | null; score: number | null; status: string; error?: string };
type Mail = { id: string; status: string; degraded: boolean } & WorkflowMail;
type Customer = { id: string; email: string; replyIntent: string };

/** 列表、详情、作战地图只调用这一处；失败占位不算写成的开发信。 */
export function campaignStats(jobs: Job[], mails: Mail[], customers: Customer[], held?: Set<string>) {
  const mailOf = new Map(mails.map(m => [m.id, m]));
  const customerOf = new Map(customers.map(c => [c.id, c]));
  const intent = (j: Job) => customerOf.get(j.customerId)?.replyIntent || "";
  const stages = jobs.map(j => campaignMailStage(j, mailOf.get(j.emailId), customerOf.get(j.customerId)?.email || ""));
  const pending = stages.filter(s => s === "pending").length;
  const queued = stages.filter(s => s === "queued").length;
  const sent = stages.filter(s => s === "sent").length;
  const problems = stages.filter(s => s === "problem").length;
  const unwritten = summarizeUnwritten(jobs.map(j => ({
    job: { ...j, generationFailed: mailOf.get(j.emailId)?.degraded === true && !mailOf.get(j.emailId)?.deletedAt, held: held?.has(j.customerId) === true },
    email: customerOf.get(j.customerId)?.email || "",
  })));
  return {
    leads: jobs.length,
    researched: jobs.filter(j => j.score != null || j.qualified != null).length,
    qualified: jobs.filter(j => j.qualified === true).length,
    pending, queued, sent, problems,
    filters: { "全部": jobs.length, "背调中": jobs.filter(j => j.qualified == null).length,
      "合格": jobs.filter(j => j.qualified === true).length, "不合格": jobs.filter(j => j.qualified === false).length,
      "未写信": unwritten.total, "问题邮件": problems, "已发送": sent, "已排队": queued },
    replied: jobs.filter(j => Boolean(intent(j)) && !["自动回复", "退订"].includes(intent(j))).length,
    interested: jobs.filter(j => ["询价", "要样品", "要目录", "感兴趣"].includes(intent(j))).length,
    unwritten,
  };
}
