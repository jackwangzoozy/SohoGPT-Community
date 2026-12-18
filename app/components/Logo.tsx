import { cx } from "./ui";

export function LogoMark({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <span
      className={cx("inline-flex shrink-0 items-center justify-center overflow-hidden bg-[var(--navy)] ring-1 ring-white/10", className)}
      style={{ width: size, height: size, borderRadius: Math.max(6, Math.round(size / 4.6)) }}
      aria-hidden
    >
      <svg viewBox="0 0 40 40" width="100%" aria-hidden="true"><path d="M6 18L34 7 23 34 18 23Z" fill="#fff"/><path d="M18 23L34 7 15 21 13 29Z" fill="#95bfff"/></svg>
    </span>
  );
}

/** 标志 + 字标。tone=light 用在深色底上 */
export function Logo({ tone = "dark", sub = false, subtitle = "外贸AI销售系统", size = 32, wordmarkSize = 15 }: { tone?: "light" | "dark"; sub?: boolean; subtitle?: string; size?: number; wordmarkSize?: number }) {
  return (
    <span className="flex items-center gap-2">
      <LogoMark size={size} />
      <span className="leading-tight">
        <span className={cx("flex items-baseline whitespace-nowrap font-bold tracking-[-0.02em]", tone === "light" ? "text-white" : "text-[var(--navy)] dark:text-white")} style={{ fontSize: wordmarkSize }}>
          Soho<span className="text-[#168b70] dark:text-[#86cec2]">GPT2.0</span>
        </span>
        {sub && <span className={cx("mt-1 block text-[12px]", tone === "light" ? "text-white/55" : "text-[#7c8794] dark:text-neutral-500")}>{subtitle}</span>}
      </span>
    </span>
  );
}
