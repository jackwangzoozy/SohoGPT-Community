import postgres from "postgres";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { acquirePgliteLock, type PgliteLock } from "@/lib/pglite-lock";
import { reconcileTenantAccess } from "./tenant-access";
import * as schema from "./schema";

/**
 * 数据库连接（Postgres 方言）。
 * - 设置了 DATABASE_URL：连真实 Postgres（生产 / docker compose）。
 * - 未设置：使用嵌入式 PGlite（本地开发、测试），数据目录默认 ./data/pglite；
 *   PGLITE_DIR=memory:// 表示纯内存（测试用）。
 * 两种模式共用 schema.ts 与 drizzle/ 下的迁移，SQL 行为一致。
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** db 或事务，二者都能执行查询 */
export type Executor = Db | Tx;

type Conn = {
  kind: "postgres" | "pglite";
  db: Db;
  migrate: () => Promise<void>;
  close: () => Promise<void>;
  releaseLock?: () => void;
};

const migrationsFolder = () => process.env.MIGRATIONS_DIR || join(process.cwd(), "drizzle");

function connect(): Conn {
  const url = process.env.DATABASE_URL;
  if (url) {
    const client = postgres(url, {
      max: Number(process.env.DATABASE_POOL_MAX || 10),
      idle_timeout: 30,
      onnotice: () => {},
    });
    const db = drizzlePostgres(client, { schema });
    // drizzle 把时间类型的序列化改成了“原样传”，这样裸 sql`` 里直接插入的 Date 会让 postgres-js 报
    // “The "string" argument must be of type string … Received an instance of Date”。
    // 这里只把 Date 转成 ISO 字符串，其余值（drizzle 已转好的字符串）原样传，语义不变。
    const dateToIso = (v: unknown) => (v instanceof Date ? v.toISOString() : v);
    const serializers = client.options.serializers as unknown as Record<string, (v: unknown) => unknown>;
    for (const type of ["1184", "1114", "1082"]) serializers[type] = dateToIso;
    return {
      kind: "postgres",
      db,
      // 用 advisory lock 串行化迁移：多个进程（测试并发 / 生产多实例同时启动）不会同时建表、应用迁移
      migrate: async () => {
        const LOCK_KEY = 727001;
        await client`select pg_advisory_lock(${LOCK_KEY})`;
        try {
          await migratePostgres(db, { migrationsFolder: migrationsFolder() });
        } finally {
          await client`select pg_advisory_unlock(${LOCK_KEY})`;
        }
      },
      close: () => client.end({ timeout: 5 }),
    };
  }

  const dir = process.env.PGLITE_DIR || join(process.cwd(), "data", "pglite");
  const memory = dir === "memory://";
  let lock: PgliteLock | undefined;
  if (!memory) {
    mkdirSync(dir, { recursive: true });
    lock = acquirePgliteLock(dir);
    console.warn(
      `[db] 使用嵌入式 PGlite（${dir}）。该目录已加锁，请不要再启动第二个进程读写它，否则可能损坏数据。多连接请设置 DATABASE_URL。`,
    );
  }
  const client = memory ? new PGlite() : new PGlite(dir);
  const db = drizzlePglite(client, { schema });
  const releaseLock = () => {
    lock?.release();
    lock = undefined;
  };
  process.once("exit", releaseLock);
  return {
    kind: "pglite",
    db,
    migrate: () => migratePglite(db, { migrationsFolder: migrationsFolder() }),
    close: async () => {
      releaseLock();
      await client.close();
    },
    releaseLock,
  };
}

/**
 * 进程内单例：Next.js 会把 instrumentation 与路由分别打包，
 * 放在 globalThis 上保证同一进程只有一个连接池（PGlite 也只能被一个实例打开）。
 */
const g = globalThis as unknown as { __sohobotDb?: Conn; __sohobotMigrated?: Promise<void> };

function conn(): Conn {
  if (!g.__sohobotDb) g.__sohobotDb = connect();
  return g.__sohobotDb;
}

/** 惰性代理：模块被 import（例如 next build 收集路由）时不建立连接，第一次查询才连接 */
export const db: Db = new Proxy({} as Db, {
  get(_target, prop) {
    const real = conn().db;
    const value = Reflect.get(real, prop, real) as unknown;
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(real) : value;
  },
});

export function dbKind() {
  return conn().kind;
}

/** 执行 drizzle/ 下尚未执行的迁移（幂等，同一进程只跑一次） */
export function migrateDb(): Promise<void> {
  if (!g.__sohobotMigrated) {
    g.__sohobotMigrated = conn()
      .migrate()
      // 迁移之后按实况补齐租户表的 GRANT / RLS 策略：迁移里漏写时，租户事务会 permission denied
      // 或被上游 catch 成业务失败而静默失效。补齐会打 warn 并列出表名（详见 lib/db/tenant-access.ts）
      .then(() => reconcileTenantAccess(conn().db))
      .then(() => undefined)
      .catch((e: unknown) => {
        g.__sohobotMigrated = undefined;
        throw e;
      });
  }
  return g.__sohobotMigrated;
}

export async function closeDb() {
  const c = g.__sohobotDb;
  g.__sohobotDb = undefined;
  g.__sohobotMigrated = undefined;
  if (c) await c.close();
}

/** 取第一行（替代 SQLite 驱动的 .get()） */
export function first<T>(rows: T[]): T | undefined {
  return rows[0];
}

export { schema };
