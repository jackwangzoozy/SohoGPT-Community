import "./helpers";
import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { GET as emailsGet, POST as emails } from "../app/api/emails/route";
import { POST as settings } from "../app/api/settings/route";
import { asSystem, tenant } from "../lib/tenancy";
import { LEGACY_OPT_OUT } from "../lib/email-closing";
import { call, createTestMailbox, createUser, schema, setupDb, teardownDb, type TestUser } from "./helpers";

import { seedVerifiedContact } from "./verified-contact-fixture";

before(setupDb);
after(teardownDb);

const SIGNATURE = "Best regards,\nAlice Chen\nTest Brand";
const DAY = 24 * 60 * 60 * 1000;

/** 造一封「五天前已经发出去」的首封，跟进计划 3 天 / 7 天 —— 第 1 封应该已过期。 */
async function seed(ctx: TestContext, user: TestUser, opts: { replyIntent?: string; follow1?: string } = {}) {
  const profile = await call(settings, "POST", "/api/settings", {
    cookie: user.cookie,
    body: { action: "company.save", name: "Test Brand", product: "pet water fountains with a removable reservoir", signature: SIGNATURE },
  });
  assert.equal(profile.status, 200);
  const companyId = String(profile.json.id);
  const smtpId = await createTestMailbox(user, companyId);
  const to = "casey.buyer@harbor.test";
  const buyerId = crypto.randomUUID();
  await asSystem((tx) => tx.insert(schema.customers).values({
    id: buyerId, userId: user.id, companyName: "Harbor Pet Depot", email: to, country: "美国",
    replyIntent: opts.replyIntent ?? "", notes: "independent pet retailer", updatedAt: new Date(),
  }));

  await seedVerifiedContact(ctx, user, to, buyerId);

  const prose = [
    "Hi Casey,",
    "One more thing about the reservoir: it lifts out in one piece, so there is no corner to scrub.",
    "Would the one-page size sheet be useful for the range you stock?",
    LEGACY_OPT_OUT,
  ].join("\n\n");
  const sentAt = new Date(Date.now() - 5 * DAY);
  const id = crypto.randomUUID();
  await asSystem((tx) => tx.insert(schema.emails).values({
    id, userId: user.id, to, companyId, smtpId, campaignId: "", origin: "manual",
    subject: "Easier fountain cleaning", subjects: JSON.stringify(["Easier fountain cleaning", "Removable reservoir", "Fewer parts"]),
    text: `${prose}\n\n${SIGNATURE}`, signatureText: SIGNATURE, signatureImageId: "",
    status: "sent", followUpN: 0, language: "en", styleVersion: "v5",
    createdAt: sentAt, scheduledAt: sentAt, sendingAt: sentAt,
    follow1: opts.follow1 ?? "Hi Casey,\n\nOne more thing: the reservoir also comes in a 2.0 L size.\n\nWould a one-page spec be easier to compare?",
    follow2: "Hi Casey,\n\nShould I keep the spec sheet on file for your next range review?",
    followPlan: JSON.stringify({ follow1: { afterDays: 3, adds: "补一条容量规格" }, follow2: { afterDays: 7, adds: "只问要不要留资料" } }),
  }));
  return { companyId, smtpId, to, firstId: id };
}

const idempotencyOf = (id: string) => `follow:${id}:1`;

test("一键排队：把第 1 封跟进落成一封真排队的信，并绑定首封", async (ctx) => {
  const user = await createUser();
  const { companyId, firstId, to } = await seed(ctx, user);
  const r = await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: firstId, follow: 1, confirm: true } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.scheduledAt);

  const t = tenant(user.id);
  const child = await t.emails.find((await import("drizzle-orm")).eq(schema.emails.idempotencyKey, idempotencyOf(firstId)));
  assert.ok(child, "应该落下一封跟进子信");
  assert.equal(child!.parentId, firstId);
  assert.equal(child!.followUpN, 1);
  assert.equal(child!.status, "queued");
  assert.equal(child!.to, to);
  assert.equal(child!.companyId, companyId);
  assert.equal(child!.subject, "Re: Easier fountain cleaning", "跟进信要挂在同一串对话里");
  assert.ok(child!.manualApprovedAt, "跟进信必须是人工确认过的，否则发送闸门会拦住");
  assert.ok(child!.text.endsWith(`\n\n${SIGNATURE}`), "正文结尾必须是公司签名");
  assert.ok(new Date(child!.scheduledAt!).getTime() > Date.now(), "计划时间必须在未来");
});

test("同一封跟进不能排两次（幂等键 + 状态检查）", async (ctx) => {
  const user = await createUser();
  const { firstId } = await seed(ctx, user);
  assert.equal((await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: firstId, follow: 1, confirm: true } })).status, 200);
  const again = await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: firstId, follow: 1, confirm: true } });
  assert.equal(again.status, 409);
  assert.match(String(again.json.error), /已经排过队|发过/);
});

test("客户已经回过信：不许再跟进", async (ctx) => {
  const user = await createUser();
  const { firstId } = await seed(ctx, user, { replyIntent: "询价" });
  const r = await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: firstId, follow: 1, confirm: true } });
  assert.equal(r.status, 409);
  assert.match(String(r.json.error), /有回复/);
});

test("第 2 封不能越过第 1 封", async (ctx) => {
  const user = await createUser();
  const { firstId } = await seed(ctx, user);
  const r = await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: firstId, follow: 2, confirm: true } });
  assert.equal(r.status, 409);
  assert.match(String(r.json.error), /先发第 1 封/);
});

test("没带确认、没指定第几封、首封不存在都被挡住", async (ctx) => {
  const user = await createUser();
  const { firstId } = await seed(ctx, user);
  assert.equal((await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: firstId, follow: 1 } })).status, 400);
  assert.equal((await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: firstId, confirm: true } })).status, 400);
  const missing = await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: "nope", follow: 1, confirm: true } });
  assert.equal(missing.status, 404);
});

test("跟进页签：排完队之后显示「已排队」，角标不再算今天要动手", async (ctx) => {
  const user = await createUser();
  const { companyId, firstId } = await seed(ctx, user);
  const before = await call(emailsGet, "GET", "/api/emails", { cookie: user.cookie, query: { tab: "follow", companyId } });
  assert.equal(before.status, 200);
  const due = (before.json.follow as { firstId: string; follow: number; state: string; canQueue: boolean }[])
    .find((i) => i.firstId === firstId && i.follow === 1);
  assert.ok(due, "过期未发的跟进应该出现在待办里");
  assert.equal(due!.state, "overdue");
  assert.equal(due!.canQueue, true);
  assert.equal((before.json.followSummary as { todo: number }).todo, 1);

  assert.equal((await call(emails, "POST", "/api/emails", { cookie: user.cookie, body: { action: "queue-follow", id: firstId, follow: 1, confirm: true } })).status, 200);

  const afterQueue = await call(emailsGet, "GET", "/api/emails", { cookie: user.cookie, query: { tab: "follow", companyId } });
  const queued = (afterQueue.json.follow as { firstId: string; follow: number; state: string; canQueue: boolean }[])
    .find((i) => i.firstId === firstId && i.follow === 1);
  assert.equal(queued!.state, "queued");
  assert.equal(queued!.canQueue, false);
  assert.equal((afterQueue.json.followSummary as { todo: number }).todo, 0);
  assert.equal((afterQueue.json.counts as Record<string, number>).follow, 0);
});
