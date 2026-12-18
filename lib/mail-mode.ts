/**
 * 测试环境的发信保护（只在服务器环境变量里设）：
 * - MAIL_SEND_MODE=off：一律不发，邮件留草稿并写明原因；
 * - MAIL_SEND_MODE=redirect 且 MAIL_REDIRECT_TO=测试邮箱：所有信改发到这个邮箱，标题前加原收件人。
 * 未设置或拼错时禁止外发。
 */
export function sendGuard(): { mode: "live" } | { mode: "off" } | { mode: "redirect"; to: string } {
  const mode = (process.env.MAIL_SEND_MODE || "").trim().toLowerCase();
  if (mode === "off") return { mode: "off" };
  if (mode === "redirect") {
    const to = (process.env.MAIL_REDIRECT_TO || "").trim();
    // 配错时宁可不发，也不要把测试信发给真客户
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) ? { mode: "redirect", to } : { mode: "off" };
  }
  if (mode === "live" && process.env.NODE_ENV === "production" && process.env.ALLOW_LIVE_MAIL === "1") return { mode: "live" };
  return { mode: "off" };
}
