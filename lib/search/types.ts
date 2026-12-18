/**
 * 搜索层的公共类型。
 *
 * 三个入口（searchCompanies / findEmails / searchWeb）都返回 SearchOutcome：
 * 里面既有结果，也有“谁给的、兜底有没有用上、每一步发生了什么”，
 * 页面和日志都能据此说清楚“这条线索是哪来的、可不可信”。
 */

/** 邮箱可信度。只有 verified 能直接进自动发信队列，其余需要人工确认。 */
export type EmailConfidence =
  /** 邮箱验证服务确认可投递（SMTP 可投递；当前链路已无验证服务，仅保留历史数据口径） */
  | "verified"
  /** 域名全收（accept-all），能发但投递结果不可判 */
  | "accept_all"
  /** 在公开网页上搜到的（Tavily），不保证能投递 */
  | "public_found"
  /** 按邮箱格式推测出来的，没被验证 */
  | "inferred"
  /** 来源不明或验证不通过 */
  | "unverified";

/**
 * 搜索供应商。1129：Hunter 全套已弃用，只剩 Exa（找公司）和 Tavily（补邮箱/通用搜索）。
 */
export type SearchProvider = "exa" | "tavily";

export type ProviderStatus = "ok" | "empty" | "error" | "not_configured";

/** 一次尝试的记录：主服务和兜底各一条 */
export type Attempt = {
  provider: SearchProvider | "";
  status: ProviderStatus;
  count: number;
  ms?: number;
  /** 只在 status=error 时有值，已经脱敏，不含密钥 */
  error?: string;
  /**
   * 失败的性质。`quota` 要单独标出来：界面不能把「额度用完了」显示成「服务异常，请稍后重试」——
   * 后者会让人一直重试，而重试到下个月才好。
   */
  kind?: string;
  /** 这次用的是哪个独立账户（多账户调度时用来解释「为什么换了一家」）；环境变量兜底时为空 */
  account?: string;
};

export type SearchOutcome<T> = {
  items: T[];
  /** 真正给出结果的服务；空结果时为 "" */
  provider: SearchProvider | "";
  /** 主服务没给结果、用了兜底 */
  fallback: boolean;
  attempts: Attempt[];
  /** 主服务和兜底都异常时给用户看的中文；单纯“确实没有”时为空 */
  error?: string;
};

/** 公司结果：来自 Exa 公司库（category:company） */
export type CompanyResult = {
  name: string;
  website: string;
  domain: string;
  city: string;
  country: string;
  /** 原始英文简介（Exa 抓的公司库描述）；要中文短句由调用方再压缩 */
  description: string;
  workforce?: number;
  provider: SearchProvider;
  /** 这条结果出自哪个页面（Exa 返回的 url） */
  sourceUrl: string;
};

/** 人（决策者）结果：历史数据口径；当前找人由托管第 7–9 步的 Apify actor 产出 */
export type ContactResult = {
  name: string;
  /** 职位/头衔，尽量解析出来，解析不到给空串 */
  title: string;
  company: string;
  /** 个人主页（通常是 LinkedIn） */
  linkedinUrl: string;
  /** 用来判断“这人真的在这家公司”的原文摘录 */
  headline: string;
  provider: SearchProvider;
  sourceUrl: string;
  email?: EmailResult;
};

export type EmailResult = {
  email: string;
  confidence: EmailConfidence;
  provider: SearchProvider;
  /** 出处：Tavily 命中的网页 / 自建爬虫抓到的页面 */
  sourceUrl: string;
  /** 0–100 置信度（来源自带时才有） */
  score?: number;
};

/** 通用网页搜索结果：来自 Tavily（主）或 Exa（兜底） */
export type WebResult = {
  title: string;
  url: string;
  content: string;
  score?: number;
  provider: SearchProvider;
};

/** 哪些邮箱可信度允许直接自动排队发信 */
export const AUTO_SEND_CONFIDENCE: EmailConfidence[] = ["verified"];

export function emailConfidenceLabel(c: EmailConfidence | ""): string {
  switch (c) {
    case "verified":
      return "已验证可投递";
    case "accept_all":
      return "域名全收（有风险）";
    case "public_found":
      return "网页公开搜到（未验证）";
    case "inferred":
      return "按格式推测（未验证）";
    case "unverified":
      return "未验证";
    default:
      return "";
  }
}
