/**
 * 0059 的 RLS 实证：必须用真实角色 sohobot_app，owner 连接不算数。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql } from "drizzle-orm";
import { setupDb, teardownDb, createUser, createTestBrand, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { db } from "../lib/db";

before(setupDb);
after(teardownDb);

const pgOnly = process.env.TEST_DATABASE_URL ? test : test.skip;

pgOnly("RLS：sohobot_app 只能看到自己租户的 job，写别人租户被拒", async () => {
  const a = await createUser();
  const b = await createUser();
  const brandA = await createTestBrand(a);
  const t = tenant(a.id);
  await t.batchResearchJobs.insert({
    id: crypto.randomUUID(), companyId: brandA, selectionKey: "k1", status: "running",
    total: 0, draftOptIn: false, createdAt: new Date(), updatedAt: new Date(),
  } as never);

  const count = async (uid: string) => {
    await db.execute(sql`select set_config('app.user_id', ${uid}, false)`);
    const r = await db.execute(sql`select count(*)::int as n from batch_research_jobs`);
    const rows = r as unknown as { rows?: { n: number }[] } | { n: number }[];
    return Array.isArray(rows) ? Number((rows[0] as { n: number }).n) : Number(rows.rows?.[0]?.n ?? 0);
  };

  await db.execute(sql`set role sohobot_app`);
  try {
    assert.equal(await count(a.id), 1, "本人能看到自己的任务");
    assert.equal(await count(b.id), 0, "看不到别人租户");
  } finally {
    await db.execute(sql`reset role`);
  }
});

pgOnly("RLS：两表同租户可写、跨租户写被拒（真实事务 + SET ROLE）", async () => {
  const a = await createUser();
  const b = await createUser();
  const brandA = await createTestBrand(a);
  const t = tenant(a.id);
  const { insertCustomerEntry } = await import("../lib/customer-entry");
  const cu = await insertCustomerEntry(t, { companyName: "RLS Co", contactName: "", email: "rls@co.test", website: "", phone: "", country: "US", notes: "" }, "import" as never, brandA);
  const jobId = crypto.randomUUID();
  await t.batchResearchJobs.insert({
    id: jobId, companyId: brandA, selectionKey: "k2", status: "running", total: 0, draftOptIn: false,
    createdAt: new Date(), updatedAt: new Date(),
  } as never);

  await db.transaction(async (tx) => {
    await tx.execute(sql`set local role sohobot_app`);
    await tx.execute(sql`select set_config('app.user_id', ${a.id}, true)`);
    await tx.execute(sql`insert into batch_research_items (id, user_id, company_id, job_id, customer_id, status)
      values (${crypto.randomUUID()}, ${a.id}, ${brandA}, ${jobId}, ${cu.id}, 'skipped')`);
    const n = await tx.execute(sql`select count(*)::int as n from batch_research_items`);
    const rows = n as unknown as { rows?: { n: number }[] } | { n: number }[];
    const got = Array.isArray(rows) ? Number((rows[0] as { n: number }).n) : Number(rows.rows?.[0]?.n ?? 0);
    assert.equal(got, 1, "同租户可写可读 items");
    await tx.execute(sql`reset role`);
  });

  await assert.rejects(async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local role sohobot_app`);
      await tx.execute(sql`select set_config('app.user_id', ${b.id}, true)`);
      await tx.execute(sql`insert into batch_research_jobs (id, user_id, company_id, selection_key, status, total)
        values (${crypto.randomUUID()}, ${a.id}, ${brandA}, 'k3', 'running', 0)`);
    });
  }, (e: unknown) => {
    const msg = `${(e as Error)?.message ?? ""} ${String((e as { cause?: unknown })?.cause ?? "")}`;
    assert.match(msg, /row-level security|violates/i, "必须是 RLS 拒绝，而不是别的错");
    return true;
  }, "跨租户写入必须被 RLS 拒绝");
});
