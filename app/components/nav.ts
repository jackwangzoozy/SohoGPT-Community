import {
  BookOpen,
  Building2,
  ChartColumn,
  Clock,
  FolderOpen,
  KeyRound,
  Mail,
  MessageSquare,
  Rocket,
  ShieldCheck,
  SquareKanban,
  UserRound,
  type LucideIcon,
} from "lucide-react";

/** 主导航（侧栏与命令面板共用）。keywords 用于命令面板搜索：拼音首字母 + 英文 */
export const NAV: {
  href: string;
  label: string;
  icon: LucideIcon;
  group: "work" | "account";
  keywords: string;
  adminOnly?: boolean;
  /** 侧栏红点：只给「严重及以上未处理告警」用，提醒/警告不打扰 */
  alertBadge?: "apiAlerts";
}[] = [
  { href: "/", label: "AI 对话", icon: MessageSquare, group: "work", keywords: "ai dh duihua chat" },
  { href: "/autopilot", label: "托管模式", icon: Rocket, group: "work", keywords: "tg tuoguan autopilot" },
  { href: "/tasks", label: "自动任务", icon: Clock, group: "work", keywords: "zdrw renwu tasks schedule" },
  { href: "/dashboard", label: "客户看板", icon: SquareKanban, group: "work", keywords: "khkb kehu kanban crm customer" },
  { href: "/emails", label: "邮件管理", icon: Mail, group: "work", keywords: "yj youjian mail email" },
  { href: "/stats", label: "数据统计", icon: ChartColumn, group: "work", keywords: "sjtj tongji stats" },
  { href: "/settings", label: "公司管理", icon: Building2, group: "account", keywords: "wdgs gongsi guanli dangan company settings smtp" },
  { href: "/resources", label: "资源库", icon: FolderOpen, group: "account", keywords: "zyk ziyuan files resources" },
  { href: "/profile", label: "个人中心", icon: UserRound, group: "account", keywords: "grzx jifen chongzhi profile credits" },
  { href: "/docs", label: "文档中心", icon: BookOpen, group: "account", keywords: "wd wendang docs help" },
  // 管理入口两项并列，API管理中心排在管理后台前面（老板 2026-11-20 指定）
  { href: "/admin/api-center", label: "API管理中心", icon: KeyRound, group: "account", keywords: "api apikey guanli zhongxin key", adminOnly: true, alertBadge: "apiAlerts" },
  { href: "/admin", label: "管理后台", icon: ShieldCheck, group: "account", keywords: "gl houtai admin", adminOnly: true },
];
