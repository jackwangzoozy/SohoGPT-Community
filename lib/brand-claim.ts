/**
 * 多品牌全局客户去重。
 *
 * 一个客户（按公司认：域名/邮箱域名/名称+国家/电话已在采集时合并）同一时间只归一个品牌跟进。
 * 别的品牌要接触它，必须满足用户设置的三条规则：
 *   - 接触过它的品牌数没到上限（maxBrandsPerCustomer）
 *   - 上一个品牌最后一次接触已过冷却期（brandCooldownDays）
 *   - 对方没有回复过任何品牌（lockOnReply 打开时，回复了就锁给那个品牌）
 * 退订/拒绝/退信走全局禁止联系名单，所有品牌都不再发（见 lib/mail.ts isSuppressed）。
 */
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";
import { linkCustomerToCompany } from "@/lib/customer-company-links";

export type Touch = { companyId: string; at: string };
export type MatrixRules = { maxBrands: number; cooldownDays: number; lockOnReply: boolean };
export type ClaimView = {
  ownerCompanyId: string;
  ownedAt: Date | null;
  touchedBy: string;
  replyIntent: string;
  stage: string;
};
export type ClaimDecision = { ok: true; relay: boolean } | { ok: false; reason: string; code: "replied" | "max_brands" | "cooldown" | "closed" };

const DAY = 24 * 60 * 60 * 1000;
const REPLIED_STAGES = new Set(["跟进中", "报价中", "成交"]);

export function rulesOf(user?: { maxBrandsPerCustomer?: number | null; brandCooldownDays?: number | null; lockOnReply?: boolean | null } | null): MatrixRules {
  const max = Number(user?.maxBrandsPerCustomer);
  const days = Number(user?.brandCooldownDays);
  return {
    maxBrands: Number.isFinite(max) && max >= 1 ? Math.floor(max) : 2,
    cooldownDays: Number.isFinite(days) && days >= 0 ? days : 30,
    lockOnReply: user?.lockOnReply !== false,
  };
}

export function parseTouches(raw: string): Touch[] {
  try {
    const parsed = JSON.parse(raw || "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((x) => x as Partial<Touch>)
      .filter((x) => typeof x.companyId === "string" && x.companyId && typeof x.at === "string")
      .map((x) => ({ companyId: x.companyId!, at: x.at! }));
  } catch {
    return [];
  }
}

export function hasReplied(c: Pick<ClaimView, "replyIntent" | "stage">) {
  const intent = (c.replyIntent || "").trim();
  return (Boolean(intent) && intent !== "自动回复") || REPLIED_STAGES.has(c.stage);
}

/** 纯函数：这个品牌现在能不能接触这个客户。 */
export function decideClaim(c: ClaimView, companyId: string, rules: MatrixRules, now = new Date()): ClaimDecision {
  if (!companyId) return { ok: true, relay: false };
  if (c.stage === "失败") return { ok: false, code: "closed", reason: "客户已结束（拒绝/退订/失败）" };
  const owner = c.ownerCompanyId || "";
  if (!owner || owner === companyId) return { ok: true, relay: false };
  if (rules.lockOnReply && hasReplied(c)) return { ok: false, code: "replied", reason: "对方已回复当前品牌，锁定给该品牌跟进" };
  const touches = parseTouches(c.touchedBy);
  const brands = new Set([owner, ...touches.map((t) => t.companyId)]);
  if (!brands.has(companyId) && brands.size >= rules.maxBrands) {
    return { ok: false, code: "max_brands", reason: `已有 ${brands.size} 个品牌接触过，达到上限 ${rules.maxBrands}` };
  }
  const ownerTimes = touches.filter((t) => t.companyId === owner).map((t) => Date.parse(t.at)).filter(Number.isFinite);
  const last = Math.max(c.ownedAt ? c.ownedAt.getTime() : 0, ...ownerTimes, 0);
  const left = last + rules.cooldownDays * DAY - now.getTime();
  if (left > 0) return { ok: false, code: "cooldown", reason: `另一个品牌在跟进，冷却期还剩 ${Math.ceil(left / DAY)} 天` };
  return { ok: true, relay: true };
}

/** 判断并加锁。只有归属没被别人同时改掉时才改成功；两个品牌同时抢，后到的会失败。 */
export async function claimCustomer(t: TenantRepos, customerId: string, companyId: string, now = new Date()): Promise<ClaimDecision> {
  if (!companyId) return { ok: true, relay: false };
  const c = await t.customers.get(customerId);
  if (!c) return { ok: false, code: "closed", reason: "客户不存在" };
  const rules = rulesOf(await t.me());
  const decision = decideClaim(c, companyId, rules, now);
  if (!decision.ok) return decision;
  await linkCustomerToCompany(t, customerId, companyId);
  if (c.ownerCompanyId === companyId) return decision;
  const changed = await t.customers.updateWhere(
    and(eq(schema.customers.id, customerId), eq(schema.customers.ownerCompanyId, c.ownerCompanyId))!,
    { ownerCompanyId: companyId, ownedAt: now },
  );
  if (!changed) return { ok: false, code: "cooldown", reason: "另一个品牌刚刚拿到这个客户" };
  return decision;
}

/** 真正发出后记一笔接触（同一品牌只保留最近一次）。 */
export async function recordTouch(t: TenantRepos, customerId: string, companyId: string, at = new Date()) {
  if (!companyId) return;
  const c = await t.customers.get(customerId);
  if (!c) return;
  await linkCustomerToCompany(t, customerId, companyId);
  const touches = parseTouches(c.touchedBy).filter((x) => x.companyId !== companyId);
  touches.push({ companyId, at: at.toISOString() });
  await t.customers.update(customerId, {
    touchedBy: JSON.stringify(touches.slice(-20)),
    ...(c.ownerCompanyId ? {} : { ownerCompanyId: companyId, ownedAt: at }),
  });
}
