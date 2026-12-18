import type { ReactNode } from "react";
import { cx } from "./cx";

/** 首字母头像（客户 / 用户）。tone=sand 用在侧栏与个人中心的登录账号上，与品牌沙色一致 */
export function Avatar({ name, size = "md", tone = "teal", className }: { name: string; size?: "sm" | "md" | "lg"; tone?: "teal" | "dark" | "neutral" | "sand"; className?: string }) {
  const t = (name || "?").trim();
  const words = t.split(/[\s@._-]+/).filter(Boolean);
  const ch = /^[a-z]/i.test(t) ? ((words[0]?.[0] ?? "") + (words[1]?.[0] ?? "")).toUpperCase() : t.slice(0, 1);
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-center justify-center rounded-full font-semibold select-none",
        size === "sm" ? "size-6 text-[10px]" : size === "lg" ? "size-10 text-sm" : "size-8 text-xs",
        tone === "teal" ? "bg-teal-100 text-teal-800" : tone === "dark" ? "bg-neutral-900 text-background" : tone === "sand" ? "bg-[#e5c08f] text-[#182331]" : "bg-neutral-200 text-neutral-700",
        className,
      )}
      aria-hidden
    >
      {ch}
    </span>
  );
}

/** 标签页 */
export function Tabs<T extends string>({ value, onChange, items, className }: { value: T; onChange: (v: T) => void; items: { id: T; label: ReactNode; count?: number }[]; className?: string }) {
  return (
    <div className={cx("flex gap-1 border-b border-neutral-200", className)} role="tablist">
      {items.map((t) => {
        const on = t.id === value;
        return (
          <button
            key={t.id}
            role="tab"
            aria-selected={on}
            onClick={() => onChange(t.id)}
            className={cx(
              "-mb-px inline-flex h-9 items-center gap-1.5 border-b-2 px-3 text-sm transition-colors",
              on ? "border-teal-600 font-medium text-teal-700" : "border-transparent text-neutral-500 hover:text-neutral-900",
            )}
          >
            {t.label}
            {t.count ? <span className={cx("rounded-full px-1.5 text-[11px] tabular-nums", on ? "bg-teal-50 text-teal-700" : "bg-neutral-100 text-neutral-500")}>{t.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** 进度条 */
export function Progress({ value, tone = "teal", className }: { value: number; tone?: "teal" | "amber" | "red"; className?: string }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className={cx("h-1.5 w-full overflow-hidden rounded-full bg-neutral-100", className)} role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div className={cx("h-full rounded-full transition-[width] duration-300", tone === "teal" ? "bg-teal-600" : tone === "amber" ? "bg-amber-500" : "bg-red-500")} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** 键盘按键提示 */
export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-neutral-200 bg-neutral-50 px-1 font-sans text-[10px] text-neutral-500">{children}</kbd>;
}
