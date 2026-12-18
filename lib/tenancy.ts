/**
 * 多租户数据访问层（唯一入口）。
 *
 * 规则：
 * 1. app/api/** 不直接 import "@/lib/db"，只能通过本文件访问数据（tests/guard.test.ts 会检查）。
 * 2. 每个租户查询都自动带上 `user_id = 当前用户`（应用层过滤）；
 *    同时在事务里设置 app.user_id 并切换到 sohobot_app 角色，让 Postgres RLS 再兜底一次。
 * 3. 跨租户的操作（登录查邮箱、支付回调、兑换码、worker 扫描）必须显式走 asSystem()，便于审计。
 */
import { and, count as countFn, eq, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { db, schema, type Tx } from "@/lib/db";
import { TENANT_ROLE } from "@/lib/db/roles";
import { log } from "@/lib/logger";
import { userIdFromRequest } from "@/lib/auth";

/** 受 RLS 约束的数据库角色（迁移 0001_rls.sql 创建） */
export { TENANT_ROLE };

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const httpError = (status: number, message: string, extra?: Record<string, unknown>) =>
  new HttpError(status, message, extra);

/** 从 Cookie 解出 userId；未登录抛 401 */
export async function requireUser(req?: Request): Promise<string> {
  const uid = await userIdFromRequest(req);
  if (!uid) throw new HttpError(401, "未登录");
  return uid;
}

/* ---------------- 事务：租户 / 系统 ---------------- */

/**
 * 租户事务里的「权限缺失」不该被当成普通业务失败。
 *
 * 典型事故：新建的租户表在迁移里漏了 `GRANT ... TO sohobot_app`，租户事务一查就 permission denied，
 * 而调用点常常 `catch` 成「缓存读不出来」「没有数据」这类业务结论 —— 功能静默失效，翻很久代码才发现。
 * 这里在错误抛出去之前先记一条能直接照做的日志（表名 + 该补哪句 SQL），上游再 catch 也留下了痕迹。
 * 不改错误类型，避免影响各调用点的判断。
 */
function diagnoseTenantError(e: unknown) {
  const err = e as { code?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  const pgCode = err?.cause?.code || err?.code || "";
  const message = String(err?.cause?.message || err?.message || "");
  if (pgCode !== "42501" && !/permission denied|row-level security/i.test(message)) return;
  const table = /(?:for table|on table|relation)\s+"?([a-z0-9_]+)"?/i.exec(message)?.[1] || "";
  log.error("租户事务缺少表权限：给新表补 GRANT 并确认有 RLS 策略（见 docs/TENANCY.md）", {
    table: table || "(未识别)",
    sql: table ? `GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO ${TENANT_ROLE};` : "",
    detail: message.split("\n")[0]!.slice(0, 200),
  });
}

/**
 * 在租户事务里执行：SET LOCAL app.user_id + SET LOCAL ROLE sohobot_app。
 * 即使连接串用了高权限账号，事务内也会降权到受 RLS 约束的角色。
 */
export async function inTenant<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!userId) throw new HttpError(401, "未登录");
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('app.user_id', ${userId}, true), set_config('role', ${TENANT_ROLE}, true)`,
      );
      return fn(tx);
    });
  } catch (e) {
    diagnoseTenantError(e);
    throw e;
  }
}

/**
 * 系统级访问（绕过 RLS）。只允许用于：登录/注册查用户、支付回调、兑换码、worker 跨租户扫描。
 * 新增调用点请在代码评审里单独说明理由。
 */
export async function asSystem<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}

/* ---------------- 按租户收敛的 CRUD ---------------- */

type OwnedTable =
  | typeof schema.companies
  | typeof schema.smtpAccounts
  | typeof schema.imapAccounts
  | typeof schema.conversations
  | typeof schema.messages
  | typeof schema.files
  | typeof schema.leadAssessments
  | typeof schema.customers
  | typeof schema.customerCompanyLinks
  | typeof schema.campaigns
  | typeof schema.campaignEvents
  | typeof schema.scheduledTasks
  | typeof schema.scheduledTaskRuns
  | typeof schema.emails
  | typeof schema.collectors
  | typeof schema.runs
  | typeof schema.suppressed
  | typeof schema.orders
  | typeof schema.transactions
  | typeof schema.toolConfirmations
  | typeof schema.customerEvents
  | typeof schema.announcementDismissals
  | typeof schema.actorRuns
  | typeof schema.leadSources
  | typeof schema.userActors
  | typeof schema.leadResearches
  | typeof schema.campaignUnits
  | typeof schema.campaignJobs
  | typeof schema.campaignRounds
  | typeof schema.crawlCache
  | typeof schema.batchDraftJobs
  | typeof schema.batchResearchJobs
  | typeof schema.batchResearchItems
  | typeof schema.batchMemberships
  | typeof schema.batchDraftItems;

type Row<T extends OwnedTable> = T["$inferSelect"];
type NewRow<T extends OwnedTable> = Omit<T["$inferInsert"], "userId">;
type Patch<T extends OwnedTable> = Partial<Omit<T["$inferInsert"], "userId" | "id">>;

export type ListOptions = {
  where?: SQL;
  orderBy?: SQL | PgColumn | (SQL | PgColumn)[];
  limit?: number;
  offset?: number;
};

/** 运行时再剥一次 userId/id，防止 `{...body}` 之类的批量赋值把归属改掉 */
function stripOwner(patch: Record<string, unknown>) {
  const rest: Record<string, unknown> = { ...patch };
  delete rest.userId;
  delete rest.id;
  return rest;
}

export function scoped<T extends OwnedTable>(table: T, userId: string, ex?: Tx) {
  const t = table as unknown as PgTable & { id: PgColumn; userId: PgColumn };
  const run = <R>(fn: (tx: Tx) => Promise<R>) => (ex ? fn(ex) : inTenant(userId, fn));
  const mine = (extra?: SQL) => and(eq(t.userId, userId), extra);

  return {
    /** 当前用户的全部/过滤后的行 */
    list(o: ListOptions = {}): Promise<Row<T>[]> {
      return run(async (tx) => {
        let q = tx.select().from(t).where(mine(o.where)).$dynamic();
        if (o.orderBy) q = q.orderBy(...(Array.isArray(o.orderBy) ? o.orderBy : [o.orderBy]));
        if (o.limit) q = q.limit(o.limit);
        if (o.offset) q = q.offset(o.offset);
        return (await q) as unknown as Row<T>[];
      });
    },

    /** 按 id 取一行；不是自己的 → undefined（调用方返回 404，不区分“不存在”和“无权”） */
    get(id: string): Promise<Row<T> | undefined> {
      return run(async (tx) => {
        const rows = await tx.select().from(t).where(mine(eq(t.id, id))).limit(1);
        return rows[0] as unknown as Row<T> | undefined;
      });
    },

    /** 按条件取第一行 */
    find(where: SQL): Promise<Row<T> | undefined> {
      return run(async (tx) => {
        const rows = await tx.select().from(t).where(mine(where)).limit(1);
        return rows[0] as unknown as Row<T> | undefined;
      });
    },

    count(where?: SQL): Promise<number> {
      return run(async (tx) => {
        const [r] = await tx.select({ n: countFn() }).from(t).where(mine(where));
        return r?.n ?? 0;
      });
    },

    /** 插入：userId 永远取当前用户，忽略传入值 */
    insert(values: NewRow<T> | NewRow<T>[], opts?: { onConflictDoNothing?: boolean }): Promise<void> {
      const list = (Array.isArray(values) ? values : [values]).map((v) => ({
        ...(v as Record<string, unknown>),
        userId,
      }));
      if (!list.length) return Promise.resolve();
      return run(async (tx) => {
        // 0124：唯一键冲突让整条事务进入 aborted 状态，catch 救不回来；
        // 需要幂等插入的调用方显式要 ON CONFLICT DO NOTHING（默认行为不变）。
        const q = tx.insert(t).values(list as T["$inferInsert"][]);
        if (opts?.onConflictDoNothing) await q.onConflictDoNothing();
        else await q;
      });
    },

    /** 按 id 更新自己的一行；返回是否命中 */
    update(id: string, patch: Patch<T>): Promise<boolean> {
      return this.updateWhere(eq(t.id, id), patch).then((n) => n > 0);
    },

    /** 按条件更新自己的行；返回命中行数 */
    updateWhere(where: SQL, patch: Patch<T>): Promise<number> {
      const set = stripOwner(patch as Record<string, unknown>);
      return run(async (tx) => {
        const rows = await tx
          .update(t)
          .set(set as Patch<T>)
          .where(mine(where))
          .returning({ id: t.id });
        return rows.length;
      });
    },

    /** 按 id 删除自己的一行；返回是否命中 */
    remove(id: string): Promise<boolean> {
      return this.removeWhere(eq(t.id, id)).then((n) => n > 0);
    },

    removeWhere(where: SQL): Promise<number> {
      return run(async (tx) => {
        const rows = await tx.delete(t).where(mine(where)).returning({ id: t.id });
        return rows.length;
      });
    },
  };
}

export type Scoped<T extends OwnedTable> = ReturnType<typeof scoped<T>>;

/* 各实体的快捷入口：scopedCustomers(uid).list() … */
export const scopedCompanies = (uid: string, ex?: Tx) => scoped(schema.companies, uid, ex);
export const scopedSmtpAccounts = (uid: string, ex?: Tx) => scoped(schema.smtpAccounts, uid, ex);
export const scopedImapAccounts = (uid: string, ex?: Tx) => scoped(schema.imapAccounts, uid, ex);
export const scopedConversations = (uid: string, ex?: Tx) => scoped(schema.conversations, uid, ex);
export const scopedMessages = (uid: string, ex?: Tx) => scoped(schema.messages, uid, ex);
export const scopedFiles = (uid: string, ex?: Tx) => scoped(schema.files, uid, ex);
export const scopedCustomers = (uid: string, ex?: Tx) => scoped(schema.customers, uid, ex);
export const scopedCampaigns = (uid: string, ex?: Tx) => scoped(schema.campaigns, uid, ex);
export const scopedCampaignEvents = (uid: string, ex?: Tx) => scoped(schema.campaignEvents, uid, ex);
export const scopedScheduledTasks = (uid: string, ex?: Tx) => scoped(schema.scheduledTasks, uid, ex);
export const scopedScheduledTaskRuns = (uid: string, ex?: Tx) => scoped(schema.scheduledTaskRuns, uid, ex);
export const scopedEmails = (uid: string, ex?: Tx) => scoped(schema.emails, uid, ex);
export const scopedCollectors = (uid: string, ex?: Tx) => scoped(schema.collectors, uid, ex);
export const scopedRuns = (uid: string, ex?: Tx) => scoped(schema.runs, uid, ex);
export const scopedSuppressed = (uid: string, ex?: Tx) => scoped(schema.suppressed, uid, ex);
export const scopedOrders = (uid: string, ex?: Tx) => scoped(schema.orders, uid, ex);
export const scopedTransactions = (uid: string, ex?: Tx) => scoped(schema.transactions, uid, ex);
export const scopedConfirmations = (uid: string, ex?: Tx) => scoped(schema.toolConfirmations, uid, ex);
export const scopedCustomerEvents = (uid: string, ex?: Tx) => scoped(schema.customerEvents, uid, ex);
export const scopedCustomerCompanyLinks = (uid: string, ex?: Tx) => scoped(schema.customerCompanyLinks, uid, ex);
export const scopedDismissals = (uid: string, ex?: Tx) => scoped(schema.announcementDismissals, uid, ex);
export const scopedActorRuns = (uid: string, ex?: Tx) => scoped(schema.actorRuns, uid, ex);
export const scopedLeadSources = (uid: string, ex?: Tx) => scoped(schema.leadSources, uid, ex);
export const scopedUserActors = (uid: string, ex?: Tx) => scoped(schema.userActors, uid, ex);
export const scopedLeadResearches = (uid: string, ex?: Tx) => scoped(schema.leadResearches, uid, ex);
export const scopedCampaignUnits = (uid: string, ex?: Tx) => scoped(schema.campaignUnits, uid, ex);
export const scopedCampaignJobs = (uid: string, ex?: Tx) => scoped(schema.campaignJobs, uid, ex);
export const scopedCampaignRounds = (uid: string, ex?: Tx) => scoped(schema.campaignRounds, uid, ex);
export const scopedCrawlCache = (uid: string, ex?: Tx) => scoped(schema.crawlCache, uid, ex);

function repos(userId: string, ex?: Tx) {
  return {
    userId,
    companies: scopedCompanies(userId, ex),
    smtpAccounts: scopedSmtpAccounts(userId, ex),
    imapAccounts: scopedImapAccounts(userId, ex),
    conversations: scopedConversations(userId, ex),
    messages: scopedMessages(userId, ex),
    files: scopedFiles(userId, ex),
    customers: scopedCustomers(userId, ex),
    leadAssessments: scoped(schema.leadAssessments, userId, ex),
    /** 批量起草服务端队列（0119）：任务与逐客户条目 */
    batchDraftJobs: scoped(schema.batchDraftJobs, userId, ex),
    batchMemberships: scoped(schema.batchMemberships, userId, ex),
    batchDraftItems: scoped(schema.batchDraftItems, userId, ex),
    /** 人工批量背调（0059）：任务与逐客户条目 */
    batchResearchJobs: scoped(schema.batchResearchJobs, userId, ex),
    batchResearchItems: scoped(schema.batchResearchItems, userId, ex),
    customerCompanyLinks: scopedCustomerCompanyLinks(userId, ex),
    campaigns: scopedCampaigns(userId, ex),
    campaignEvents: scopedCampaignEvents(userId, ex),
    scheduledTasks: scopedScheduledTasks(userId, ex),
    scheduledTaskRuns: scopedScheduledTaskRuns(userId, ex),
    emails: scopedEmails(userId, ex),
    collectors: scopedCollectors(userId, ex),
    runs: scopedRuns(userId, ex),
    suppressed: scopedSuppressed(userId, ex),
    orders: scopedOrders(userId, ex),
    transactions: scopedTransactions(userId, ex),
    toolConfirmations: scopedConfirmations(userId, ex),
    customerEvents: scopedCustomerEvents(userId, ex),
    actorRuns: scopedActorRuns(userId, ex),
    leadSources: scopedLeadSources(userId, ex),
    userActors: scopedUserActors(userId, ex),
    leadResearches: scopedLeadResearches(userId, ex),
    campaignUnits: scopedCampaignUnits(userId, ex),
    campaignJobs: scopedCampaignJobs(userId, ex),
    campaignRounds: scopedCampaignRounds(userId, ex),
    crawlCache: scopedCrawlCache(userId, ex),
    /** 当前用户自己的 users 行（RLS：只能看/改 id = 自己） */
    me: async () => {
      const read = async (tx: Tx) =>
        (await tx.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1))[0];
      return ex ? read(ex) : inTenant(userId, read);
    },
    /** 只允许用户修改自己的公开资料；登录邮箱、密码、积分和租户规则不从这里改。 */
    updateMe: async (patch: { name: string; company: string; position: string }) => {
      const write = async (tx: Tx) => {
        const [updated] = await tx
          .update(schema.users)
          .set(patch)
          .where(eq(schema.users.id, userId))
          .returning({ name: schema.users.name, company: schema.users.company, position: schema.users.position });
        return updated;
      };
      return ex ? write(ex) : inTenant(userId, write);
    },
  };
}

export type TenantRepos = ReturnType<typeof repos>;

/** 一次拿到当前用户的全部实体仓库；传 tx 时所有操作共用这个租户事务 */
export function tenant(userId: string, ex?: Tx) {
  return {
    ...repos(userId, ex),
    /** 多步操作放进同一个租户事务：t.atomic(async (s) => { await s.customers.update(...) }) */
    atomic: <R>(fn: (s: TenantRepos, tx: Tx) => Promise<R>): Promise<R> =>
      ex ? fn(repos(userId, ex), ex) : inTenant(userId, (tx) => fn(repos(userId, tx), tx)),
  };
}

export type Tenant = ReturnType<typeof tenant>;

/* ---------------- 路由包装 ---------------- */

type RouteCtx<P> = { params: Promise<P> };

/** 数据库/驱动层的异常：消息里带 SQL 和参数，不能原样给用户看。 */
export function isInternalError(e: unknown) {
  const err = e as { name?: string; query?: unknown; message?: string; cause?: unknown } | null;
  if (!err || typeof err !== "object") return false;
  return (
    "query" in err ||
    /Query|Postgres|Drizzle/i.test(err.name || "") ||
    /^Failed query:|\bselect\b.+\bfrom\b|\binsert into\b|\bupdate\b.+\bset\b/i.test(err.message || "")
  );
}

/** 写日志用的脱敏摘要：只留类型、错误码、首行信息和不含参数的 SQL，不记参数（里面有邮箱等用户数据）。 */
export function describeError(e: unknown) {
  const err = (e ?? {}) as { name?: string; message?: string; query?: string; cause?: { code?: string; message?: string; name?: string } };
  return {
    name: err.name || typeof e,
    pgState: err.cause?.code,
    message: String(err.message || "").split("\n")[0]!.replace(/\bparams:.*$/i, "").slice(0, 300),
    cause: err.cause ? `${err.cause.name || ""} ${String(err.cause.message || "").split("\n")[0]!.slice(0, 200)}`.trim() : undefined,
    query: typeof err.query === "string" ? err.query.replace(/\s+/g, " ").slice(0, 400) : undefined,
  };
}

/**
 * 路由自己 catch 时用：校验错误给第一条提示；带 status 的业务错误照原样；
 * 数据库等内部异常只回“服务器出错”，详情脱敏后写日志；其它普通错误按 fallbackStatus 回原消息。
 */
export function safeErrorResponse(e: unknown, fallbackStatus = 500, fallback = "操作失败"): Response {
  const err = e as { status?: number; message?: string; issues?: { message: string }[] };
  if (err?.issues?.length) return Response.json({ error: err.issues[0]?.message ?? "参数错误" }, { status: 400 });
  if (isInternalError(e)) {
    log.error("api internal error", describeError(e));
    return Response.json({ error: "服务器出错了，请稍后再试；问题已记录" }, { status: 500 });
  }
  if (e instanceof HttpError || typeof err?.status === "number") return errorResponse(e);
  return Response.json({ error: err?.message || fallback }, { status: fallbackStatus });
}

export function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return Response.json({ error: e.message, ...e.extra }, { status: e.status });
  const err = e as { status?: number; message?: string; issues?: { message: string }[] };
  if (err.issues?.length) return Response.json({ error: err.issues[0]?.message ?? "参数错误" }, { status: 400 });
  if (typeof err.status === "number") {
    return Response.json({ error: err.message ?? "操作失败" }, { status: err.status });
  }
  log.error("api unhandled", describeError(e));
  return Response.json({ error: "服务器出错了，请稍后再试；问题已记录" }, { status: 500 });
}

/**
 * 登录态路由：自动 requireUser + 统一错误处理，handler 拿到的 t 只能访问当前用户数据。
 *   export const GET = authed(async ({ t, req }) => Response.json(await t.customers.list()));
 */
export function authed<P = Record<string, never>>(
  handler: (c: { uid: string; t: Tenant; req: Request; params: P }) => Promise<Response>,
) {
  return async (req: Request, ctx: RouteCtx<P>): Promise<Response> => {
    try {
      const uid = await requireUser(req);
      const params = ctx?.params ? await ctx.params : ({} as P);
      return await handler({ uid, t: tenant(uid), req, params });
    } catch (e) {
      return errorResponse(e);
    }
  };
}

/** 无需登录的路由（登录/注册/支付回调）：只做统一错误处理 */
export function open<P = Record<string, never>>(
  handler: (c: { req: Request; params: P }) => Promise<Response>,
) {
  return async (req: Request, ctx: RouteCtx<P>): Promise<Response> => {
    try {
      const params = ctx?.params ? await ctx.params : ({} as P);
      return await handler({ req, params });
    } catch (e) {
      return errorResponse(e);
    }
  };
}

export { schema };
