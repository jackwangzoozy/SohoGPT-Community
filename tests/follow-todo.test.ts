import assert from "node:assert/strict";
import { test } from "node:test";
import { followTodo, followTodoFromRows, followTodoSummary, repliedAlready } from "../lib/follow-todo";

/** 首封 2026-11-20 发出，跟进计划 3 天 / 7 天 → 11-23、11-27 到期。基准日 11-26。 */
const now = new Date("2026-11-26T10:00:00Z");

function first(overrides: Record<string, unknown> = {}) {
  return {
    id: "m1",
    to: "buyer@example.com",
    status: "sent",
    followUpN: 0,
    subject: "Easier fountain cleaning",
    follow1: "Hi, one more thing about the reservoir.",
    follow2: "Hi, should I keep the spec sheet on file?",
    followPlan: JSON.stringify({ follow1: { afterDays: 3, adds: "补一条规格对比" }, follow2: { afterDays: 7, adds: "只问要不要留资料" } }),
    follow1SentAt: null as Date | string | null,
    follow2SentAt: null as Date | string | null,
    createdAt: "2026-11-20T00:00:00Z",
    scheduledAt: "2026-11-20T00:00:00Z",
    language: "en",
    ...overrides,
  };
}

const lead = (replyIntent = "", companyName = "Pet Depot") => [{ email: "buyer@example.com", companyName, replyIntent }];

test("到期和未到期分开：第 1 封已过期可排；第 2 封要等第 1 封发出去才出现", () => {
  const items = followTodo([first()], [], lead(), now);
  assert.equal(items.length, 1, "第 1 封还没发，第 2 封不能抢在前面出现");
  const one = items[0]!;
  assert.equal(one.follow, 1);
  assert.equal(one.state, "overdue");
  assert.equal(one.canQueue, true);
  assert.equal(one.days, -3);
  assert.equal(one.adds, "补一条规格对比");
  assert.equal(one.customerName, "Pet Depot");

  // 第 1 封发出去之后，第 2 封按自己的到期日出现（11-27，还没到）
  const after = followTodo([first({ follow1SentAt: "2026-11-23T08:00:00Z" })], [], lead(), now);
  const two = after.find((i) => i.follow === 2)!;
  assert.equal(two.state, "upcoming");
  assert.equal(two.canQueue, false);
});

test("客户已经回过信就不再跟进；自动回复不算回过", () => {
  assert.deepEqual(followTodo([first()], [], lead("询价"), now), []);
  assert.deepEqual(followTodo([first()], [], lead("拒绝"), now), []);
  assert.equal(followTodo([first()], [], lead("自动回复"), now).length, 1);
  assert.equal(repliedAlready(""), false);
  assert.equal(repliedAlready("自动回复"), false);
  assert.equal(repliedAlready("暂不需要"), true);
});

test("首封没真正发出去的信不出现在待办里", () => {
  assert.deepEqual(followTodo([first({ status: "queued" })], [], lead(), now), []);
  assert.deepEqual(followTodo([first({ status: "draft" })], [], lead(), now), []);
  assert.deepEqual(followTodo([first({ deletedAt: "2026-11-21T00:00:00Z" })], [], lead(), now), []);
  // 跟进子信自己不会被当成首封
  assert.deepEqual(followTodo([first({ followUpN: 1 })], [], lead(), now), []);
});

test("已经人工标记发出的跟进不再提示该发；第 2 封仍按自己的到期日算", () => {
  const items = followTodo([first({ follow1SentAt: "2026-11-23T08:00:00Z" })], [], lead(), now);
  const one = items.find((i) => i.follow === 1)!;
  assert.equal(one.state, "sent");
  assert.equal(one.canQueue, false);
  assert.equal(one.reason, "已经发出");
  assert.equal(items.find((i) => i.follow === 2)!.state, "upcoming");
});

test("已经排进队列的跟进显示「已排队」，不能重复排", () => {
  const children = [{ parentId: "m1", followUpN: 1, status: "queued", scheduledAt: now }];
  const one = followTodo([first()], children, lead(), now).find((i) => i.follow === 1)!;
  assert.equal(one.state, "queued");
  assert.equal(one.canQueue, false);
  assert.equal(one.reason, "已经排队");
});

test("第 1 封只在排队中时，第 2 封不能被排到它前面", () => {
  // 第 2 封也已过期（首封很早发的），但第 1 封还没真正发出去
  const old = first({ scheduledAt: "2026-11-01T00:00:00Z", createdAt: "2026-11-01T00:00:00Z" });
  const children = [{ parentId: "m1", followUpN: 1, status: "queued", scheduledAt: now }];
  const two = followTodo([old], children, lead(), now).find((i) => i.follow === 2)!;
  assert.equal(two.canQueue, false);
  assert.equal(two.reason, "先发第 1 封");
});

test("首封投递有问题时只显示原因，不允许排队", () => {
  const items = followTodo([first({ bouncedAt: "2026-11-21T00:00:00Z" })], [], lead(), now);
  const one = items.find((i) => i.follow === 1)!;
  assert.equal(one.canQueue, false);
  assert.match(one.reason, /首封投递有问题/);
});

test("没有第 1 封正文时，第 2 封也不单独出现（不能越过第一封）", () => {
  assert.deepEqual(followTodo([first({ follow1: "" })], [], lead(), now), []);
  // 没有第 2 封正文时只有第 1 封
  const items = followTodo([first({ follow2: "" })], [], lead(), now);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.follow, 1);
});

test("待办摘要：今天要动手的 = 到期 + 已过期", () => {
  const items = followTodo([first()], [], lead(), now);
  const summary = followTodoSummary(items);
  assert.deepEqual(summary, { overdue: 1, due: 0, upcoming: 0, queued: 0, todo: 1 });
});

test("排序：已过期 → 今天 → 还没到 → 已排队 → 已发", () => {
  const mails = [
    first({ id: "a", to: "a@example.com", scheduledAt: "2026-11-23T10:00:00Z" }), // 第 1 封今天到期
    first({ id: "b", to: "b@example.com", scheduledAt: "2026-11-10T00:00:00Z" }), // 第 1 封已过期
  ];
  const items = followTodo(mails, [], [], now);
  assert.equal(items[0]!.firstId, "b");
  assert.equal(items[0]!.state, "overdue");
  assert.equal(items[1]!.firstId, "a");
  assert.equal(items[1]!.state, "due");
});

test("followTodoFromRows：从整批邮件里自己挑首封和跟进子信", () => {
  const mails = [
    first(),
    { id: "f1", parentId: "m1", followUpN: 1, to: "buyer@example.com", status: "sent", subject: "Re: x", follow1: "", follow2: "", followPlan: "", follow1SentAt: null, follow2SentAt: null, createdAt: "2026-11-23T00:00:00Z" },
    { id: "other", parentId: "", followUpN: 0, to: "x@example.com", status: "draft", subject: "y", follow1: "z", follow2: "", followPlan: "", follow1SentAt: null, follow2SentAt: null, createdAt: "2026-11-23T00:00:00Z" },
  ];
  const { items, summary } = followTodoFromRows(mails as never, lead(), now);
  const one = items.find((i) => i.follow === 1)!;
  // 子信已经发出去了 → 第 1 封显示已排队（在途），不再提示该发
  assert.equal(one.state, "queued");
  assert.equal(summary.queued, 1);
  // 草稿首封不进任何一栏
  assert.ok(items.every((i) => i.firstId === "m1"));
});
