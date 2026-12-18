/** 常见邮箱的服务器地址：用户输入邮箱后自动填主机和端口。 */
export type MailPreset = { label: string; smtpHost: string; smtpPort: 465 | 587; imapHost: string; help: string };

const PRESETS: Record<string, MailPreset> = {
  "163.com": { label: "网易 163", smtpHost: "smtp.163.com", smtpPort: 465, imapHost: "imap.163.com", help: "163 网页版 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 服务 → 新增授权密码" },
  "126.com": { label: "网易 126", smtpHost: "smtp.126.com", smtpPort: 465, imapHost: "imap.126.com", help: "126 网页版 → 设置 → POP3/SMTP/IMAP → 开启服务 → 新增授权密码" },
  "yeah.net": { label: "网易 yeah", smtpHost: "smtp.yeah.net", smtpPort: 465, imapHost: "imap.yeah.net", help: "网页版 → 设置 → POP3/SMTP/IMAP → 开启服务 → 新增授权密码" },
  "qq.com": { label: "QQ 邮箱", smtpHost: "smtp.qq.com", smtpPort: 465, imapHost: "imap.qq.com", help: "QQ 邮箱网页版 → 设置 → 账号 → 开启 IMAP/SMTP 服务 → 生成授权码" },
  "foxmail.com": { label: "Foxmail", smtpHost: "smtp.qq.com", smtpPort: 465, imapHost: "imap.qq.com", help: "同 QQ 邮箱：设置 → 账号 → 开启 IMAP/SMTP → 生成授权码" },
  "gmail.com": { label: "Gmail", smtpHost: "smtp.gmail.com", smtpPort: 465, imapHost: "imap.gmail.com", help: "Google 账号开启两步验证 → 安全 → 应用专用密码，生成 16 位密码" },
  "outlook.com": { label: "Outlook", smtpHost: "smtp-mail.outlook.com", smtpPort: 587, imapHost: "outlook.office365.com", help: "微软账号 → 安全 → 应用密码（需先开两步验证）" },
  "hotmail.com": { label: "Hotmail", smtpHost: "smtp-mail.outlook.com", smtpPort: 587, imapHost: "outlook.office365.com", help: "微软账号 → 安全 → 应用密码（需先开两步验证）" },
};

/** 企业邮箱按 MX 才能确定，这里只认常见公共邮箱；认不出返回 null，让用户自己填。 */
export function mailPreset(email: string): MailPreset | null {
  const domain = (email || "").split("@")[1]?.trim().toLowerCase() || "";
  return PRESETS[domain] ?? null;
}
