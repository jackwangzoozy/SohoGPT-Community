"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import { cx } from "./cx";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "destructive" | "subtle";
type Size = "xs" | "sm" | "md";

const VARIANT: Record<Variant, string> = {
  primary: "bg-[var(--navy)] font-semibold text-white shadow-[0_1px_2px_rgba(16,35,49,0.16)] hover:-translate-y-px hover:bg-[#244653] hover:shadow-[0_6px_16px_rgba(16,35,49,0.17)] active:translate-y-0 disabled:translate-y-0 disabled:opacity-50",
  secondary: "border border-[var(--border)] bg-surface text-[var(--navy)] hover:bg-neutral-50 hover:text-neutral-900",
  ghost: "text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900",
  danger: "border border-red-200 bg-surface text-red-600 hover:bg-red-50",
  destructive: "bg-red-600 text-white shadow-sm hover:bg-red-700 disabled:bg-red-600/50 dark:hover:bg-red-500",
  subtle: "bg-teal-50 text-teal-700 hover:bg-teal-100",
};
const SIZE: Record<Size, string> = {
  xs: "h-7 gap-1 rounded-md px-2 text-xs",
  sm: "h-8 gap-1.5 rounded-lg px-3 text-[13px]",
  md: "h-9 gap-2 rounded-[9px] px-4 text-[13px]",
};

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: ReactNode;
  iconOnly?: boolean;
};

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  icon,
  iconOnly = false,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={cx(
        "inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform] duration-150 disabled:cursor-not-allowed disabled:opacity-60",
        VARIANT[variant],
        SIZE[size],
        iconOnly && (size === "xs" ? "w-7 px-0" : size === "sm" ? "w-8 px-0" : "w-9 px-0"),
        className,
      )}
      {...rest}
    >
      {loading ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
}
