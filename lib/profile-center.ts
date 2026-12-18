import { desc } from "drizzle-orm";
import { creditAction, profileMetrics } from "@/lib/credit-actions";
import { schema, type TenantRepos } from "@/lib/tenancy";

/**
 * 纯函数（sidebarMoreLabel / profileMetrics / creditAction）已移到 `lib/credit-actions.ts`：
 * 客户端组件要用它们，而这个文件顶层 import 了 lib/tenancy，客户端一引用就会把
 * next/headers、postgres 打进浏览器包。这里保留再导出，服务端老调用点不用改。
 */
export { creditAction, profileMetrics, sidebarMoreLabel } from "@/lib/credit-actions";

/** 个人中心一次读取资料、四项数字与明细，确保首屏数字来自同一时点、同一口径。 */
export async function loadProfileCenter(t: TenantRepos) {
  const [user, transactions, conversationCount] = await Promise.all([
    t.me(),
    t.transactions.list({ orderBy: desc(schema.transactions.createdAt) }),
    t.conversations.count(),
  ]);
  if (!user) return null;

  return {
    profile: {
      email: user.email,
      name: user.name,
      company: user.company,
      position: user.position,
    },
    metrics: profileMetrics(user, transactions, conversationCount),
    transactions: transactions.slice(0, 100).map((transaction) => ({
      ...transaction,
      ...creditAction(transaction),
    })),
  };
}
