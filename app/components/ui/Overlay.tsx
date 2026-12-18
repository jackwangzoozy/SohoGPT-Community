"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { cx } from "./cx";

function useEscape(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
}

/** 居中弹窗 */
export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = "md",
  dismissible = true,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
  dismissible?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEscape(open && dismissible, onClose);
  useEffect(() => {
    if (open) requestAnimationFrame(() => ref.current?.focus());
  }, [open]);
  if (!open) return null;
  return (
    // m-0：父级若用了 space-y-*，会给子元素加 margin，fixed 元素也会被压缩
    <div className="fixed inset-0 z-50 m-0 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-neutral-950/40 backdrop-blur-[1px] animate-fade-in" onClick={dismissible ? onClose : undefined} />
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : undefined}
        className={cx(
          "relative flex max-h-[90dvh] w-full flex-col rounded-xl border border-neutral-200 bg-surface shadow-xl outline-none animate-fade-in",
          size === "sm" ? "max-w-sm" : size === "lg" ? "max-w-2xl" : "max-w-md",
        )}
      >
        <header className="flex items-start gap-3 border-b border-neutral-100 px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-neutral-900">{title}</h2>
            {description && <p className="mt-1 text-xs text-neutral-500">{description}</p>}
          </div>
          {dismissible && (
            <button onClick={onClose} className="-m-1 rounded-md p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700" aria-label="关闭">
              <X className="size-4" />
            </button>
          )}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <footer className="flex items-center justify-end gap-2 border-t border-neutral-100 px-5 py-3">{footer}</footer>}
      </div>
    </div>
  );
}

/** 右侧滑出抽屉（邮件详情 / 客户详情） */
export function Drawer({
  open,
  onClose,
  title,
  meta,
  children,
  footer,
  width = "max-w-xl",
  label,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
  label: string;
}) {
  const ref = useRef<HTMLElement>(null);
  useEscape(open, onClose);
  useEffect(() => {
    if (!open) return;
    // 抽屉从 invisible 切到 visible 的那一帧，个别浏览器还不接受 focus：下一帧先试一次，滑入结束后再补一次
    const focus = () => {
      if (ref.current && !ref.current.contains(document.activeElement)) ref.current.focus();
    };
    const raf = requestAnimationFrame(focus);
    const timer = setTimeout(focus, 220);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [open]);
  return (
    <div className={cx("fixed inset-0 z-40 m-0 overflow-hidden", !open && "pointer-events-none")} aria-hidden={!open}>
      <div className={cx("absolute inset-0 bg-neutral-950/30 transition-opacity duration-200", open ? "opacity-100" : "opacity-0")} onClick={onClose} />
      <aside
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={cx(
          "absolute top-0 right-0 flex h-full w-full flex-col border-l border-neutral-200 bg-surface shadow-2xl outline-none transition-[transform,visibility] duration-200 ease-out",
          width,
          // 关闭时 invisible：阴影不会从屏幕右缘透出来，里面的按钮也不会被 Tab 聚焦到
          // content-visibility:hidden 让浏览器整块跳过子树（不布局、不跑里面的骨架动画）。
          // 只写 invisible 的话子树仍会参与样式与动画计算，页面上一堆看不见的骨架一直在转。
          open ? "visible translate-x-0" : "invisible translate-x-full [content-visibility:hidden]",
        )}
      >
        <header className="flex items-center gap-2 border-b border-neutral-100 px-5 py-3.5">
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-neutral-900">{title}</h2>
          {meta}
          <button onClick={onClose} className="rounded-md p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700" aria-label="关闭">
            <X className="size-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        {footer && <footer className="flex items-center gap-2 border-t border-neutral-100 px-5 py-3">{footer}</footer>}
      </aside>
    </div>
  );
}
