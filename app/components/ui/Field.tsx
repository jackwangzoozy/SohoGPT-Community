"use client";

import type { InputHTMLAttributes, ReactNode, Ref, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { ChevronDown } from "lucide-react";
import { cx } from "./cx";

const base =
  "w-full rounded-[9px] border border-[var(--border)] bg-surface text-sm text-neutral-900 placeholder:text-neutral-400 transition-[border-color,box-shadow,background-color] hover:border-neutral-300 focus:border-teal-600 focus:ring-3 focus:ring-teal-600/10 focus:outline-none disabled:cursor-not-allowed disabled:bg-neutral-50 disabled:text-neutral-500";

/** 标签 + 输入 + 提示/错误 */
export function Field({
  label,
  hint,
  error,
  className,
  children,
}: {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={cx("block", className)}>
      {label && <span className="mb-1.5 block text-xs font-medium text-neutral-700">{label}</span>}
      {children}
      {error ? (
        <span className="mt-1 block text-xs text-red-600">{error}</span>
      ) : hint ? (
        <span className="mt-1 block text-xs text-neutral-500">{hint}</span>
      ) : null}
    </label>
  );
}

export function Input({
  icon,
  className,
  ref,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { icon?: ReactNode; ref?: Ref<HTMLInputElement> }) {
  if (!icon) return <input ref={ref} className={cx(base, "h-9 px-3", className)} {...rest} />;
  return (
    <span className="relative block">
      <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-neutral-400 [&>svg]:size-4">{icon}</span>
      <input ref={ref} className={cx(base, "h-9 pr-3 pl-9", className)} {...rest} />
    </span>
  );
}

export function Textarea({ className, ref, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) {
  return <textarea ref={ref} className={cx(base, "px-3 py-2 leading-relaxed", className)} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={cx("relative block", className)}>
      <select className={cx(base, "h-9 appearance-none pr-8 pl-3")} {...rest}>
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-neutral-400" aria-hidden />
    </span>
  );
}

/** 开关（深度模式等布尔设置） */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className={cx("inline-flex cursor-pointer items-center gap-2 text-xs text-neutral-600 select-none", disabled && "cursor-not-allowed opacity-60")}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx("relative h-5 w-9 shrink-0 rounded-full transition-colors", checked ? "bg-teal-600" : "bg-neutral-300")}
      >
        <span className={cx("absolute top-0.5 left-0.5 size-4 rounded-full bg-surface shadow-sm transition-transform", checked && "translate-x-4")} />
      </button>
      {label}
    </label>
  );
}

/** 可多选的胶囊（国家/买家类型等） */
export function Chip({
  selected,
  onClick,
  children,
  disabled,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cx(
        "inline-flex h-7 items-center gap-1 rounded-full border px-3 text-xs font-medium transition-colors",
        selected
          ? "border-teal-600 bg-teal-50 text-teal-700"
          : "border-neutral-200 bg-surface text-neutral-600 hover:border-neutral-300 hover:text-neutral-900",
      )}
    >
      {children}
    </button>
  );
}
