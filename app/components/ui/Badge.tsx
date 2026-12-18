import type { ReactNode } from "react";
import { cx } from "./cx";

export type Tone = "neutral" | "teal" | "green" | "red" | "amber" | "sky" | "violet";

const TONE: Record<Tone, { box: string; dot: string }> = {
  neutral: { box: "bg-neutral-100 text-neutral-700 ring-neutral-200", dot: "bg-neutral-400" },
  teal: { box: "bg-teal-50 text-teal-700 ring-teal-200", dot: "bg-teal-500" },
  green: { box: "bg-green-50 text-green-700 ring-green-200", dot: "bg-green-500" },
  red: { box: "bg-red-50 text-red-700 ring-red-200", dot: "bg-red-500" },
  amber: { box: "bg-amber-50 text-amber-800 ring-amber-200", dot: "bg-amber-500" },
  sky: { box: "bg-sky-50 text-sky-700 ring-sky-200", dot: "bg-sky-500" },
  violet: { box: "bg-violet-50 text-violet-700 ring-violet-200", dot: "bg-violet-500" },
};

export function Badge({ tone = "neutral", dot = false, children, className }: { tone?: Tone; dot?: boolean; children: ReactNode; className?: string }) {
  return (
    <span className={cx("inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap ring-1 ring-inset", TONE[tone].box, className)}>
      {dot && <span className={cx("size-1.5 rounded-full", TONE[tone].dot)} aria-hidden />}
      {children}
    </span>
  );
}

export function Dot({ tone, className }: { tone: Tone; className?: string }) {
  return <span className={cx("inline-block size-2 shrink-0 rounded-full", TONE[tone].dot, className)} aria-hidden />;
}
