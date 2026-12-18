/**
 * 批量同步公司签名：公司档案改了签名之后，把还没发出去的信一次性对齐。
 * 重点守两件事：只动未发的信；排期和人工确认标记不能被顺手清掉。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setupDb, teardownDb, createUser, createTestBrand, schema } from "./helpers";
import { tenant } from "../lib/tenancy";
import { refreshCompanySignatures, signatureSyncMessage } from "../lib/signature-sync";

before(setupDb);
after(teardownDb);

const OLD_SIG = "Old Signer\nOld Brand\nold@example.test";
const NEW_SIG = "New Signer\nNew Brand\nnew@example.test";
const BODY = "Your stores carry slow feeders for daily feeding.\n\nWe make them in small batches.\n\nWould a short list help?";

type Seed = {
  to: string;
  status: string;
  signatureText?: string;
  degraded?: boolean;
  followUpN?: number;
  scheduledAt?: Date | null;
  manualApprovedAt?: Date | null;
  deletedAt?: Date | null;
};

async function fixture() {
  const user = await createUser();
  const companyId = await createTestBrand(user, OLD_SIG);
  const t = tenant(user.id);
  const seed = async (m: Seed) => {
    const id = crypto.randomUUID();
    await t.emails.insert({
      id, smtpId: "", to: m.to, subject: "Slow feeders for your shelves",
      text: `${BODY}\n\n${m.signatureText ?? OLD_SIG}`,
      signatureText: m.signatureText === undefined ? OLD_SIG : m.signatureText,
      status: m.status, createdAt: new Date(), companyId,
      degraded: m.degraded ?? false,
      followUpN: m.followUpN ?? 0,
      idempotencyKey: `lead:${companyId}:${m.to}`,
      scheduledAt: m.scheduledAt ?? null,
      manualApprovedAt: m.manualApprovedAt ?? null,
      deletedAt: m.deletedAt ?? null,
    } as never);
    return id;
  };
  return { user, companyId, t, seed };
}

test("改了公司签名：草稿和排好期的信都换成新签名，状态、排期、人工确认都不动", async () => {
  const f = await fixture();
  const at = new Date(Date.now() + 3 * 3600_000);
  const approved = new Date(Date.now() - 3600_000);
  const draft = await f.seed({ to: "a@buyer.test", status: "draft" });
  const queued = await f.seed({ to: "b@buyer.test", status: "queued", scheduledAt: at, manualApprovedAt: approved });

  await f.t.companies.update(f.companyId, { signature: NEW_SIG });
  const report = await refreshCompanySignatures(f.user.id, f.companyId);

  assert.equal(report.changed, 2);
  assert.equal(report.same, 0);
  const a = (await f.t.emails.get(draft))!;
  const b = (await f.t.emails.get(queued))!;
  for (const mail of [a, b]) {
    assert.ok(mail.text.includes(NEW_SIG), "正文里应该是新签名");
    assert.ok(!mail.text.includes("Old Signer"), "旧签名要被替换掉，不是叠加");
    assert.equal(mail.signatureText, NEW_SIG);
  }
  // 排期和确认标记是批量同步和单封「更新签名」最大的区别
  assert.equal(b.status, "queued");
  assert.equal(b.scheduledAt?.getTime(), at.getTime());
  assert.equal(b.manualApprovedAt?.getTime(), approved.getTime());
  assert.equal(a.status, "draft");
  assert.match(signatureSyncMessage(report), /已把 2 封信的签名更新/);
});

test("已经发出去的信、已删除的信不动", async () => {
  const f = await fixture();
  const sent = await f.seed({ to: "c@buyer.test", status: "sent" });
  const sending = await f.seed({ to: "d@buyer.test", status: "sending" });
  const gone = await f.seed({ to: "e@buyer.test", status: "draft", deletedAt: new Date() });

  await f.t.companies.update(f.companyId, { signature: NEW_SIG });
  const report = await refreshCompanySignatures(f.user.id, f.companyId);

  assert.equal(report.changed, 0);
  for (const id of [sent, sending]) {
    const mail = (await f.t.emails.get(id))!;
    assert.ok(mail.text.includes("Old Signer"), "发出去的信不能被改");
  }
  assert.equal(report.items.find((i) => i.id === gone)?.result, "skipped");
});

test("降级草稿和跟进信跳过：前者没有签名段，后者在排队时按档案重算", async () => {
  const f = await fixture();
  const degraded = await f.seed({ to: "f@buyer.test", status: "draft", degraded: true, signatureText: "" });
  const follow = await f.seed({ to: "g@buyer.test", status: "draft", followUpN: 1 });

  await f.t.companies.update(f.companyId, { signature: NEW_SIG });
  const report = await refreshCompanySignatures(f.user.id, f.companyId);

  assert.equal(report.changed, 0);
  assert.equal(report.skipped, 2);
  assert.equal(report.items.find((i) => i.id === degraded)?.result, "skipped");
  assert.equal(report.items.find((i) => i.id === follow)?.result, "skipped");
});

test("已经是新签名的信不重复改，第二次同步是幂等的", async () => {
  const f = await fixture();
  await f.seed({ to: "h@buyer.test", status: "draft" });
  await f.t.companies.update(f.companyId, { signature: NEW_SIG });

  const first = await refreshCompanySignatures(f.user.id, f.companyId);
  assert.equal(first.changed, 1);
  const second = await refreshCompanySignatures(f.user.id, f.companyId);
  assert.equal(second.changed, 0);
  assert.equal(second.same, 1);
  assert.match(signatureSyncMessage(second), /已经是最新的/);
});

test("跨租户同步别人的公司：直接报不存在，一封信都不动", async () => {
  const f = await fixture();
  await f.seed({ to: "i@buyer.test", status: "draft" });
  const stranger = await createUser();
  await assert.rejects(refreshCompanySignatures(stranger.id, f.companyId), /不存在/);
  assert.ok((await f.t.emails.list())[0]!.text.includes("Old Signer"));
});

test("公司档案签名被清空时不给空签名，跳过并报出来", async () => {
  const f = await fixture();
  const id = await f.seed({ to: "j@buyer.test", status: "draft" });
  // senderName 为空 + signature 为空 → signatureForCompany 算不出签名
  await f.t.companies.update(f.companyId, { signature: "", senderName: "", senderTitle: "", senderEmail: "" });
  const report = await refreshCompanySignatures(f.user.id, f.companyId);
  assert.equal(report.changed, 0);
  assert.ok(report.warnings.some((w) => w.includes("缺少邮件签名")), report.warnings.join("|"));
  assert.equal(report.items.find((i) => i.id === id)?.result, "skipped");
  assert.ok((await f.t.emails.get(id))!.text.includes("Old Signer"));
});

test("同一个公司有多封信时全部覆盖，不受 200 条上限影响", async () => {
  const f = await fixture();
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push(await f.seed({ to: `bulk${i}@buyer.test`, status: "draft" }));
  await f.t.companies.update(f.companyId, { signature: NEW_SIG });
  const report = await refreshCompanySignatures(f.user.id, f.companyId);
  assert.equal(report.changed, 12);
  for (const id of ids) assert.equal((await f.t.emails.get(id))!.signatureText, NEW_SIG);
});
