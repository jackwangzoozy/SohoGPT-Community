import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createUser, createTestBrand, setupDb, teardownDb } from "./helpers";
import { POST as customers } from "../app/api/customers/route";
import { tenant } from "../lib/tenancy";
import {
  createBatchDraftJob, drainBatchDraftJobs, batchDraftJobView, stopBatchDraftJob, latestOpenBatchDraftJob,
} from "../lib/batch-draft-queue";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";

before(async () => { process.env.MAIL_SEND_MODE = "redirect"; process.env.LEAD_ENRICH = "off"; await setupDb(); });
after(teardownDb);

const mock = async (m: Parameters<typeof mockEmailFromMessages>[0]) => JSON.stringify(mockEmailFromMessages(m));

/** 三位客户：一位可起草，一位没邮箱，一位在禁止联系名单里。 */
async function fixture() {
  const user = await createUser();
  const companyId = await createTestBrand(user);
  const t = tenant(user.id);
  await t.companies.update(companyId, { product: "hotel linen", advantage: "short hotel runs", buyerPersonas: '["hotel"]' });

  const make = async (companyName: string, email: string) => {
    const r = await call(customers, "POST", "/api/customers", { cookie: user.cookie, body: {
      action: "create", companyId, companyName, email, country: "US",
      notes: "hotel linen rooms for a documented purchasing program",
    } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json.customer as { id: string }).id;
  };

  const good = await make("Palace Hotel Supply", `buyer@${crypto.randomUUID()}.test`);
  const noEmail = await make("No Mail Trading", "");
  const blocked = await make("Blocked Resort Group", `blocked@${crypto.randomUUID()}.test`);
  const lead = (await t.customers.get(blocked))!;
  await t.suppressed.insert({ id: crypto.randomUUID(), email: lead.email, createdAt: new Date() });
  return { user, t, companyId, good, noEmail, blocked };
}

/** 2026-11-27 P2：入队前先做免费预筛，避免进度总数虚高、也避免为跑不了的客户建条目。 */
test("建任务时先预筛：缺邮箱、禁止联系的客户不进队列", async () => {
  const f = await fixture();
  const created = await createBatchDraftJob(f.user.id, f.companyId, [f.good, f.noEmail, f.blocked], "directory", 0, { kick: false });
  assert.equal(created.total, 1, "只有一位可以通过预筛");
  assert.equal(created.rejected, 2);
  const view = await batchDraftJobView(f.user.id, created.jobId);
  assert.equal(view?.total, 1);
  assert.equal(view?.items[0]?.status, "pending");
});

test("同一客户重复传入只排一次，不会重复消耗", async () => {
  const f = await fixture();
  const created = await createBatchDraftJob(f.user.id, f.companyId, [f.good, f.good, f.good], "directory", 0, { kick: false });
  assert.equal(created.total, 1);
});

/** 2026-11-27 P1：后台推进。跑完自动标 done，草稿落库且只进待确认。 */
test("后台推进：任务自己跑完并标记完成，草稿留在待确认", async () => {
  const f = await fixture();
  const created = await createBatchDraftJob(f.user.id, f.companyId, [f.good], "directory", 0, { kick: false });
  assert.ok(created.jobId);
  await drainBatchDraftJobs({ complete: mock, jobId: created.jobId });

  const view = await batchDraftJobView(f.user.id, created.jobId);
  assert.equal(view?.status, "done", JSON.stringify(view));
  assert.equal(view?.counts.drafted, 1, JSON.stringify(view));
  assert.equal(view?.counts.pending, 0);

  const mails = await f.t.emails.list();
  assert.equal(mails.length, 1);
  assert.equal(mails[0]!.status, "draft");
  assert.equal(mails[0]!.manualApprovedAt, null);
  assert.equal(mails[0]!.scheduledAt, null);
  assert.equal(view?.items[0]?.mailId, mails[0]!.id);
});

test("停止任务后不再推进任何客户", async () => {
  const f = await fixture();
  const created = await createBatchDraftJob(f.user.id, f.companyId, [f.good], "directory", 0, { kick: false });
  assert.equal(await stopBatchDraftJob(f.user.id, created.jobId), true);
  await drainBatchDraftJobs({ complete: mock, jobId: created.jobId });

  const view = await batchDraftJobView(f.user.id, created.jobId);
  assert.equal(view?.status, "stopped");
  assert.equal(view?.counts.pending, 1, "停止后条目保持未处理");
  assert.equal((await f.t.emails.list()).length, 0);
});

test("跨账号不能读取或停止别人的任务", async () => {
  const f = await fixture();
  const created = await createBatchDraftJob(f.user.id, f.companyId, [f.good], "directory", 0, { kick: false });
  const other = await createUser();
  assert.equal(await batchDraftJobView(other.id, created.jobId), null);
  assert.equal(await stopBatchDraftJob(other.id, created.jobId), false);
  assert.equal(await latestOpenBatchDraftJob(other.id, f.companyId), null);
});
