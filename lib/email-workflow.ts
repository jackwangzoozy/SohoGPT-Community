export type DeliveryAudit = {
  action: string; at: string; note: string; status: string; issue: string; error: string;
  scheduledAt: string | null; sendingAt: string | null; messageId: string;
};
export type WorkflowMail = {
  status: string; degraded?: boolean; deliveryIssue?: string; deletedAt?: Date | string | null;
  error?: string; deliveryRevision?: number; deliveryHistory?: DeliveryAudit[];
  scheduledAt?: Date | string | null; sendingAt?: Date | string | null; messageId?: string;
};
export function deliveryIssueOf(mail: WorkflowMail) {
  return mail.deliveryIssue || (mail.status === "unknown" ? "unknown" : mail.status === "blocked" ? "blocked" : "");
}
export const isDeliveryProblem = (mail: WorkflowMail) => Boolean(deliveryIssueOf(mail));
export const isPendingApproval = (mail: WorkflowMail) => mail.status === "draft" && !mail.degraded && !mail.deletedAt && !isDeliveryProblem(mail);
export function mailFolders<T extends WorkflowMail>(mails: T[]) {
  const visible = mails.filter(m => !m.deletedAt);
  return {
    drafts: visible.filter(m => m.status === "draft" || isDeliveryProblem(m)),
    sent: visible.filter(m => ["sent", "sending"].includes(m.status) && !isDeliveryProblem(m)),
    inbox: visible.filter(m => m.status === "received"),
    tasks: visible.filter(m => (m.status === "queued" || m.status === "cancelled") && !isDeliveryProblem(m)),
  };
}
export function auditDelivery(mail: WorkflowMail, action: string, note: string): DeliveryAudit[] {
  const iso = (date?: Date | string | null) => date ? new Date(date).toISOString() : null;
  return [...(mail.deliveryHistory || []), { action, at: new Date().toISOString(), note, status: mail.status,
    issue: deliveryIssueOf(mail), error: mail.error || "", scheduledAt: iso(mail.scheduledAt), sendingAt: iso(mail.sendingAt), messageId: mail.messageId || "" }];
}
export function deliveryProblemPatch(mail: WorkflowMail, issue: "blocked" | "unknown" | "failed", reason: string) {
  return { status: "draft", deliveryIssue: issue, deliveryRevision: (mail.deliveryRevision || 0) + 1,
    deliveryHistory: auditDelivery(mail, "problem", reason), scheduledAt: null, manualApprovedAt: null,
    error: reason.slice(0, 1000) };
}
export type CampaignMailStage = "problem" | "pending" | "queued" | "sent" | "deleted" | "none";
export function campaignMailStage(job: { qualified: boolean | null; status: string; error?: string }, mail: WorkflowMail | undefined, email: string): CampaignMailStage {
  if (mail?.deletedAt) return "deleted";
  if (mail && (isDeliveryProblem(mail) || mail.degraded)) return "problem";
  if (mail?.status === "sent") return "sent";
  if (mail && ["queued", "sending"].includes(mail.status)) return "queued";
  if (job.qualified && (!email.trim() || ["generation_failed", "write_failed"].includes(job.status))) return "problem";
  if (mail && isPendingApproval(mail)) return "pending";
  return "none";
}
