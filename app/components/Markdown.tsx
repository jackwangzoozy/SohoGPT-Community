"use client";

import { Fragment, memo, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import { tidyMarkdown } from "@/lib/markdown-tidy";
import { cx } from "./ui";

/**
 * 单个换行也当硬换行。
 *
 * Markdown 规范里一个 \n 只是「软换行」，渲染成空格；但模型（和「配置公司档案」的
 * 话术模板）习惯用 `• 一行\n• 一行` 这种写法，不处理就会把所有条目挤成一整段
 * ——参考产品的对话框是 pre-wrap 渲染，我们这边必须补上这一步才对得上。
 */
function withBreaks(node: ReactNode): ReactNode {
  if (typeof node === "string") {
    if (!node.includes("\n")) return node;
    return node.split("\n").map((part, i) => (
      <Fragment key={i}>
        {i > 0 && <br />}
        {part}
      </Fragment>
    ));
  }
  if (Array.isArray(node)) return node.map((child, i) => <Fragment key={i}>{withBreaks(child)}</Fragment>);
  return node;
}

/**
 * AI 回复的排版：标题、粗体、列表、表格、引用、代码。
 * remark-cjk-friendly 修掉中文里“**【推断】**本报告”这类粗体不生效的问题。
 * 不渲染原始 HTML（AI 写的 <script> 之类只会当文字显示）。
 */
const components: Components = {
  h1: ({ children }) => <h2 className="mt-5 mb-2 text-lg font-semibold text-neutral-900 first:mt-0">{children}</h2>,
  h2: ({ children }) => <h2 className="mt-6 mb-2 text-[15px] font-semibold text-neutral-900 first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-5 mb-1.5 text-[15px] font-medium text-neutral-900 first:mt-0">{children}</h3>,
  h4: ({ children }) => <h4 className="mt-3 mb-1 text-sm font-semibold text-neutral-900 first:mt-0">{children}</h4>,
  p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{withBreaks(children)}</p>,
  strong: ({ children }) => <strong className="font-semibold text-neutral-900">{children}</strong>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5 marker:text-neutral-400">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5 marker:text-neutral-400">{children}</ol>,
  li: ({ children }) => <li className="pl-0.5">{withBreaks(children)}</li>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-teal-700 underline decoration-teal-300 underline-offset-2 hover:decoration-teal-600">
      {children}
    </a>
  ),
  blockquote: ({ children }) => <blockquote className="my-3 border-l-2 border-neutral-300 pl-3 text-neutral-600">{children}</blockquote>,
  hr: () => <hr className="my-4 border-neutral-200" />,
  // AI 生成的图（/api/files/…）：按容器宽度缩，点开看原图；不然 1024 宽的图会把对话挤爆
  img: ({ src, alt }) => (
    <a
      href={typeof src === "string" ? src : undefined}
      target="_blank"
      rel="noopener noreferrer"
      className="my-3 block w-fit"
      title="点开看原图"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={typeof src === "string" ? src : ""}
        alt={alt || "生成的图片"}
        loading="lazy"
        className="max-h-[460px] w-auto max-w-full rounded-lg border border-neutral-200 bg-neutral-50 object-contain"
      />
    </a>
  ),
  table: ({ children }) => (
    <div className="my-4 overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-[13px] leading-normal">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="text-left text-xs text-neutral-500">{children}</thead>,
  th: ({ children }) => <th className="border-b border-neutral-200 py-2 pr-4 font-medium whitespace-nowrap last:pr-0">{children}</th>,
  // 表格里的网址、邮箱很长：允许在任意处换行，不把表格撑得很宽
  td: ({ children }) => <td className="border-b border-neutral-100 py-2.5 pr-4 align-top last:pr-0 [&_a]:break-all">{children}</td>,
  code: ({ className, children }) => {
    const block = /language-/.test(className || "");
    return block ? (
      <code className={cx(className, "block")}>{children}</code>
    ) : (
      <code className="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[12.5px] text-neutral-800">{children}</code>
    );
  },
  pre: ({ children }) => <pre className="my-3 overflow-x-auto rounded-lg bg-neutral-900 p-3 font-mono text-xs leading-relaxed text-neutral-100">{children}</pre>,
};

function MarkdownImpl({ text, className }: { text: string; className?: string }) {
  return (
    <div className={cx("text-[15px] leading-[1.8] text-neutral-800 [overflow-wrap:anywhere]", className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkCjkFriendly]} components={components}>
        {tidyMarkdown(text)}
      </ReactMarkdown>
    </div>
  );
}

export default memo(MarkdownImpl);
