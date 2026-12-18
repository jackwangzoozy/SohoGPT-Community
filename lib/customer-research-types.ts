export const CUSTOMER_RESEARCH_MODE = "website_apify";
/**
 * 名录模式：客户只有公司名/邮箱/国家这类名单资料、没有官网时用。
 *
 * 不打分门槛（threshold=0），也不再抓官网或调 Apify —— 抓了也多半是 403／纯 JS 空壳，
 * 白花一轮钱还把每个客户拖成分钟级。硬排除仍然生效：竞争对手、禁止联系、重复、缺邮箱、
 * 邮箱无效一律拦住，草稿仍然只进待确认，不会自动发。
 */
export const CUSTOMER_DIRECTORY_MODE = "directory";
/** 自动选择：有官网按官网核实，没官网直接走名录模式。批量任务的默认值。 */
export const CUSTOMER_AUTO_MODE = "auto";
export type CustomerResearchMode = typeof CUSTOMER_RESEARCH_MODE | typeof CUSTOMER_DIRECTORY_MODE | typeof CUSTOMER_AUTO_MODE;
export const CUSTOMER_RESEARCH_MODES: readonly CustomerResearchMode[] = [CUSTOMER_AUTO_MODE, CUSTOMER_RESEARCH_MODE, CUSTOMER_DIRECTORY_MODE];
export const isCustomerResearchMode = (v: unknown): v is CustomerResearchMode =>
  typeof v === "string" && (CUSTOMER_RESEARCH_MODES as readonly string[]).includes(v);
export const CUSTOMER_RESEARCH_MODE_LABEL: Record<CustomerResearchMode, string> = {
  [CUSTOMER_AUTO_MODE]: "自动：有官网才核实，没官网直接写",
  [CUSTOMER_RESEARCH_MODE]: "官网优先，Apify 公司名补查",
  [CUSTOMER_DIRECTORY_MODE]: "名录模式：不抓官网、不调 Apify",
};
export const CUSTOMER_RESEARCH_CAP_USD = 1;
export const CUSTOMER_RESEARCH_SEARCHES = 2;
export type ResearchOutcome = "processing" | "verified" | "drafted" | "not_target" | "needs_review" | "no_evidence" | "failed";
export type ResearchStep = { at: string; action: string; result: string; url?: string };
export type CustomerResearchReport = {
  outcome: ResearchOutcome; reason: string; sources: { url: string; title: string }[];
  steps: ResearchStep[]; reservedUsd: number; capUsd: number; actorRunIds: string[]; checkedAt: string; opportunity?: string;
};
export function researchOutcomeLabel(outcome: ResearchOutcome) {
  return { processing: "处理中", verified: "已核实经营资料", drafted: "已背调并起草", not_target: "不适合开发", needs_review: "需要核对", no_evidence: "未找到可靠资料", failed: "处理失败" }[outcome];
}
