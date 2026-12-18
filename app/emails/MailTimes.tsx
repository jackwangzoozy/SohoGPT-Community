import React from "react";
import { isDeliveryProblem, type DeliveryAudit } from "@/lib/email-workflow";

type Timeline = { deliveryIssue?: string; deliveryHistory?: DeliveryAudit[]; status: string; scheduledAt?: string | null; sendingAt?: string | null; createdAt: string };
const stamp = (value?: string | null) => value && Number.isFinite(Date.parse(value))
  ? <time dateTime={value}>{new Date(value).toLocaleString("zh-CN")}</time> : null;

export default function MailTimes(mail: Timeline) {
  const planned = mail.scheduledAt || mail.deliveryHistory?.findLast(entry=>entry.scheduledAt)?.scheduledAt;
  if (isDeliveryProblem(mail) || ["sent", "sending", "unknown"].includes(mail.status)) return <span className="flex flex-wrap gap-x-4 gap-y-0.5 tabular-nums">
    <span>计划时间：{stamp(planned) || "未设置"}</span>
    <span>实际发起发送时间：{stamp(mail.sendingAt) || "未记录"}</span>
  </span>;
  return <span className="tabular-nums">{mail.scheduledAt ? <>计划时间：{stamp(mail.scheduledAt)}</> : <>{mail.status === "received" ? "收录时间" : "创建时间"}：{stamp(mail.createdAt)}</>}</span>;
}
