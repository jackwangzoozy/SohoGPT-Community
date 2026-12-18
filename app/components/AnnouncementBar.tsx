"use client";

import { useEffect, useState } from "react";
import { Info, OctagonAlert, TriangleAlert, X } from "lucide-react";
import { cx } from "./ui";

type A = { id: string; title: string; body: string; level: "info" | "warning" | "critical" };

const STYLE = {
  info: { box: "border-sky-200 bg-sky-50 text-sky-900", Icon: Info, icon: "text-sky-600", label: "通知" },
  warning: { box: "border-amber-200 bg-amber-50 text-amber-900", Icon: TriangleAlert, icon: "text-amber-600", label: "注意" },
  critical: { box: "border-red-200 bg-red-50 text-red-900", Icon: OctagonAlert, icon: "text-red-600", label: "重要" },
} as const;

/** 顶部公告横幅（任务 11）：只在登录后的 AppShell 里渲染；关闭后对当前用户永久隐藏 */
export default function AnnouncementBar() {
  const [items, setItems] = useState<A[]>([]);

  useEffect(() => {
    fetch("/api/announcements", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { announcements: [] }))
      .then((d: { announcements?: A[] }) => setItems(d.announcements ?? []))
      .catch(() => {});
  }, []);

  async function dismiss(id: string) {
    setItems((list) => list.filter((a) => a.id !== id)); // 先隐藏，失败也不打扰用户
    await fetch(`/api/announcements/${id}/dismiss`, { method: "POST" }).catch(() => {});
  }

  if (!items.length) return null;
  return (
    <div role="region" aria-label="系统公告">
      {items.map((a) => {
        const s = STYLE[a.level];
        return (
          <div key={a.id} className={cx("flex items-center gap-3 border-b px-6 py-2 text-sm", s.box)} role={a.level === "critical" ? "alert" : "status"}>
            <s.Icon className={cx("size-4 shrink-0", s.icon)} aria-hidden />
            <div className="min-w-0 flex-1 truncate">
              <span className="sr-only">{s.label}：</span>
              <span className="font-medium">{a.title}</span>
              {a.body && <span className="ml-2 opacity-80">{a.body}</span>}
            </div>
            <button onClick={() => dismiss(a.id)} className="shrink-0 rounded p-0.5 opacity-60 hover:bg-black/5 hover:opacity-100" aria-label={`关闭公告：${a.title}`}>
              <X className="size-4" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
