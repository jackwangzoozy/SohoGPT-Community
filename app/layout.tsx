import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./globals.css";
import { THEME_INIT_SCRIPT } from "./components/theme-script";
import ShellGate from "./components/ShellGate";

// 本地字体：构建时不访问 Google Fonts（国内服务器/内网构建可用）
const geistSans = GeistSans;
const geistMono = GeistMono;

// 站点根地址：部署时用 NEXT_PUBLIC_SITE_URL 覆盖，本地默认 localhost

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

const SHARE_CTA = SITE_URL;

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "SohoGPT2.0 · AI 数字外贸部", template: "%s · SohoGPT2.0" },
  description: "SohoGPT2.0：帮工厂出海的 AI 外贸工作台——找客户、做背调、写开发信、发邮件、托管跟进，7×24 不下岗。",
  applicationName: "SohoGPT2.0",
  openGraph: {
    type: "website",
    siteName: "SohoGPT2.0",
    url: SHARE_CTA,
    title: "SohoGPT2.0 · AI 数字外贸部",
    description: "找客户、做背调、写开发信、托管发信的 AI 外贸工作台。",
    locale: "zh_CN",
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        {/* 首帧前确定深浅色，避免闪烁 */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className={`${geistSans.variable} ${geistMono.variable} antialiased`}>
        {/* 外壳提到根布局：侧栏只挂一次，切页不再卸载重建（登录/注册页由 ShellGate 放过） */}
        <ShellGate>{children}</ShellGate>
      </body>
    </html>
  );
}
