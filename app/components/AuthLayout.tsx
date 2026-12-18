import type { ReactNode } from "react";
import { Bot, Globe2, MailCheck, ShieldCheck } from "lucide-react";
import { Logo } from "./Logo";

const POINTS = [
  { icon: Bot, title: "7×24 自动获客", desc: "AI 按渠道找买家、做背调，不下班、不离职" },
  { icon: Globe2, title: "多语言开发信", desc: "读取你的公司资料写信，缺的信息用占位，不编造" },
  { icon: MailCheck, title: "跟进不断线", desc: "发信、退信、回信、阶段推进，一条时间线看完" },
  { icon: ShieldCheck, title: "数据归你", desc: "每个账号的客户与线索相互隔离，可随时导出" },
];

/**
 * 登录/注册：左侧浅色品牌区（雾白），右侧表单。
 * 窄屏只保留表单和标志。
 */
export default function AuthLayout({ title, subtitle, children, footer }: { title: string; subtitle: string; children: ReactNode; footer: ReactNode }) {
  return (
    <main className="grid min-h-dvh bg-background lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <section className="relative hidden border-r border-[var(--border)] bg-sidebar px-14 py-10 lg:flex lg:flex-col">
        <div className="relative">
          <Logo size={56} wordmarkSize={18} />
        </div>
        <div className="relative my-auto max-w-md py-12">
          <p className="text-xs font-medium tracking-[0.22em] text-neutral-500">AI 数字外贸部 · 工厂出海</p>
          <h2 className="mt-5 text-[40px] leading-[1.15] font-semibold tracking-[-0.03em] text-neutral-900">
            把外贸部
            <br />
            交给不下岗的 AI
          </h2>
          <p className="mt-6 text-[15px] leading-relaxed text-neutral-600">基于 AI Agent 的 B2B 获客工作台：找客户、做背调、写开发信、发邮件、托管跟进，在一个地方完成。</p>
          <ul className="mt-10 divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {POINTS.map(({ icon: Icon, title: t, desc }) => (
              <li key={t} className="flex gap-3.5 py-4">
                <Icon className="mt-0.5 size-[18px] shrink-0 text-neutral-900" strokeWidth={1.75} aria-hidden />
                <span>
                  <span className="block text-sm font-medium text-neutral-900">{t}</span>
                  <span className="mt-0.5 block text-[13px] text-neutral-500">{desc}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
        <p className="relative text-xs text-neutral-500">SohoGPT2.0 · 赋能工厂出海</p>
      </section>

      <section className="relative flex items-center justify-center p-6">
        <div className="relative w-full max-w-sm">
          <div className="mb-8 flex justify-center lg:hidden">
            <Logo />
          </div>
          <h1 className="text-2xl font-semibold tracking-[-0.02em] text-neutral-900">{title}</h1>
          <p className="mt-1.5 text-sm text-neutral-500">{subtitle}</p>
          <div className="mt-7 rounded-2xl bg-surface p-6 shadow-[0_0_0_1px_var(--border),0_12px_32px_-16px_rgba(10,15,28,0.14)]">{children}</div>
          <p className="mt-5 text-center text-sm text-neutral-500">{footer}</p>
        </div>
      </section>
    </main>
  );
}
