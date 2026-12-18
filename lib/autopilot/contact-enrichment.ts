import { createHash } from "node:crypto";
import { emailPurpose, normalizeEmail } from "@/lib/email-kind";

export const CONTACT_CHAIN_VERSION = "0109-contact-v1";
export const CONTACT_RETRY_MS = 30 * 60_000;
export const CONTACT_MAX_ATTEMPTS = 3;

/** 采购入口已有明确用途；业务、客服、通用地址仍值得寻找采购联系人。 */
export function needsRecipientEnrichment(email: string): boolean {
  return !email.trim() || ["business", "general", "service", "excluded"].includes(emailPurpose(email).purpose);
}

export function contactLookupKey(lead: { email: string; contactName: string; website: string }) {
  return createHash("sha256").update([CONTACT_CHAIN_VERSION, normalizeEmail(lead.email), lead.contactName.trim().toLowerCase(), lead.website.trim().toLowerCase()].join("|")).digest("hex").slice(0, 24);
}

/** 启动了一步不等于全链完成；过期姓名/地址的完成记录不能让新收件人绕过流程。 */
export function completedPersonLookup(sources: { channel: string; evidence: string | Record<string, unknown> }[], lead: { email: string; contactName: string; website: string }) {
  const key = contactLookupKey(lead);
  return sources.some((s) => {
    if (s.channel !== "people_lookup") return false;
    try {
      const state = typeof s.evidence === "string" ? JSON.parse(s.evidence) : s.evidence;
      return Boolean(state && state.stage === "done" && state.version === CONTACT_CHAIN_VERSION && state.key === key);
    } catch { return false; }
  });
}

export type ContactAttempt = { key: string; outcome: "found" | "empty" | "error"; at: number; pending?: boolean };
/** 真正查无结果不重放；服务失败最多三次，冷却后重试。姓名或地址变化有独立机会。 */
export function contactAttemptAllowed(key: string, attempts: ContactAttempt[], now = Date.now()) {
  const mine = attempts.filter((a) => a.key === key).sort((a, b) => b.at - a.at);
  if (!mine.length) return true;
  return mine.length < CONTACT_MAX_ATTEMPTS && mine.every((a) => a.outcome === "error") && now - mine[0]!.at >= CONTACT_RETRY_MS;
}

/**
 * 按本任务的正式分和合格线分配有限的付费补全机会，不重新打分。
 *
 * 1129「找人优先」调整：原来要求 `score >= max(80, 阈值)`——因为那时补邮箱是「有 info@ 之后
 * 锦上添花，只有特别值的线索才配升级」。现在找人成了拿邮箱的第一条路：还按 80 分卡，
 * 大部分合格线索既买不到个人邮箱、又不会落到补邮箱（它们已经在找人车道上），等于白走一圈。
 * 所以把门槛降到任务自己的合格线（`qualified` 已经含着这条线），钱的闸门交给
 * `CONTACT_UPGRADE_DAILY_USD_CAP` 的每任务日预算，而不是压在线索分数上。
 */
export function paidContactUpgrade(qualified: boolean | null, score: number | null, threshold: number) {
  return qualified === true && score !== null && score >= threshold;
}

/**
 * 本地服务型买家：兽医/动物医院、训犬与行为矫正、寄养美容这类「卖服务、不进货」的机构。
 *
 * 补邮箱的前两档（b2bdata、bluesky）靠 LinkedIn 档案找人。这类机构三五个人、没有采购岗，
 * LinkedIn 上根本没有可用档案：2026-11-27 慢食碗任务里 b2bdata 14 次、bluesky 22 次运行，
 * 补到 0 个邮箱；同一批线索走 Tavily 正文 + Facebook 兜底反而有产出。
 * 两档都按人计费，等于每次都在为「查无此人」付启动费，所以这类线索直接跳过它们。
 *
 * 只认「服务」特征，不碰零售门店 —— 门店有老板、也可能有主页，不能一刀切。
 */
const LOCAL_SERVICE_BUYER = new RegExp(
  [
    // 中文没有词边界，按子串认
    "医院|诊所|兽医|动物医疗|训练|行为矫正|寄养|宠物美容|收容|救助站",
    // 英文必须带词边界：裸 "hospital" 会命中 hospitality（酒店业），裸 "boarding" 会命中 onboarding
    "\\bveterinar\\w*\\b",
    "\\banimal\\s+(?:hospital|clinic)\\b",
    "\\bvets?\\b",
    "\\bclinic\\b",
    "\\bhospital\\b",
    "\\btraining\\b",
    "\\bbehaviou?r\\b",
    "\\bgrooming\\b",
    "\\bboarding\\b",
    "\\bshelter\\b",
    "\\brescue\\b",
  ].join("|"),
  "i",
);

export function isLocalServiceBuyer(buyerType: string) {
  return LOCAL_SERVICE_BUYER.test(String(buyerType || ""));
}
