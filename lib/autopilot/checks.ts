import { estimatePlan, marketUnitChecks, resolveAutonomy, spendableCredits, type Autonomy, type BudgetMode, type Pace } from "./budget";

export type MailboxRef = { id: string; email: string; configured: boolean; dailyLimit: number };

export type PreflightInput = {
  countries: string[];
  buyerTypes: string[];
  mode: BudgetMode;
  balance: number;
  reserveCredits: number;
  capCredits: number;
  goalQualifiedLeads: number;
  creditsSpent: number;
  pace: Pace;
  autonomy: Autonomy;
  smtpId: string;
  mailboxes: MailboxRef[];
  brandError?: string;
  companies: { id: string; name: string; product: string }[];
  leadCount: number;
  apifyConfigured: boolean;
  companySearchConfigured?: boolean;
  dailyCapCredits: number;
  dailyCapPerMailbox: number;
};

export type Check = {
  code: string;
  level: "block" | "warn";
  message: string;
};

/** 阻塞项让 ready=false；警告只说明能力下降，不阻止对已有线索启动。 */
export function buildChecks(input: PreflightInput) {
  const countries = input.countries.map((s) => s.trim()).filter(Boolean).slice(0, 12);
  const buyerTypes = input.buyerTypes.map((s) => s.trim()).filter(Boolean).slice(0, 8);
  const mailbox = input.mailboxes.find((m) => m.id === input.smtpId);
  const mailboxReady = Boolean(mailbox?.configured);
  const canDiscover = input.apifyConfigured || input.companySearchConfigured;
  const spendable = spendableCredits({
    mode: input.mode,
    balance: input.balance,
    reserveCredits: input.reserveCredits,
    capCredits: input.capCredits,
    creditsSpent: input.creditsSpent,
  });
  const unitResult = marketUnitChecks({
    countries,
    buyerTypes,
    hasCompany: input.companies.length > 0,
    autonomy: input.autonomy,
    mailboxReady: input.autonomy !== "send" || mailboxReady,
    spendable,
    apifyConfigured: Boolean(canDiscover),
  });

  const checks: Check[] = [];
  const block = (code: string, message: string) => checks.push({ code, level: "block", message });
  const warn = (code: string, message: string) => checks.push({ code, level: "warn", message });

  if (!countries.length) block("countries", "至少选择 1 个目标国家");
  if (!buyerTypes.length) block("buyers", "至少选择 1 个买家类型");
  if (countries.length * buyerTypes.length > 48) block("units", "国家 × 客户类型的组合不能超过 48 个，请少选几个");
  if (input.brandError) block("company", input.brandError);
  else if (!input.companies.length) block("company", "未配置公司资料");
  if (spendable < 1) block("balance", "余额不足，至少需要 1 积分才能写一封信");
  if (input.autonomy === "send" && !input.smtpId) block("mailbox", "全托管未选择发信邮箱");
  if (input.autonomy === "send" && input.smtpId && !mailbox) block("mailbox", "选择的发信邮箱不存在");
  if (input.autonomy === "send" && mailbox && !mailbox.configured) block("mailbox_secret", `发信授权码未配置：${mailbox.email}`);
  if (!canDiscover && input.leadCount === 0) block("leads", "没有可写信的线索，也未配置 Exa 或 APIFY_TOKEN，无法拓客");
  if (!canDiscover && input.leadCount > 0) warn("apify", "未配置 Exa 或 APIFY_TOKEN，只能处理已有线索");
  if (canDiscover && input.leadCount === 0) warn("leads", "当前没有线索，启动后会按市场单元自动拓客");
  if (input.mode === "fixed" && input.balance < input.capCredits) warn("budget", `当前余额 ${input.balance} 低于预算 ${input.capCredits}，用完余额即停`);

  const units = unitResult.checks.map((u) => ({
    ...u,
    canRun: checks.every((c) => c.level !== "block"),
    missing: checks.filter((c) => c.level === "block").map((c) => c.message),
  }));
  const estimate = estimatePlan({
    units: Math.min(48, countries.length * buyerTypes.length),
    mode: input.mode,
    balance: input.balance,
    reserveCredits: input.reserveCredits,
    capCredits: input.capCredits,
    goalQualifiedLeads: input.goalQualifiedLeads,
    creditsSpent: input.creditsSpent,
    pace: input.pace,
    autonomy: input.autonomy,
    dailyCapCredits: input.dailyCapCredits,
    dailyCapPerMailbox: input.dailyCapPerMailbox,
  });

  return {
    companies: input.companies,
    mailboxes: input.mailboxes,
    estimate,
    checks,
    units,
    warnings: checks.filter((c) => c.level === "warn").map((c) => c.message),
    blocks: checks.filter((c) => c.level === "block").map((c) => c.message),
    ready: checks.every((c) => c.level !== "block"),
    suggestedMailboxId: input.mailboxes.length === 1 ? input.mailboxes[0]!.id : "",
  };
}

export function autonomyFrom(automation: string | null | undefined, autonomy?: string | null) {
  return resolveAutonomy({ autonomy, automation });
}
