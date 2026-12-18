import { sql, type SQL } from "drizzle-orm";

/**
 * 裸 sql`` 里的时间参数：一律显式转成 ISO 字符串再 ::timestamptz。
 * 不依赖驱动对 Date 的编码（postgres-js 经 drizzle 后直接塞 Date 会报错，PGlite 却不会，测试测不出来）。
 */
export function tsParam(d: Date): SQL {
  return sql`${d.toISOString()}::timestamptz`;
}
