"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, ChevronsUpDown, Ellipsis, Layers, Menu, MessageSquare, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import AnnouncementBar from "./AnnouncementBar";
import CommandPalette from "./CommandPalette";
import { CompanyProvider, useCurrentCompany } from "./company-context";
import { onConversationsChanged, sendIntent, type Intent } from "./intents";
import { NAV } from "./nav";
import { sidebarMoreLabel } from "@/lib/credit-actions";
import { Avatar, Kbd, cx } from "./ui";
import { Logo, LogoMark } from "./Logo";

type Me = {
  email: string;
  credits: number;
  name: string;
  isAdmin?: boolean;
  envLabel?: string;
  /** 服务端按真实密钥判断，不是前端猜的；未返回时前端按「未知」处理，不默认成已配置 */
  aiConfigured?: boolean;
  aiModelName?: string;
};
type Conversation = { id: string; title: string; companyId: string; createdAt: string };

let cachedMe: Me | null = null;
export function useMe() {
  const [me, setMe] = useState<Me | null>(cachedMe);
  useEffect(() => {
    const load = () => fetch("/api/auth/me", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((data: Me | null) => {
        cachedMe = data;
        setMe(data);
      }).catch(() => {});
    void load();
    window.addEventListener("profile-updated", load);
    return () => window.removeEventListener("profile-updated", load);
  }, []);
  return me;
}

/** 侧栏对话的相对时间：刚刚 / 5 分钟前 / 5 小时前 / 3 天前 / 10/12 */
function timeAgo(iso: string) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const minutes = Math.floor((Date.now() - then) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(then).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function Brand() {
  return <div className="shrink-0 md:max-lg:px-0"><span className="md:max-lg:hidden"><Logo sub size={40} wordmarkSize={24} /></span><span className="hidden md:max-lg:flex md:max-lg:justify-center"><LogoMark size={28} /></span></div>;
}

function CompanySwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const router = useRouter();
  const path = usePathname();
  const { companies, currentCompany, currentCompanyId, setCurrentCompanyId, loaded } = useCurrentCompany();
  /** 没有公司时的入口：不跳设置页，回首页走对话式建档 */
  const startOnboard = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.currentTarget.closest("details")?.removeAttribute("open");
    sendIntent({ type: "onboard-company" });
    if (path !== "/") router.push("/");
    onNavigate?.();
  };
  return (
    <details className="group/company relative md:max-lg:hidden">
      <summary className="flex h-[56px] cursor-pointer list-none items-center gap-2.5 rounded-xl border border-[#e5e2da] bg-white px-3 text-left transition-colors hover:bg-[#faf9f6] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2f6f62] [&::-webkit-details-marker]:hidden">
        <Layers className="size-6 shrink-0 text-[#182331]" strokeWidth={1.7} />
        <span className="min-w-0 flex-1"><span className="block truncate text-[15px] font-semibold tracking-[-0.01em] text-[#182331]">{currentCompany?.name || (loaded ? "请先添加公司" : "正在读取…")}</span><span className="mt-0.5 block truncate text-[11px] text-[#718096]">客户 · 邮箱 · 资源独立关联</span></span>
        <ChevronsUpDown className="size-3.5 shrink-0 text-[#8995a5]" />
      </summary>
      <div className="absolute top-[calc(100%+6px)] left-0 z-40 w-full overflow-hidden rounded-xl border border-[#dedbd3] bg-white p-1.5 shadow-[0_12px_28px_rgba(24,35,49,0.14)]">
        {companies.length ? companies.map((company) => (
          <button key={company.id} type="button" onClick={(event) => { setCurrentCompanyId(company.id); event.currentTarget.closest("details")?.removeAttribute("open"); }} className={cx("flex h-8 w-full items-center rounded-md px-2 text-left text-[12px] transition-colors", company.id === currentCompanyId ? "bg-[#0b1220] font-medium text-white" : "text-[#526174] hover:bg-[#f2f0eb] hover:text-[#182331]")}><span className="truncate">{company.name}</span></button>
        )) : <button type="button" onClick={startOnboard} className="block w-full rounded-md px-2 py-2 text-left text-[12px] text-[#526174] hover:bg-[#f2f0eb]">添加第一家公司</button>}
      </div>
    </details>
  );
}

function ConversationHistory({ path, onNavigate }: { path: string; onNavigate?: () => void }) {
  const router = useRouter();
  const { companies, currentCompanyId, setCurrentCompanyId } = useCurrentCompany();
  const [items, setItems] = useState<Conversation[]>([]);
  const [openProjects, setOpenProjects] = useState<Record<string, boolean>>({});
  const [plainOpen, setPlainOpen] = useState(true);
  /** 行尾「⋯」菜单：记下弹层位置，避免被列表的 overflow 裁掉 */
  const [menu, setMenu] = useState<{ id: string; title: string; top: number; left: number } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const r = await fetch("/api/conversations", { cache: "no-store" }).catch(() => null);
    if (r?.ok) setItems(((await r.json()).conversations ?? []) as Conversation[]);
  }, []);
  useEffect(() => { void load(); return onConversationsChanged(() => void load()); }, [load]);
  useEffect(() => { if (currentCompanyId) setOpenProjects((v) => ({ ...v, [currentCompanyId]: true })); }, [currentCompanyId]);

  const go = (intent: Extract<Intent, { type: "open-chat" | "new-chat" | "onboard-company" }>, companyId = "") => {
    if (companyId) setCurrentCompanyId(companyId);
    sendIntent(intent);
    if (path !== "/") router.push("/");
    onNavigate?.();
  };

  const openMenu = (event: ReactMouseEvent<HTMLElement>, conversation: Conversation) => {
    event.preventDefault();
    event.stopPropagation();
    const box = event.currentTarget.getBoundingClientRect();
    setMenu({
      id: conversation.id,
      title: conversation.title || "新对话",
      top: Math.min(box.bottom + 4, window.innerHeight - 92),
      left: Math.max(8, Math.min(box.right - 136, window.innerWidth - 144)),
    });
  };

  const rename = async () => {
    if (!renaming) return;
    const title = renaming.value.trim();
    if (!title) return;
    setBusy(true);
    const r = await fetch("/api/conversations", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "rename", id: renaming.id, title }),
    }).catch(() => null);
    setBusy(false);
    if (!r?.ok) return;
    setRenaming(null);
    await load();
  };

  const remove = async (id: string, title: string) => {
    setMenu(null);
    if (!window.confirm(`删除对话「${title}」？下面的聊天记录会一起删除，且不能恢复。`)) return;
    const r = await fetch("/api/conversations", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", id }),
    }).catch(() => null);
    if (!r?.ok) return;
    await load();
  };

  const row = (conversation: Conversation) => (
    <li key={conversation.id} className="group/row relative">
      <button type="button" onClick={() => go({ type: "open-chat", id: conversation.id }, conversation.companyId)} className="flex h-7 w-full items-center gap-1.5 rounded-md pr-6 pl-5 text-left text-[12px] text-[#607083] transition-colors hover:bg-[#eeece6] hover:text-[#182331]">
        <span className="min-w-0 flex-1 truncate">{conversation.title || "新对话"}</span>
        <span className="shrink-0 text-[10px] text-[#9aa4af] group-hover/row:invisible">{timeAgo(conversation.createdAt)}</span>
      </button>
      <button type="button" onClick={(event) => openMenu(event, conversation)} className="absolute top-1/2 right-0.5 -translate-y-1/2 rounded p-0.5 text-[#8995a5] opacity-0 transition-opacity hover:bg-white hover:text-[#182331] focus:opacity-100 group-hover/row:opacity-100" aria-label={`管理对话「${conversation.title || "新对话"}」`} aria-haspopup="menu">
        <Ellipsis className="size-3.5" />
      </button>
    </li>
  );
  const plain = items.filter((item) => !item.companyId);
  return (
    <section className="min-h-0 border-t border-[#e5e2da] pt-2 md:max-lg:hidden" aria-label="对话列表">
      {/* 「对话」是分组标题，不放 + ：普通对话的新建入口统一收在下面「普通对话」行尾 */}
      <div className="mb-1 flex h-7 items-center px-2.5"><MessageSquare className="mr-2 size-3.5 text-[#8995a5]" /><span className="text-[11px] font-semibold text-[#526174]">对话</span></div>
      <div className="max-h-[32vh] overflow-y-auto pr-0.5">
        <div className="mb-1 flex h-7 items-center px-2.5">
          <span className="text-[10px] font-medium text-[#8995a5]">项目对话</span>
          {/*
            跟「对话」「普通对话」一样给一个常驻 +：原来只有每个公司行尾那个
            hover 才出现的 +，没有公司时连一个入口都没有，用户根本没发现能新建。
            没有公司时这个 + 直接走「添加第一家公司」的对话建档。
          */}
          <button
            type="button"
            onClick={() => {
              if (currentCompanyId) go({ type: "new-chat", companyId: currentCompanyId }, currentCompanyId);
              else go({ type: "onboard-company" });
            }}
            className="ml-auto rounded p-1 text-[#8995a5] transition-colors hover:bg-white hover:text-[#182331]"
            aria-label={currentCompanyId ? "在当前公司新建项目对话" : "添加第一家公司并开始配置"}
            title={currentCompanyId ? "新建项目对话" : "先添加一家公司"}
          >
            <Plus className="size-3.5" />
          </button>
        </div>
        {companies.length === 0 ? (
          <p className="px-5 pb-1 text-[11px] text-[#9aa4af]">还没有公司，点右上角 + 开始配置</p>
        ) : null}
        {companies.map((company) => {
          const conversations = items.filter((item) => item.companyId === company.id);
          const open = openProjects[company.id] ?? company.id === currentCompanyId;
          return <div key={company.id}>
            <div className="group/project flex h-7 items-center rounded-md hover:bg-[#eeece6]">
              <button type="button" onClick={() => setOpenProjects((v) => ({ ...v, [company.id]: !open }))} className="flex min-w-0 flex-1 items-center gap-1.5 px-2.5 text-left text-[12px] font-medium text-[#526174]">{open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}<span className="truncate">{company.name}</span><span className="text-[10px] font-normal text-[#9aa4af]">{conversations.length}</span></button>
              <button type="button" onClick={() => go({ type: "new-chat", companyId: company.id }, company.id)} className="mr-1 rounded p-1 text-[#8995a5] opacity-0 hover:bg-white hover:text-[#182331] group-hover/project:opacity-100 focus:opacity-100" aria-label={`在${company.name}中新建对话`}><Plus className="size-3.5" /></button>
            </div>
            {open ? <ul className="space-y-0.5 py-0.5">{conversations.length ? conversations.slice(0, 12).map(row) : <li className="px-5 py-1 text-[11px] text-[#9aa4af]">暂无对话</li>}</ul> : null}
          </div>;
        })}
        <div className="group/plain mt-1 flex h-7 items-center rounded-md hover:bg-[#eeece6]"><button type="button" onClick={() => setPlainOpen((v) => !v)} className="flex min-w-0 flex-1 items-center gap-1.5 px-2.5 text-left text-[12px] font-medium text-[#526174]">{plainOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}<span>普通对话</span><span className="text-[10px] font-normal text-[#9aa4af]">{plain.length}</span></button><button type="button" onClick={() => go({ type: "new-chat", companyId: "" })} className="mr-1 rounded p-1 text-[#8995a5] opacity-0 hover:bg-white group-hover/plain:opacity-100 focus:opacity-100" aria-label="新建普通对话"><Plus className="size-3.5" /></button></div>
        {plainOpen ? <ul className="space-y-0.5 py-0.5">{plain.length ? plain.slice(0, 12).map(row) : <li className="px-5 py-1 text-[11px] text-[#9aa4af]">暂无对话</li>}</ul> : null}
      </div>

      {/* 行尾「⋯」菜单：改名 / 删除。用 fixed 定位，避免被列表的 overflow 裁掉 */}
      {menu ? (
        <>
          <div className="fixed inset-0 z-[60]" onClick={() => setMenu(null)} aria-hidden />
          <div role="menu" className="fixed z-[61] w-[132px] overflow-hidden rounded-lg border border-[#e5e2da] bg-white p-1 shadow-[0_12px_28px_rgba(24,35,49,0.18)]" style={{ top: menu.top, left: menu.left }}>
            <button type="button" role="menuitem" onClick={() => { setRenaming({ id: menu.id, value: menu.title }); setMenu(null); }} className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-[12px] text-[#182331] transition-colors hover:bg-[#f2f0eb]"><Pencil className="size-3.5 text-[#526174]" />改名</button>
            <button type="button" role="menuitem" onClick={() => void remove(menu.id, menu.title)} className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-[12px] text-[#b42318] transition-colors hover:bg-[#fdf2f0]"><Trash2 className="size-3.5" />删除</button>
          </div>
        </>
      ) : null}

      {renaming ? (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/25 p-4" onClick={() => setRenaming(null)}>
          <form onSubmit={(event) => { event.preventDefault(); void rename(); }} onClick={(event) => event.stopPropagation()} className="w-full max-w-sm rounded-xl border border-[#e5e2da] bg-white p-4 shadow-[0_20px_50px_rgba(24,35,49,0.25)]">
            <h3 className="text-sm font-semibold text-[#182331]">重命名对话</h3>
            <input autoFocus value={renaming.value} maxLength={60} onChange={(event) => setRenaming((v) => (v ? { ...v, value: event.target.value } : v))} className="mt-3 h-9 w-full rounded-lg border border-[#e5e2da] px-3 text-sm text-[#182331] outline-none focus:border-[#2f6f62]" />
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => setRenaming(null)} className="h-8 rounded-lg px-3 text-[13px] text-[#526174] hover:bg-[#f2f0eb]">取消</button>
              <button type="submit" disabled={busy || !renaming.value.trim()} className="h-8 rounded-lg bg-[#0b1220] px-3 text-[13px] font-medium text-white disabled:opacity-40">保存</button>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}

function SidebarContent({ path, me, onNavigate, onSearch }: { path: string; me: Me | null; onNavigate?: () => void; onSearch: () => void }) {
  const [moreOpen, setMoreOpen] = useState(false);
  /**
   * 侧栏红点：API管理中心的「严重及以上未处理告警」数。
   * 只在管理员登录时拉一次，且每次路由变化刷新（进管理中心处理完告警后返回，红点要消失）。
   * 拉失败就当作 0：导航是外壳，不能因为一个统计接口挂掉就显示红点或报错。
   */
  const [apiAlerts, setApiAlerts] = useState(0);
  useEffect(() => {
    if (!me?.isAdmin) {
      setApiAlerts(0);
      return;
    }
    let alive = true;
    fetch("/api/admin/api-center?section=alerts&status=open&limit=1", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { severe?: number } | null) => {
        if (alive && d) setApiAlerts(Number(d.severe ?? 0));
      })
      .catch(() => null);
    return () => {
      alive = false;
    };
  }, [me?.isAdmin, path]);
  const available = useMemo(() => NAV.filter((item) => !item.adminOnly || me?.isAdmin), [me?.isAdmin]);
  /**
   * 管理入口单独一段，常显、不折叠（老板 2026-11-20 指定）：
   * 「API管理中心」跟「管理后台」是并列的两个入口，API管理中心排在前面，且不能埋进「更多」里。
   * 所以先把 adminOnly 的项摘出来，剩下的才参与「前 4 项 + 更多」的切分。
   */
  const adminItems = available.filter((item) => item.adminOnly);
  const normalItems = available.filter((item) => !item.adminOnly);
  const primary = normalItems.slice(0, 4);
  const extra = normalItems.slice(4);
  const more = sidebarMoreLabel(moreOpen);
  /**
   * 当前该亮哪一项：取「前缀匹配里最长的那条」。
   * `/admin` 与 `/admin/api-center` 是父子路径，只按 startsWith 判断会让两个入口同时变黑，
   * 现在它们并排常显，必须只亮一个。
   */
  const activeHref = useMemo(() => {
    const hits = NAV.map((i) => i.href).filter((h) => (h === "/" ? path === "/" : path === h || path.startsWith(h + "/")));
    return hits.sort((a, b) => b.length - a.length)[0] ?? "";
  }, [path]);
  const navRows = (navItems: typeof NAV) => (
    <ul className="space-y-0.5">{navItems.map((item) => {
      const active = item.href === activeHref;
      const Icon = item.icon;
      return <li key={item.href}><Link href={item.href} onClick={onNavigate} aria-current={active ? "page" : undefined} title={item.label} className={cx("group relative flex h-[34px] items-center gap-2.5 rounded-[7px] px-2.5 text-sm transition-colors md:max-lg:justify-center md:max-lg:px-0", active ? "bg-[#0b1220] font-semibold text-white shadow-[0_5px_12px_rgba(11,18,32,0.12)]" : "text-[#526174] hover:bg-[#eeece6] hover:text-[#182331]")}><Icon className={cx("size-4 shrink-0", active ? "text-white" : "text-[#8995a5] group-hover:text-[#182331]")} strokeWidth={1.75} /><span className="md:max-lg:sr-only">{item.label}</span>{item.alertBadge === "apiAlerts" && apiAlerts > 0 && <span className="ml-auto flex items-center gap-1 md:max-lg:absolute md:max-lg:top-1 md:max-lg:right-1"><span className="size-1.5 rounded-full bg-red-500" aria-hidden /><span className="text-[11px] tabular-nums text-red-600 md:max-lg:sr-only">{apiAlerts}</span></span>}</Link></li>;
    })}</ul>
  );
  return (
    <div className="flex h-full flex-col gap-3 px-3 py-4 md:max-lg:px-2">
      <Brand />
      <CompanySwitcher onNavigate={onNavigate} />
      <button type="button" onClick={onSearch} title="搜索与跳转（⌘K）" className="flex h-[34px] items-center gap-2 rounded-lg bg-white px-2.5 text-[13px] text-[#64748b] shadow-[inset_0_0_0_1px_#e5e2da] transition-colors hover:bg-[#eeece6] hover:text-[#182331] md:max-lg:justify-center md:max-lg:px-0"><Search className="size-3.5 shrink-0" /><span className="md:max-lg:hidden">搜索</span><span className="ml-auto flex gap-0.5 opacity-70 md:max-lg:hidden"><Kbd>⌘</Kbd><Kbd>K</Kbd></span></button>
      <nav aria-label="主导航">
        {navRows(primary)}
        {moreOpen && <div className="mt-0.5 md:max-lg:hidden">{navRows(extra)}</div>}
        {/* 管理入口：常显、不折叠，API管理中心在前、管理后台在后 */}
        {adminItems.length > 0 && <div className="mt-1 border-t border-[#e5e2da] pt-1">{navRows(adminItems)}</div>}
        {/* 「更多 / 收起」放在管理后台后面（老板 2026-11-20 指定） */}
        <div className="mt-0.5 md:max-lg:hidden">
          <button type="button" onClick={() => setMoreOpen((v) => !v)} aria-expanded={more.expanded} className="mt-0.5 flex h-[34px] w-full items-center gap-2.5 rounded-[7px] px-2.5 text-sm text-[#526174] transition-colors hover:bg-[#eeece6] hover:text-[#182331]"><Ellipsis className="size-4 text-[#8995a5]" /><span>{more.label}</span></button>
        </div>
      </nav>
      <div className="min-h-0 flex-1 overflow-hidden"><ConversationHistory path={path} onNavigate={onNavigate} /></div>
      <Link href="/profile" onClick={onNavigate} title={me ? `${me.email} · ${me.credits} 积分` : "个人中心"} className="block rounded-xl border border-[#e5e2da] bg-white px-3 py-2.5 transition-colors hover:bg-[#faf9f6] md:max-lg:hidden">
        <div className="flex items-center gap-2.5"><Avatar name={me?.name || me?.email || "?"} tone="sand" /><div className="min-w-0 flex-1"><p className="truncate text-[13px] font-medium text-[#182331]">{me?.name || me?.email?.split("@")[0] || "…"}</p><p className="truncate text-[11px] text-[#718096]">{me?.email ?? ""}</p></div></div>
      </Link>
    </div>
  );
}

function AppShellInner({ children }: { children: ReactNode }) {
  const me = useMe();
  const path = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(() => setMobileOpen(false), [path]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setPaletteOpen((v) => !v); return; }
      const element = event.target as HTMLElement | null;
      const typing = element && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));
      if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const search = document.querySelector<HTMLInputElement>('[data-hotkey="search"]');
        if (search) { event.preventDefault(); search.focus(); search.select(); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="flex h-dvh overflow-hidden bg-background">
      <aside className="hidden w-16 shrink-0 border-r border-[#e5e2da] bg-[#f9f8f4] shadow-[1px_0_0_rgba(28,37,48,0.025)] md:flex md:flex-col lg:w-[252px]"><div className="min-h-0 flex-1"><SidebarContent path={path} me={me} onSearch={() => setPaletteOpen(true)} /></div><Link href="/profile" title={me ? `${me.email} · ${me.credits} 积分` : "个人中心"} className="mb-4 hidden justify-center md:max-lg:flex"><Avatar name={me?.name || me?.email || "?"} tone="sand" /></Link></aside>
      <div className={cx("fixed inset-0 z-50 md:hidden", !mobileOpen && "pointer-events-none")} aria-hidden={!mobileOpen}><div className={cx("absolute inset-0 bg-neutral-950/50 transition-opacity", mobileOpen ? "opacity-100" : "opacity-0")} onClick={() => setMobileOpen(false)} /><aside className={cx("absolute inset-y-0 left-0 w-72 border-r border-[#e5e2da] bg-[#f9f8f4] transition-[transform,visibility]", mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full")}><button onClick={() => setMobileOpen(false)} className="absolute top-4 right-3 rounded-md p-1 text-[#718096] hover:bg-[#eeece6]" aria-label="关闭导航"><X className="size-4" /></button><SidebarContent path={path} me={me} onNavigate={() => setMobileOpen(false)} onSearch={() => { setMobileOpen(false); setPaletteOpen(true); }} /></aside></div>
      <div className="flex min-w-0 flex-1 flex-col"><div className="flex h-12 shrink-0 items-center gap-2 border-b border-neutral-200 bg-surface px-3 md:hidden"><button onClick={() => setMobileOpen(true)} className="rounded-md p-1.5 text-neutral-600 hover:bg-neutral-100" aria-label="打开导航"><Menu className="size-5" /></button><Logo size={32} /><span className="ml-auto text-xs text-neutral-500 tabular-nums">{me ? `${me.credits} 积分` : ""}</span><button onClick={() => setPaletteOpen(true)} className="rounded-md p-1.5 text-neutral-600 hover:bg-neutral-100" aria-label="搜索与跳转"><Search className="size-5" /></button></div>{me?.envLabel ? <div className="shrink-0 bg-amber-500 px-3 py-1 text-center text-xs font-semibold text-black">{me.envLabel}：这里的改动和数据不影响正式版</div> : null}<AnnouncementBar /><div key={path} className="min-h-0 flex-1 animate-page-in overflow-y-auto">{children}</div></div>
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
    </div>
  );
}

export default function AppShell({ children }: { children: ReactNode }) {
  return <CompanyProvider><AppShellInner>{children}</AppShellInner></CompanyProvider>;
}
