import type { ReactNode } from "react";
import { CircleCheck, Info, LoaderCircle, TriangleAlert, CircleX } from "lucide-react";
import { cx } from "./cx";

export function EmptyState({ icon, title, description, action, className }: { icon?: ReactNode; title: ReactNode; description?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cx("flex flex-col items-center justify-center px-6 py-10 text-center", className)}>
      {icon && <span className="mb-3 flex size-10 items-center justify-center rounded-full bg-neutral-100 text-neutral-400 [&>svg]:size-5">{icon}</span>}
      <p className="text-sm font-medium text-neutral-700">{title}</p>
      {description && <p className="mt-1 max-w-xs text-xs text-neutral-500">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Spinner({ className, label = "加载中…" }: { className?: string; label?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-2 text-sm text-neutral-500", className)} role="status">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      {label}
    </span>
  );
}

/**
 * 骨架占位。
 *
 * 用 `.skeleton`（扫光）而不是 `animate-pulse`（整块明暗呼吸）：
 * 一屏好几个骨架一起呼吸时会同时变亮变暗，看起来就是「一闪一闪」。
 * 尺寸请尽量和真实内容对齐，否则骨架换成内容时整页会往下/往上跳一下。
 */
export function Skeleton({ className }: { className?: string }) {
  return <span className={cx("skeleton block rounded-md", className)} aria-hidden />;
}

type NoticeTone = "info" | "success" | "warning" | "error";
const NOTICE: Record<NoticeTone, { box: string; icon: ReactNode }> = {
  info: { box: "border-sky-200 bg-sky-50 text-sky-900", icon: <Info className="size-4 text-sky-600" /> },
  success: { box: "border-green-200 bg-green-50 text-green-900", icon: <CircleCheck className="size-4 text-green-600" /> },
  warning: { box: "border-amber-200 bg-amber-50 text-amber-900", icon: <TriangleAlert className="size-4 text-amber-600" /> },
  error: { box: "border-red-200 bg-red-50 text-red-900", icon: <CircleX className="size-4 text-red-600" /> },
};

/** 行内提示条（操作结果 / 错误 / 警告） */
export function Notice({ tone = "info", children, action, onClose, className }: { tone?: NoticeTone; children: ReactNode; action?: ReactNode; onClose?: () => void; className?: string }) {
  return (
    <div className={cx("flex items-start gap-2 rounded-lg border px-3 py-2 text-sm animate-fade-in", NOTICE[tone].box, className)} role={tone === "error" ? "alert" : "status"}>
      <span className="mt-0.5 shrink-0">{NOTICE[tone].icon}</span>
      <div className="min-w-0 flex-1">{children}</div>
      {action}
      {onClose && (
        <button onClick={onClose} className="shrink-0 rounded px-1 text-current opacity-50 hover:opacity-100" aria-label="关闭提示">
          ×
        </button>
      )}
    </div>
  );
}

/** 根据操作返回文案粗略判断提示色：含“失败/错误/无效/不能/请”的视为错误 */
export function toneOf(msg: string): NoticeTone {
  return /失败|错误|无效|不能|不存在|异常|不足|超时|拒绝|请先|请填写|冲突|已被更新|未达|未通过|没有/.test(msg) ? "error" : "success";
}
