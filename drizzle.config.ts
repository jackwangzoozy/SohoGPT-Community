import type { Config } from "drizzle-kit";

/**
 * Postgres（生产）/ PGlite（本地开发、测试）共用同一份 schema 与迁移。
 *   生成迁移：npm run db:generate   （离线，只读 schema.ts）
 *   执行迁移：npm run db:migrate    （读 DATABASE_URL；未设置时迁移本地 PGlite 目录）
 */
export default {
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL || "postgres://localhost:5432/sohobot",
  },
} satisfies Config;
