"use client";

/**
 * 主流企业邮箱 SMTP/IMAP 开通指南。
 *
 * 放在「发信邮箱（SMTP）」表单上方：绝大多数人卡在「授权码去哪拿、服务器填什么」，
 * 这两行把服务商、端口和获取方式一次说清，比让人去搜文档省事。
 */

type Provider = {
  name: string;
  /** 开通方式（怎么拿到授权码 / 要开哪个开关） */
  how: string;
  smtp: string;
  imap: string;
};

const PROVIDERS: Provider[] = [
  {
    name: "腾讯企业邮箱 / 企业微信邮箱",
    how: "管理后台网页版邮箱开启 IMAP/SMTP，并生成客户端专用密码。",
    smtp: "smtp.exmail.qq.com · 465 SSL 或 587 STARTTLS",
    imap: "imap.exmail.qq.com · 993 SSL",
  },
  {
    name: "阿里企业邮箱",
    how: "在邮箱网页版设置中开启客户端收发信，使用邮箱密码或客户端授权码。",
    smtp: "smtp.qiye.aliyun.com · 465 / 587",
    imap: "imap.qiye.aliyun.com · 993",
  },
  {
    name: "网易企业邮箱",
    how: "在网页邮箱设置中开启 IMAP/SMTP 服务，优先使用客户端授权码。",
    smtp: "smtp.qiye.163.com · 465 / 587",
    imap: "imap.qiye.163.com · 993",
  },
  {
    name: "Microsoft 365 / Outlook 企业邮箱",
    how: "管理员需允许 IMAP 且已认证 SMTP，开启 MFA 时需使用应用密码。",
    smtp: "smtp.office365.com · 587 STARTTLS",
    imap: "outlook.office365.com · 993",
  },
  {
    name: "Google Workspace",
    how: "Gmail 设置中启用 IMAP；开启两步验证时需创建应用专用密码。",
    smtp: "smtp.gmail.com · 465 / 587",
    imap: "imap.gmail.com · 993",
  },
  {
    name: "Zoho Mail 企业邮箱",
    how: "在邮箱设置中启用 IMAP；并创建应用专用密码。",
    smtp: "smtp.zoho.com · 465 / 587",
    imap: "imap.zoho.com · 993",
  },
];

export default function MailGuide() {
  return (
    <section className="rounded-xl border border-[#e6e3db] bg-[#fbfaf7] p-4">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h2 className="text-[13px] font-semibold text-neutral-900">主流企业邮箱 SMTP/IMAP 开通指南</h2>
        <p className="text-[11.5px] text-neutral-500">先在邮箱后台开启客户端收信/发信服务，再使用服务商给出的授权码。开启 SPF、DKIM、DMARC 可提升送达率。</p>
      </div>
      <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
        {PROVIDERS.map((p) => (
          <div key={p.name} className="rounded-lg border border-[#e9e6de] bg-white px-3 py-2.5">
            <p className="text-[12.5px] font-semibold text-neutral-900">{p.name}</p>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-neutral-500">{p.how}</p>
            <dl className="mt-1.5 space-y-0.5 text-[11.5px] leading-relaxed">
              <div className="flex gap-1.5">
                <dt className="w-9 shrink-0 font-medium text-neutral-400">SMTP</dt>
                <dd className="min-w-0 break-words text-neutral-700">{p.smtp}</dd>
              </div>
              <div className="flex gap-1.5">
                <dt className="w-9 shrink-0 font-medium text-neutral-400">IMAP</dt>
                <dd className="min-w-0 break-words text-neutral-700">{p.imap}</dd>
              </div>
            </dl>
          </div>
        ))}
      </div>
    </section>
  );
}
