"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import AppShell from "./AppShell";

/**
 * 外壳闸门：AppShell 只在根布局挂一次，切页时不再卸载重建。
 *
 * 之前每个页面各自包一层 <AppShell>，路由一变整棵侧栏就卸载重挂：
 * 侧栏高度、折叠状态、命令面板、公告横幅、头像卡片全部重来一遍，看着就是“闪”。
 * 提到 app/layout.tsx 后，AppShell 只有首次进站挂载一次，之后切页只换里面那层 children。
 *
 * 登录/注册/重置密码不用外壳（它们走 AuthLayout），这里按路径放过。
 */
const BARE_PATHS = ["/login", "/register", "/reset-password"];

export default function ShellGate({ children }: { children: ReactNode }) {
  const path = usePathname() || "/";
  if (BARE_PATHS.some((p) => path === p || path.startsWith(`${p}/`))) {
    return <>{children}</>;
  }
  return <AppShell>{children}</AppShell>;
}
