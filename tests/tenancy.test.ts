/**
 * 任务 4.1：多租户越权测试。
 *
 * B 先建好各类资源（客户 / 会话+消息 / 文件 / 邮件草稿 / 定时任务 / 公司 / 发信邮箱 / 采集器 / 托管任务 / 订单），
 * 然后 A 拿着自己的 Cookie 去读、改、删 B 的每个 id：必须全部 404/403，且 B 的数据原封不动。
 * 再验证 A 的请求体里塞 userId / credits 不生效，以及数据库 RLS 兜底。
 *
 * 进程内：npm test        E2E：E2E_BASE_URL=http://127.0.0.1:3000 npm test
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { setupDb, teardownDb, schema, userRow, type TestUser } from "./helpers";
import { api, E2E, newUser } from "./api";
import { inTenant } from "../lib/tenancy";

let A: TestUser;
let B: TestUser;
const b: Record<string, string> = {};

const denied = (s: number) => s === 404 || s === 403;
const json = (r: { json: Record<string, unknown> }) => r.json;

async function setupB() {
  const cust = await api("POST", "/api/customers", { cookie: B.cookie, body: { action: "create", companyName: "B Buyer GmbH", email: "buyer@client009.test" } });
  b.customer = String((json(cust).customer as { id: string }).id);

  const conv = await api("POST", "/api/conversations", { cookie: B.cookie, body: { action: "create", title: "B 的会话" } });
  b.conversation = String(json(conv).id);
  // 通过聊天写入 B 的消息（无 AI_API_KEY 时为本地演示流）
  const chat = await api("POST", "/api/chat", { cookie: B.cookie, body: { conversationId: b.conversation, message: "B 的机密询盘" } });
  assert.equal(chat.status, 200);

  const form = new FormData();
  form.set("file", new File(["B secret price list"], "b-prices.txt", { type: "text/plain" }));
  const file = await api("POST", "/api/files", { cookie: B.cookie, form });
  b.file = String(json(file).id);

  const mail = await api("POST", "/api/emails", { cookie: B.cookie, body: { action: "compose", to: "buyer@client009.test", subject: "B offer", text: "B body" } });
  b.email = String(json(mail).id);

  const task = await api("POST", "/api/scheduled-tasks", { cookie: B.cookie, body: { action: "create", title: "B 任务", when: new Date(Date.now() + 86400_000).toISOString() } });
  b.task = String(json(task).id);

  const company = await api("POST", "/api/settings", { cookie: B.cookie, body: { action: "company.save", name: "B Co" } });
  b.company = String(json(company).id);

  const smtp = await api("POST", "/api/settings", {
    cookie: B.cookie,
    body: { action: "smtp.save", email: "b@client010.test", host: "smtp.client010.test", port: 465, user: "b", secretEnv: "B_MAIL_AUTH", dailyLimit: 10 },
  });
  b.smtp = String(json(smtp).id);

  const cols = await api("GET", "/api/collectors", { cookie: B.cookie });
  b.collector = String((json(cols).collectors as { id: string }[])[0]!.id);

  const camp = await api("POST", "/api/autopilot/campaigns", { cookie: B.cookie, body: { countries: ["DE"], buyerTypes: ["importer"], budgetValue: 10 } });
  b.campaign = String(json(camp).id);

  const order = await api("POST", "/api/billing/orders", { cookie: B.cookie, body: { packageId: "pkg-starter", method: "wechat" } });
  b.order = String(json(order).orderId);

  for (const [k, v] of Object.entries(b)) assert.ok(v && v !== "undefined", `B 的 ${k} 未创建成功`);
}

/** B 自己视角的数据快照：越权尝试前后必须完全一致 */
async function snapshotB() {
  const [cust, conv, files, mails, tasks, set, camp, ord, me] = await Promise.all([
    api("GET", "/api/customers", { cookie: B.cookie }),
    api("GET", `/api/conversations?id=${b.conversation}`, { cookie: B.cookie }),
    api("GET", "/api/files", { cookie: B.cookie }),
    api("GET", "/api/emails?tab=drafts", { cookie: B.cookie }),
    api("GET", "/api/scheduled-tasks", { cookie: B.cookie }),
    api("GET", "/api/settings", { cookie: B.cookie }),
    api("GET", `/api/autopilot/campaigns/${b.campaign}`, { cookie: B.cookie }),
    api("GET", `/api/billing/orders/${b.order}`, { cookie: B.cookie }),
    api("GET", "/api/credits", { cookie: B.cookie }),
  ]);
  return JSON.stringify({
    customers: cust.json.customers,
    conversation: conv.json.conversation,
    messages: (conv.json.messages as { id: string; content: string }[] | undefined)?.map((m) => [m.id, m.content]),
    files: files.json.files,
    emails: mails.json.emails,
    tasks: tasks.json.tasks,
    companies: set.json.companies,
    smtp: set.json.smtpAccounts,
    campaign: camp.json.campaign,
    order: ord.json.status,
    balance: me.json.balance,
  });
}

before(async () => {
  if (!E2E) await setupDb();
  A = await newUser();
  B = await newUser();
  await setupB();
});
after(async () => {
  if (!E2E) await teardownDb();
});

describe("A 读 B 的资源 → 404/403", () => {
  const reads: [string, () => string][] = [
    ["GET 会话详情", () => `/api/conversations?id=${b.conversation}`],
    ["GET 文件下载", () => `/api/files/${b.file}`],
    ["GET 托管任务", () => `/api/autopilot/campaigns/${b.campaign}`],
    ["GET 订单", () => `/api/billing/orders/${b.order}`],
    ["GET 客户详情", () => `/api/customers/${b.customer}`],
  ];
  for (const [name, path] of reads) {
    test(name, async () => {
      const r = await api("GET", path(), { cookie: A.cookie });
      assert.ok(denied(r.status), `${name}: 期望 404/403，实际 ${r.status} ${r.text.slice(0, 120)}`);
      assert.doesNotMatch(r.text, /B secret|B 的机密|B Buyer/);
    });
  }

  test("列表接口不含 B 的数据", async () => {
    for (const path of ["/api/customers", "/api/conversations", "/api/files", "/api/emails?tab=drafts", "/api/scheduled-tasks", "/api/settings", "/api/autopilot/campaigns", "/api/billing/transactions"]) {
      const r = await api("GET", path, { cookie: A.cookie });
      assert.equal(r.status, 200, path);
      for (const id of Object.values(b)) assert.ok(!r.text.includes(id), `${path} 泄露了 B 的 id ${id}`);
      assert.doesNotMatch(r.text, /B Buyer|B Co|b-prices|B offer/, path);
    }
  });
});

describe("A 改 / 删 B 的资源 → 404/403，且 B 的数据不变", () => {
  let before = "";
  test("快照", async () => {
    before = await snapshotB();
  });

  const writes: [string, "POST" | "DELETE", () => string, () => unknown][] = [
    ["客户 update", "POST", () => "/api/customers", () => ({ action: "update", id: b.customer, companyName: "pwned", stage: "失败" })],
    ["客户 delete", "POST", () => "/api/customers", () => ({ action: "delete", id: b.customer })],
    ["客户 DELETE /api/customers/[id]", "DELETE", () => `/api/customers/${b.customer}`, () => undefined],
    ["客户 合并（B 的客户作为主客户）", "POST", () => `/api/customers/${b.customer}/merge`, () => ({ sourceId: crypto.randomUUID() })],
    ["会话 rename", "POST", () => "/api/conversations", () => ({ action: "rename", id: b.conversation, title: "pwned" })],
    ["会话 delete（含消息）", "POST", () => "/api/conversations", () => ({ action: "delete", id: b.conversation })],
    ["文件 DELETE", "DELETE", () => `/api/files/${b.file}`, () => undefined],
    ["邮件 queue", "POST", () => "/api/emails", () => ({ action: "queue", id: b.email, confirm: true })],
    ["邮件 cancel", "POST", () => "/api/emails", () => ({ action: "cancel", id: b.email })],
    ["邮件 send", "POST", () => "/api/emails", () => ({ action: "send", id: b.email })],
    ["发信邮箱 verify", "POST", () => "/api/emails", () => ({ action: "verify", id: b.smtp })],
    ["草稿 生成（用 B 的客户）", "POST", () => "/api/drafts", () => ({ customerId: b.customer })],
    ["定时任务 update", "POST", () => "/api/scheduled-tasks", () => ({ action: "update", id: b.task, title: "pwned" })],
    ["定时任务 set-status", "POST", () => "/api/scheduled-tasks", () => ({ action: "set-status", id: b.task, status: "paused" })],
    ["定时任务 delete", "POST", () => "/api/scheduled-tasks", () => ({ action: "delete", id: b.task })],
    ["公司 update", "POST", () => "/api/settings", () => ({ action: "company.save", id: b.company, name: "pwned" })],
    ["公司 delete", "POST", () => "/api/settings", () => ({ action: "company.delete", id: b.company })],
    ["发信邮箱 update", "POST", () => "/api/settings", () => ({ action: "smtp.save", id: b.smtp, email: "x@evil.com", host: "smtp.evil.com", port: 465, user: "x", secretEnv: "EVIL", dailyLimit: 500 })],
    ["发信邮箱 delete", "POST", () => "/api/settings", () => ({ action: "smtp.delete", id: b.smtp })],
    ["采集器 save", "POST", () => "/api/collectors", () => ({ action: "save", id: b.collector, keywords: "pwned" })],
    ["托管 start", "POST", () => `/api/autopilot/campaigns/${b.campaign}`, () => ({ action: "start" })],
    ["托管 pause", "POST", () => `/api/autopilot/campaigns/${b.campaign}`, () => ({ action: "pause" })],
    ["订单 模拟支付（给 B 的订单付款）", "POST", () => `/api/billing/orders/${b.order}`, () => undefined],
  ];

  for (const [name, method, path, body] of writes) {
    test(name, async () => {
      const r = await api(method, path(), { cookie: A.cookie, body: body() });
      assert.ok(denied(r.status), `${name}: 期望 404/403，实际 ${r.status} ${r.text.slice(0, 160)}`);
    });
  }

  test("用 B 的发信邮箱给自己的邮件排队 → 404", async () => {
    const mine = await api("POST", "/api/emails", { cookie: A.cookie, body: { action: "compose", to: "x@client000.test", subject: "s", text: "t" } });
    const r = await api("POST", "/api/emails", { cookie: A.cookie, body: { action: "queue", id: mine.json.id, smtpId: b.smtp, confirm: true } });
    assert.equal(r.status, 404);
  });

  test("聊天带 B 的 conversationId → 新建 A 自己的会话，不写入 B 的会话", async () => {
    const r = await api("POST", "/api/chat", { cookie: A.cookie, body: { conversationId: b.conversation, message: "注入到 B 的会话" } });
    assert.equal(r.status, 200);
    const started = /"conversationId":"([^"]+)"/.exec(r.text)?.[1];
    assert.ok(started && started !== b.conversation, "A 的消息不能写进 B 的会话");
  });

  test("B 的数据与越权尝试前完全一致", async () => {
    assert.equal(await snapshotB(), before);
  });
});

describe("批量赋值：请求体里的 userId / credits 不生效", () => {
  test("建客户时传 userId=B → 归属仍是 A", async () => {
    const r = await api("POST", "/api/customers", { cookie: A.cookie, body: { action: "create", companyName: "Mass Assign Ltd", userId: B.id } });
    assert.equal(r.status, 200);
    assert.equal((r.json.customer as { userId: string }).userId, A.id);
    const bList = await api("GET", "/api/customers", { cookie: B.cookie });
    assert.doesNotMatch(bList.text, /Mass Assign/);
  });

  test("建会话 / 公司时传 userId=B → B 看不到", async () => {
    await api("POST", "/api/conversations", { cookie: A.cookie, body: { action: "create", title: "MA-conv", userId: B.id } });
    await api("POST", "/api/settings", { cookie: A.cookie, body: { action: "company.save", name: "MA-company", userId: B.id } });
    assert.doesNotMatch((await api("GET", "/api/conversations", { cookie: B.cookie })).text, /MA-conv/);
    assert.doesNotMatch((await api("GET", "/api/settings", { cookie: B.cookie })).text, /MA-company/);
    assert.match((await api("GET", "/api/conversations", { cookie: A.cookie })).text, /MA-conv/);
  });

  test("下单 / 改客户时塞 credits、priceCents → 余额与金额不受影响", async () => {
    const before = (await api("GET", "/api/credits", { cookie: A.cookie })).json.balance;
    const o = await api("POST", "/api/billing/orders", { cookie: A.cookie, body: { packageId: "pkg-pro", method: "wechat", credits: 999999, priceCents: 1, amountCents: 1, userId: B.id } });
    assert.equal(o.json.amountCents, 59800);
    const c = await api("POST", "/api/customers", { cookie: A.cookie, body: { action: "create", companyName: "Credit Hack", credits: 999999 } });
    await api("POST", "/api/customers", { cookie: A.cookie, body: { action: "update", id: (c.json.customer as { id: string }).id, credits: 999999, userId: B.id } });
    assert.equal((await api("GET", "/api/credits", { cookie: A.cookie })).json.balance, before);
    // 订单归属 A：B 看不到
    assert.equal((await api("GET", `/api/billing/orders/${o.json.orderId}`, { cookie: B.cookie })).status, 404);
  });

  test("未登录 / 伪造 Cookie → 401", async () => {
    assert.equal((await api("GET", "/api/customers")).status, 401);
    assert.equal((await api("GET", "/api/customers", { cookie: "sohobot_session=eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0." })).status, 401);
  });
});

describe("数据库 RLS 兜底（进程内）", { skip: E2E }, () => {
  const tables = ["customers", "conversations", "messages", "files", "emails", "scheduled_tasks", "companies", "smtp_accounts", "collectors", "campaigns", "campaign_events", "orders", "transactions"];

  test("A 的租户事务里写不带 where 的 SQL，只能看到 A 的行", async () => {
    for (const t of tables) {
      const rows = await inTenant(A.id, (tx) => tx.execute<{ user_id: string }>(sql`select user_id from ${sql.identifier(t)}`));
      const list = (rows as unknown as { rows?: { user_id: string }[] }).rows ?? (rows as unknown as { user_id: string }[]);
      assert.ok(list.every((r) => r.user_id === A.id), `${t} 泄露了别人的行`);
    }
  });

  test("A 的事务里 UPDATE/DELETE B 的行 → 0 行受影响；以 B 的 user_id 插入 → 拒绝", async () => {
    await inTenant(A.id, async (tx) => {
      await tx.execute(sql`update customers set company_name = 'rls-pwned' where id = ${b.customer}`);
      await tx.execute(sql`delete from messages where conversation_id = ${b.conversation}`);
    });
    assert.ok((await snapshotB()).includes("B Buyer GmbH"));
    await assert.rejects(
      inTenant(A.id, (tx) => tx.insert(schema.customers).values({ id: crypto.randomUUID(), userId: B.id, companyName: "x", updatedAt: new Date() })),
    );
    await assert.rejects(inTenant(A.id, (tx) => tx.execute(sql`select * from redeem_codes`)));
    const bCredits = (await userRow(B.id))!.credits;
    await inTenant(A.id, (tx) => tx.execute(sql`update users set credits = 1 where id = ${B.id}`));
    assert.equal((await userRow(B.id))!.credits, bCredits, "RLS 下改别人的 users 行应影响 0 行");
  });
});
