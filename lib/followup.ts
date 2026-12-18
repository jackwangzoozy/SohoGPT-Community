import type { completeChat } from "./ai";

// 旧扫描入口保留为空操作；即使调用，也不读客户、不调用模型、不写草稿。
export async function runFollowUps(_now?: Date, _complete?: typeof completeChat) { return 0; }

export const FOLLOWUP_DISABLED = "自动跟进已关闭，请员工手动写信。";
export type FollowUpMarker = { followUpN?: number; idempotencyKey?: string };
export function isAutomaticFollowUp(mail: FollowUpMarker) {
  return (mail.followUpN ?? 0) > 0 || mail.idempotencyKey?.startsWith("follow:") === true;
}
