import { schema, type Tx } from "@/lib/db";
import { asSystem, inTenant, scopedTransactions } from "@/lib/tenancy";
import { desc, eq, sql } from "drizzle-orm";

/**
 * 计价对齐 sohobot：1 积分 ≈ ¥0.07。
 * - 对话：累计每 1 万 tokens 扣 1 积分（CREDIT_TOKENS_PER_CREDIT）
 * - 托管：每写出一封开发信扣 CREDIT_PER_LEAD（默认 10）
 * - 采集：Apify 实际花费 $1 = ACTOR_CREDITS_PER_USD（默认 100）积分
 * 套餐只在套餐表为空时写入；已有的套餐在管理后台改。
 */
export const DEFAULT_PACKAGES = [
  { id: "pkg-starter", name: "入门包", credits: 1000, priceCents: 7000 },
  { id: "pkg-standard", name: "标准包", credits: 3000, priceCents: 19800 },
  { id: "pkg-pro", name: "专业包", credits: 10000, priceCents: 59800 },
  { id: "pkg-flagship", name: "旗舰包", credits: 30000, priceCents: 158000 },
];

function envInt(name: string, fallback: number, min = 0) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

/** 新用户注册赠送的积分。 */
export const signupCredits = () => envInt("SIGNUP_CREDITS", 1000);

/** 多少 tokens 折 1 积分。 */
export const tokensPerCredit = () => envInt("CREDIT_TOKENS_PER_CREDIT", 10_000, 1);

/**
 * 对话按累计 tokens 扣分（和 sohobot 一致）：
 * 本次扣分 = floor((此前累计 + 本次)/N) − floor(此前累计/N)。零头留到下次，不会每次都向上取整多扣。
 */
export function chatCreditsFor(tokensBefore: number, tokens: number, per = tokensPerCredit()) {
  const before = Math.max(0, Math.floor(tokensBefore || 0));
  const now = Math.max(0, Math.floor(tokens || 0));
  return Math.floor((before + now) / per) - Math.floor(before / per);
}

/** 套餐表是全局配置（非租户数据），首次访问时写入默认值 */
export async function ensurePackages() {
  return asSystem(async (tx) => {
    const existing = await tx.select().from(schema.creditPackages);
    if (existing.length) return existing;
    await tx
      .insert(schema.creditPackages)
      .values(DEFAULT_PACKAGES.map((p) => ({ ...p, active: true })))
      .onConflictDoNothing();
    return tx.select().from(schema.creditPackages);
  });
}

/**
 * 原子加积分 + 记流水。必须在调用方的事务里执行（支付回调 / 兑换码），
 * 让“订单置为已支付 / 兑换码置为已用”与“加积分”同生共死。
 */
export async function addCredits(
  tx: Tx,
  userId: string,
  delta: number,
  kind: "recharge" | "redeem" | "refund" | "gift" | "admin",
  note: string,
) {
  if (!Number.isInteger(delta) || delta <= 0) throw Object.assign(new Error("积分数量无效"), { status: 400 });
  const [u] = await tx
    .update(schema.users)
    .set({ credits: sql`${schema.users.credits} + ${delta}` })
    .where(eq(schema.users.id, userId))
    .returning({ credits: schema.users.credits });
  if (!u) throw Object.assign(new Error("用户不存在"), { status: 404 });
  await tx.insert(schema.transactions).values({
    id: crypto.randomUUID(),
    userId,
    kind,
    delta,
    balanceAfter: u.credits,
    note,
    createdAt: new Date(),
  });
  return { balance: u.credits, added: delta };
}

/**
 * 原子扣积分：余额不足时返回 false。
 * `credits >= amount` 写在 UPDATE 条件里，由数据库行锁保证并发下不会扣成负数。
 */
export async function spendCredits(userId: string, amount: number, note: string, tx?: Tx): Promise<boolean> {
  if (!Number.isInteger(amount) || amount <= 0) return false;
  const run = async (t: Tx) => {
    const [u] = await t
      .update(schema.users)
      .set({ credits: sql`${schema.users.credits} - ${amount}` })
      .where(sql`${schema.users.id} = ${userId} and ${schema.users.credits} >= ${amount}`)
      .returning({ credits: schema.users.credits });
    if (!u) return false;
    await t.insert(schema.transactions).values({
      id: crypto.randomUUID(),
      userId,
      kind: "spend",
      delta: -amount,
      balanceAfter: u.credits,
      note,
      createdAt: new Date(),
    });
    return true;
  };
  return tx ? run(tx) : inTenant(userId, run);
}

export async function ledger(userId: string) {
  return scopedTransactions(userId).list({ orderBy: desc(schema.transactions.createdAt) });
}

/**
 * 管理员手动调整积分：正数加、负数扣（最多扣到 0），记一条 admin 流水。
 */
export async function adminAdjustCredits(userId: string, delta: number, note: string) {
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 10_000_000) throw Object.assign(new Error("积分数量无效"), { status: 400 });
  return asSystem(async (tx) => {
    const [cur] = await tx.select({ credits: schema.users.credits }).from(schema.users).where(eq(schema.users.id, userId));
    if (!cur) throw Object.assign(new Error("用户不存在"), { status: 404 });
    const applied = delta > 0 ? delta : -Math.min(cur.credits, -delta);
    if (applied === 0) return { balance: cur.credits, applied: 0 };
    const [u] = await tx
      .update(schema.users)
      .set({ credits: sql`${schema.users.credits} + ${applied}` })
      .where(eq(schema.users.id, userId))
      .returning({ credits: schema.users.credits });
    await tx.insert(schema.transactions).values({
      id: crypto.randomUUID(),
      userId,
      kind: "admin",
      delta: applied,
      balanceAfter: u!.credits,
      note: note.trim().slice(0, 200) || (applied > 0 ? "管理员赠送" : "管理员扣减"),
      createdAt: new Date(),
    });
    return { balance: u!.credits, applied };
  });
}
