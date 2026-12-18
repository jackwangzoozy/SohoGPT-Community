/**
 * 第 10 / 14 / 15 步换供应商（2026-11-21）：actor 结果写回客户档案。
 *
 * 这两个函数跑在 `finalizeRun` 的事务里，是「钱花出去之后」唯一把邮箱/人名落库的地方，
 * 所以必须证明三件事：
 *   1. 按域名/邮箱能对上正确的那家客户，对不上就不写（不能凭空造客户）；
 *   2. 同一家给了多个人时挑「采购/老板」那一个，其余进 altEmails；
 *   3. 人工已经填过的名字和邮箱不覆盖（口径和原有的 applyHarvest 一致）。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { applyExecContacts, applyIdentityLookup } from "../lib/actors/exec-apply";
import { tenant } from "../lib/tenancy";
import { createUser, schema, setupDb, teardownDb } from "./helpers";

before(setupDb);
after(teardownDb);

async function lead(u: string, id: string, patch: Partial<typeof schema.customers.$inferInsert>) {
  await tenant(u).customers.insert({
    id,
    companyName: id,
    email: "",
    country: "Saudi Arabia",
    notes: "",
    stage: "新线索",
    updatedAt: new Date(),
    ...patch,
  } as typeof schema.customers.$inferInsert);
}

/** 真实探测到的 b2bdata 命中行 */
const HIT = {
  inputDomain: "openai.com",
  fullName: "Kevin Weil",
  title: "Chief Product Officer",
  linkedinUrl: "https://linkedin.com/in/kevinweil",
  workEmail: "kevin@openai.com",
  workEmailStatus: "current_company_matched",
  emailAvailabilityFlag: true,
  confidence: "medium",
};

test("按域名找决策人：职位优先、写回邮箱和称呼，其余人进 altEmails", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await lead(u.id, "c1", { companyName: "OpenAI", website: "https://www.openai.com" });

  const applied = await applyExecContacts(t, { id: "run-1", actorId: "blueskyscraper/linkedin-profile-email-finder" }, [
    // 同公司两个人：先把「不对口」的放前面，验证排序真的生效
    { domain: "openai.com", fullName: "Ann Ops", title: "Office Manager", workEmail: "ann@openai.com" },
    { ...HIT, title: "Chief Procurement Officer" },
  ]);
  assert.equal(applied.length, 1, "一家只写一条");
  assert.equal(applied[0]!.customerId, "c1");

  const c = (await t.customers.get("c1"))!;
  assert.equal(c.contactName, "Kevin Weil", "采购/老板类职位优先");
  assert.equal(c.email, "kevin@openai.com");
  assert.equal(c.emailProvider, "apify");
  assert.equal(c.emailConfidence, "public_found", "没验证过的公开邮箱要走人工确认");
  assert.deepEqual(JSON.parse(c.altEmails), ["ann@openai.com"]);

  const rows = await t.leadSources.list({ where: eq(schema.leadSources.customerId, "c1") });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.channel, "people_lookup");
  assert.equal(rows[0]!.runId, "run-1");
  assert.match(rows[0]!.evidence, /"stage":"exec"/);
});

test("按域名找决策人：人工填过的名字和邮箱不覆盖，域名对不上的结果不落库", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await lead(u.id, "c2", { companyName: "OpenAI", website: "https://openai.com", email: "hello@openai.com", contactName: "Someone Real" });

  const out = await applyExecContacts(t, { id: "run-2", actorId: "b2bdata/executive-email-finder-by-domain" }, [
    { ...HIT, inputDomain: "not-our-customer.com" },
  ]);
  assert.deepEqual(out, [], "对不上客户就什么都不写");

  const c = (await t.customers.get("c2"))!;
  assert.equal(c.email, "hello@openai.com");
  assert.equal(c.contactName, "Someone Real");
});

test("b2bdata 的 no_results 行不算人：不写联系人、不写邮箱", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await lead(u.id, "c3", { companyName: "Hemu Fabric", website: "https://hemu-fabric.com" });
  const out = await applyExecContacts(t, { id: "run-3", actorId: "b2bdata/executive-email-finder-by-domain" }, [
    { inputDomain: "hemu-fabric.com", status: "no_results", message: "No executives found" },
  ]);
  assert.deepEqual(out, []);
  const c = (await t.customers.get("c3"))!;
  assert.equal(c.contactName, "");
  assert.equal(c.email, "");
});

test("按邮箱反查身份：只补还空着的称呼，found:false 不写", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  await lead(u.id, "c4", { companyName: "Contoso", email: "satya@contoso.test" });
  await lead(u.id, "c5", { companyName: "Contoso2", email: "known@contoso.test", contactName: "Already Known" });

  const out = await applyIdentityLookup(t, { id: "run-4", actorId: "neuralverge/neuralverge-email-enrichment" }, [
    { email: "satya@contoso.test", found: true, person: { fullName: "Satya N", title: "Founder", company: "Contoso" } },
    { email: "known@contoso.test", found: true, person: { fullName: "Should Not Win", title: "CEO" } },
    { email: "nobody@contoso.test", found: false, message: "not found" },
  ]);
  assert.deepEqual(out.map((x) => x.customerId), ["c4"], "只有空着称呼的那家会写");
  assert.equal((await t.customers.get("c4"))!.contactName, "Satya N");
  assert.equal((await t.customers.get("c5"))!.contactName, "Already Known");
});

/**
 * 2026-11-29 新增：按人补邮箱（blueskyscraper 的 profileUrls 模式）。
 *
 * 这类结果里**没有公司域名**，只有个人主页 —— 按域名对客户必然是 0 命中，
 * 以前等于「钱花了、邮箱回来了、一行都没写进去」。现在靠启动记录（这个 run 只服务一家）认回客户。
 * 顺带钉住两件事：没有邮箱的 `type:"no-match"` 行不写；`mailbox-verified` 要按 verified 记。
 */
test("按人补邮箱：结果里没有域名，靠启动记录认回唯一客户；no-match 行不写", async () => {
  const u = await createUser();
  const t = tenant(u.id);
  // 海关来的线索：没有官网，所以「邮箱域名必须等于官网域名」这条不能套在它身上
  await lead(u.id, "c6", { companyName: "Four Paws Products" });
  await t.leadSources.insert({
    id: "launch-profile-1",
    customerId: "c6",
    runId: "run-5",
    actorId: "blueskyscraper/linkedin-profile-email-finder",
    channel: "people_lookup",
    sourceUrl: "",
    evidence: JSON.stringify({ stage: "profile", runId: "run-5", ok: true }),
    fields: "[]",
    confidence: "low",
    tags: "[]",
    createdAt: new Date(),
  });

  const out = await applyExecContacts(t, { id: "run-5", actorId: "blueskyscraper/linkedin-profile-email-finder" }, [
    {
      type: "profile",
      fullName: "Ken Buyer",
      title: "Purchasing Manager",
      company: "Four Paws Products",
      email: "ken@client028.test",
      confidence: "verified",
      emailStatus: "mailbox-verified",
      linkedinUrl: "https://www.linkedin.com/in/kenbuyer",
    },
    // 免费档核验名额用完时的那一行：有人名、没有邮箱
    { type: "no-match", fullName: "Second Person", hasEmail: false, inputUrl: "https://www.linkedin.com/in/second" },
  ]);

  assert.equal(out.length, 1);
  assert.equal(out[0]!.customerId, "c6", "没有域名也要认回唯一客户");
  const c = (await t.customers.get("c6"))!;
  assert.equal(c.email, "ken@client028.test");
  assert.equal(c.contactName, "Ken Buyer");
  assert.equal(c.emailConfidence, "verified", "mailbox-verified 不能记成 public_found");
  assert.equal(c.emailProvider, "apify");

  const mine = (await t.leadSources.list({ where: eq(schema.leadSources.customerId, "c6") })).filter((r) => r.runId === "run-5");
  const written = mine.find((r) => r.tags.includes("按人补邮箱"))!;
  assert.ok(written, "写回时标成「按人补邮箱」，和批量域名模式区分开");
  assert.match(written.evidence, /"stage":"profile"/);
});
