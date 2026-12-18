/**
 * 获客成本归因：把一次请求的费用记到「产出物」上（客户 / 邮箱 / 决策人）。
 *
 * 为什么账本之外还要这张表：账本记的是「谁花了多少钱」，回答不了「这笔钱换来了哪个客户」。
 * 获客成本（CPQC / CPCE / CPDM）要的是后者，所以出一行归因，但**不重复计费**——
 * 金额仍然只以账本为准，这里只做归因映射（cost_usd 是分摊值，不是第二本账）。
 *
 * 去重靠唯一索引 (kind, entity_id, request_id)：同一次请求给同一个客户只记一次，
 * 重试或多路径命中都不会把成本算两遍。
 */
import { log } from "@/lib/logger";
import { asSystem } from "@/lib/tenancy";
import { schema } from "@/lib/db";

export type AttributionInput = {
  tenantId?: string;
  campaignId?: string;
  stepId?: string;
  providerId: string;
  accountId?: string;
  requestId?: string;
  /** company = 拿到一个合格公司；email = 拿到一个可联系邮箱；person = 拿到一个有效决策人 */
  kind: "company" | "email" | "person";
  entityId: string;
  country?: string;
  costUsd?: number;
};

/** 记一条归因。失败只写日志：统计缺一行可以让成本偏高，但绝不能让业务主路径报错。 */
export async function attributeCost(input: AttributionInput) {
  if (!input.entityId) return;
  try {
    await asSystem((tx) =>
      tx
        .insert(schema.apiCostAttributions)
        .values({
          id: crypto.randomUUID(),
          tenantId: input.tenantId ?? "",
          campaignId: input.campaignId ?? "",
          stepId: input.stepId ?? "",
          providerId: input.providerId,
          accountId: input.accountId ?? "",
          requestId: input.requestId ?? "",
          kind: input.kind,
          entityId: input.entityId,
          country: input.country ?? "",
          costUsd: Math.max(0, Number(input.costUsd ?? 0)),
          createdAt: new Date(),
        })
        // 同一请求 + 同一产出只记一次：onConflictDoNothing 需要命中部分唯一索引的列组合，
        // 用显式 target 更稳（部分索引的 where 条件由数据库自己判断）
        .onConflictDoNothing(),
    );
  } catch (e) {
    log.warn("[cost] 归因写入失败（不影响业务）", { kind: input.kind, entityId: input.entityId, message: String((e as Error)?.message ?? e).slice(0, 160) });
  }
}
