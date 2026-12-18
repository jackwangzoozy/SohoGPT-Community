/**
 * 补邮箱「降级」的公共文案（0050）。
 *
 * 为什么单独一个文件：写事件的是 lib/autopilot/tick.ts，拼详情接口的是 lib/autopilot/dashboard.ts，
 * 两处都要同一套说法。放在 tick 里会让 dashboard 反向依赖那个大模块，放在这里谁都不欠谁。
 *
 * 键名 = campaigns.email_degrade_reason 的取值。空串表示没降级。
 */
export const EMAIL_DEGRADE_TEXT: Record<string, string> = {
  /** 1129：补邮箱只剩 Tavily，额度用尽就是这一档问不到新地址 */
  email_quota: "Tavily 额度已用尽，补邮箱暂时问不到新地址；已有线索仍会翻官网公开邮箱，新补到的邮箱需要人工确认后才能发送",
  /** 历史值：Hunter 时代写进库的降级码，只为老任务还能显示一句正确的话 */
  hunter_quota: "补邮箱曾因 Hunter 额度用尽而降级（Hunter 已于 2026-11-29 停用），新补到的邮箱需要人工确认后才能发送",
};

/** 取降级文案，认不出原因码时给一句通用说明，不要空白 */
export function degradeText(code: string): string {
  if (!code) return "";
  return EMAIL_DEGRADE_TEXT[code] || "补邮箱已降级到网页兜底，产出的邮箱需要人工确认";
}
