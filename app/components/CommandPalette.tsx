"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { CornerDownLeft, LogOut, MessageSquare, Plus, Search, UserPlus, type LucideIcon } from "lucide-react";
import { Kbd, cx } from "./ui";
import { NAV } from "./nav";
import { sendIntent } from "./intents";

type Item = { id: string; group: string; label: string; hint?: string; icon: LucideIcon; keywords?: string; run: () => void };

/** ⌘K / Ctrl+K 命令面板：跳转页面、打开最近对话、新建。纯前端，不新增接口。 */
export default function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const [convs, setConvs] = useState<{ id: string; title: string }[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!open) return;
    setQ("");
    setIdx(0);
    requestAnimationFrame(() => input.current?.focus());
    fetch("/api/conversations", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { conversations?: { id: string; title: string }[] } | null) => setConvs((d?.conversations ?? []).slice(0, 8)))
      .catch(() => setConvs([]));
  }, [open]);

  const items = useMemo<Item[]>(() => {
    const go = (href: string) => () => router.push(href);
    return [
      { id: "new-chat", group: "操作", label: "新对话", icon: Plus, keywords: "xdh new chat", hint: "AI 对话", run: () => { sendIntent({ type: "new-chat" }); router.push("/"); } },
      { id: "add-customer", group: "操作", label: "新增客户", icon: UserPlus, keywords: "xzkh add customer lead", hint: "客户看板", run: () => { sendIntent({ type: "add-customer" }); router.push("/dashboard"); } },
      ...NAV.filter((n) => !n.adminOnly).map((n) => ({ id: n.href, group: "页面", label: n.label, icon: n.icon, keywords: n.keywords, run: go(n.href) })),
      ...convs.map((c) => ({
        id: `conv-${c.id}`, group: "最近对话", label: c.title || "新对话", icon: MessageSquare, keywords: "dh",
        run: () => { sendIntent({ type: "open-chat", id: c.id }); router.push("/"); },
      })),
      {
        id: "logout", group: "账号", label: "退出登录", icon: LogOut, keywords: "tc logout",
        run: async () => { await fetch("/api/auth/logout", { method: "POST" }); location.assign("/login"); },
      },
    ];
  }, [convs, router]);

  const shown = useMemo(() => {
    const k = q.trim().toLowerCase();
    if (!k) return items;
    return items.filter((i) => `${i.label} ${i.keywords ?? ""} ${i.group}`.toLowerCase().includes(k));
  }, [items, q]);

  useEffect(() => setIdx(0), [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-idx="${idx}"]`)?.scrollIntoView({ block: "nearest" });
  }, [idx]);

  if (!open) return null;

  const run = (i: Item | undefined) => {
    if (!i) return;
    onClose();
    i.run();
  };

  let lastGroup = "";
  return (
    <div className="fixed inset-0 z-[60] m-0 flex items-start justify-center px-4 pt-[12vh]" role="dialog" aria-modal="true" aria-label="命令面板">
      <div className="absolute inset-0 animate-fade-in bg-neutral-950/40 backdrop-blur-[2px]" onClick={onClose} />
      <div
        className="relative w-full max-w-lg animate-pop-in overflow-hidden rounded-2xl border border-neutral-200 bg-surface shadow-2xl"
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); onClose(); }
          else if (e.key === "ArrowDown") { e.preventDefault(); setIdx((v) => Math.min(shown.length - 1, v + 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setIdx((v) => Math.max(0, v - 1)); }
          else if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); run(shown[idx]); }
        }}
      >
        <div className="flex items-center gap-2 border-b border-neutral-200 px-4">
          <Search className="size-4 shrink-0 text-neutral-400" aria-hidden />
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="跳转页面、打开对话、执行操作…（支持拼音首字母）"
            className="h-12 min-w-0 flex-1 bg-transparent text-sm text-neutral-900 outline-none placeholder:text-neutral-400"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-list"
            aria-activedescendant={shown[idx] ? `cmdk-${shown[idx].id}` : undefined}
          />
          <Kbd>Esc</Kbd>
        </div>
        <ul ref={list} id="cmdk-list" role="listbox" className="max-h-[50vh] overflow-y-auto p-2">
          {shown.length === 0 && <li className="px-3 py-8 text-center text-sm text-neutral-500">没有匹配的结果</li>}
          {shown.map((i, n) => {
            const head = i.group !== lastGroup ? i.group : "";
            lastGroup = i.group;
            const Icon = i.icon;
            return (
              <li key={i.id}>
                {head && <p className="px-3 pt-2 pb-1 text-[11px] font-medium text-neutral-400">{head}</p>}
                <button
                  type="button"
                  id={`cmdk-${i.id}`}
                  role="option"
                  aria-selected={n === idx}
                  data-idx={n}
                  onMouseMove={() => setIdx(n)}
                  onClick={() => run(i)}
                  className={cx(
                    "flex h-10 w-full items-center gap-3 rounded-lg px-3 text-left text-sm",
                    n === idx ? "bg-teal-50 text-teal-800" : "text-neutral-700",
                  )}
                >
                  <Icon className={cx("size-4 shrink-0", n === idx ? "text-teal-600" : "text-neutral-400")} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{i.label}</span>
                  {i.hint && <span className="text-xs text-neutral-400">{i.hint}</span>}
                  {n === idx && <CornerDownLeft className="size-3.5 text-teal-600" aria-hidden />}
                </button>
              </li>
            );
          })}
        </ul>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-neutral-200 bg-neutral-50 px-4 py-2 text-[11px] text-neutral-500">
          <span><Kbd>↑</Kbd> <Kbd>↓</Kbd> 选择</span>
          <span><Kbd>Enter</Kbd> 执行</span>
          <span><Kbd>/</Kbd> 聚焦页面搜索</span>
          <span className="ml-auto"><Kbd>⌘</Kbd> <Kbd>K</Kbd> 随时打开</span>
        </div>
      </div>
    </div>
  );
}
