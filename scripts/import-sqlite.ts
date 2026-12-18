/**
 * 一次性数据迁移：旧版 SQLite（data/app.db）→ Postgres。
 *
 *   DATABASE_URL=postgres://... SQLITE_PATH=./data/app.db npm run db:import-sqlite
 *
 * - 先执行迁移（建表 + RLS），再逐表导入；主键冲突的行跳过（ON CONFLICT DO NOTHING），可重复执行。
 * - 时间戳（毫秒整数）→ timestamptz；0/1 → boolean。
 * - messages / campaign_events 在 SQLite 版没有 user_id，按所属 conversation / campaign 回填；
 *   找不到归属的孤儿行会跳过并计数。
 * - 只读打开 SQLite，不修改旧库。
 */
import Database from "better-sqlite3";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { closeDb, dbKind, migrateDb, schema } from "../lib/db";
import { asSystem } from "../lib/tenancy";

type SqliteRow = Record<string, unknown>;

const ORDER: PgTable[] = [
  schema.users,
  schema.companies,
  schema.smtpAccounts,
  schema.imapAccounts,
  schema.conversations,
  schema.messages,
  schema.files,
  schema.customers,
  schema.campaigns,
  schema.campaignEvents,
  schema.scheduledTasks,
  schema.emails,
  schema.collectors,
  schema.runs,
  schema.suppressed,
  schema.creditPackages,
  schema.orders,
  schema.transactions,
  schema.redeemCodes,
];

function convert(table: PgTable, row: SqliteRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of Object.values(getTableColumns(table))) {
    if (!(col.name in row)) continue;
    const v = row[col.name];
    if (v === null || v === undefined) {
      out[col.name] = null;
    } else if (col.columnType === "PgTimestamp") {
      out[col.name] = new Date(typeof v === "number" ? v : Number(v));
    } else if (col.columnType === "PgBoolean") {
      out[col.name] = v === 1 || v === true || v === "1";
    } else {
      out[col.name] = v;
    }
  }
  return out;
}

async function main() {
  const path = process.env.SQLITE_PATH || join(process.cwd(), "data", "app.db");
  if (!existsSync(path)) throw new Error(`找不到 SQLite 文件：${path}`);
  const lite = new Database(path, { readonly: true, fileMustExist: true });

  await migrateDb();
  console.log(`[import] ${path} → ${dbKind()}`);

  const sqliteTables = new Set(
    (lite.prepare("select name from sqlite_master where type='table'").all() as { name: string }[]).map((r) => r.name),
  );
  const convOwner = new Map<string, string>();
  const campaignOwner = new Map<string, string>();

  await asSystem(async (tx) => {
    for (const table of ORDER) {
      const name = getTableName(table);
      if (!sqliteTables.has(name)) {
        console.log(`  ${name}: SQLite 中不存在，跳过`);
        continue;
      }
      const rows = lite.prepare(`select * from "${name}"`).all() as SqliteRow[];
      let inserted = 0;
      let orphans = 0;
      for (const raw of rows) {
        const row = convert(table, raw);
        if (name === "conversations") convOwner.set(String(row.id), String(row.user_id));
        if (name === "campaigns") campaignOwner.set(String(row.id), String(row.user_id));
        if (name === "messages") {
          const owner = convOwner.get(String(raw.conversation_id));
          if (!owner) {
            orphans++;
            continue;
          }
          row.user_id = owner;
        }
        if (name === "campaign_events") {
          const owner = campaignOwner.get(String(raw.campaign_id));
          if (!owner) {
            orphans++;
            continue;
          }
          row.user_id = owner;
        }
        const cols = Object.keys(row);
        const res = await tx.execute(
          sql`insert into ${sql.identifier(name)} (${sql.join(
            cols.map((c) => sql.identifier(c)),
            sql`, `,
          )}) values (${sql.join(
            cols.map((c) => sql`${row[c]}`),
            sql`, `,
          )}) on conflict do nothing`,
        );
        const affected = (res as { rowCount?: number; count?: number; affectedRows?: number });
        inserted += affected.rowCount ?? affected.count ?? affected.affectedRows ?? 0;
      }
      console.log(`  ${name}: ${rows.length} 行，新写入 ${inserted}${orphans ? `，孤儿跳过 ${orphans}` : ""}`);
    }
  });

  lite.close();
  await closeDb();
  console.log("[import] done");
}

main().catch(async (e) => {
  console.error("[import] failed", e);
  await closeDb().catch(() => {});
  process.exit(1);
});
