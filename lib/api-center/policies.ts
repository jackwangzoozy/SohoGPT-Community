/**
 * 路由策略（api_routing_policies）的读写。
 *
 * 为什么单独一个文件而不是写在路由里：`tests/guard.test.ts` 规定
 * `app/api/**` 不得直接访问 `@/lib/db`、也不得调用 `asSystem()`（绕过 RLS 的口子只给白名单文件）。
 * 这是平台级配置表，本来也不该在路由里裸写 SQL —— 放这里，路由只做分发。
 */
import { and, desc, eq } from "drizzle-orm";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";

export type PolicyScope = "provider" | "step";
export type PolicyName = "priority" | "round_robin" | "rotate" | "quota_first" | "cost_first" | "manual";

export type PolicyPatch = {
  scope: PolicyScope;
  scopeKey: string;
  primaryProvider?: string;
  fallbackProvider?: string;
  policy?: PolicyName;
  note?: string;
};

/** 全部策略（最近改的在前），调度页与调度器共用 */
export async function listPolicies(limit = 100) {
  return asSystem((tx) => tx.select().from(schema.apiRoutingPolicies).orderBy(desc(schema.apiRoutingPolicies.updatedAt)).limit(limit));
}

/** 一个 scope+key 只有一条策略：存在就更新，不存在就插入（并发由唯一索引兜底） */
export async function savePolicy(input: PolicyPatch) {
  const now = new Date();
  const values = {
    primaryProvider: input.primaryProvider ?? "",
    fallbackProvider: input.fallbackProvider ?? "",
    policy: input.policy ?? "priority",
    note: (input.note ?? "").slice(0, 300),
    updatedAt: now,
  };
  await asSystem(async (tx) => {
    const [existing] = await tx
      .select({ id: schema.apiRoutingPolicies.id })
      .from(schema.apiRoutingPolicies)
      .where(and(eq(schema.apiRoutingPolicies.scope, input.scope), eq(schema.apiRoutingPolicies.scopeKey, input.scopeKey)))
      .limit(1);
    if (existing) await tx.update(schema.apiRoutingPolicies).set(values).where(eq(schema.apiRoutingPolicies.id, existing.id));
    else
      await tx.insert(schema.apiRoutingPolicies).values({
        id: crypto.randomUUID(),
        scope: input.scope,
        scopeKey: input.scopeKey,
        ...values,
      });
  });
}
