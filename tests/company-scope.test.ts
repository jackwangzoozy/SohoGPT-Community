import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { api, newUser } from "./api";
import { setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";

before(setupDb);
after(teardownDb);

async function company(userId: string, id: string, name: string) {
  await tenant(userId).companies.insert({ id, name, product: "产品", description: "", advantage: "", website: "", signature: "", createdAt: new Date() });
}

test("同一账号的客户、邮件、资源按公司独立列出", async () => {
  const user = await newUser();
  await company(user.id, "scope-a", "A 公司");
  await company(user.id, "scope-b", "B 公司");

  assert.equal((await api("POST", "/api/customers", { cookie: user.cookie, body: { action: "create", companyId: "scope-a", companyName: "A 客户" } })).status, 200);
  assert.equal((await api("POST", "/api/customers", { cookie: user.cookie, body: { action: "create", companyId: "scope-b", companyName: "B 客户" } })).status, 200);
  const customersA = await api("GET", "/api/customers?companyId=scope-a", { cookie: user.cookie });
  assert.match(customersA.text, /A 客户/);
  assert.doesNotMatch(customersA.text, /B 客户/);

  const t = tenant(user.id);
  await t.emails.insert({ id: "mail-a", companyId: "scope-a", to: "a@buyer.test", subject: "A 邮件", text: "A", status: "draft", createdAt: new Date() });
  await t.emails.insert({ id: "mail-b", companyId: "scope-b", to: "b@buyer.test", subject: "B 邮件", text: "B", status: "draft", createdAt: new Date() });
  const mailA = await api("GET", "/api/emails?tab=drafts&companyId=scope-a", { cookie: user.cookie });
  assert.match(mailA.text, /A 邮件/);
  assert.doesNotMatch(mailA.text, /B 邮件/);

  const formA = new FormData();
  formA.set("companyId", "scope-a");
  formA.set("file", new File(["A resource"], "a.txt", { type: "text/plain" }));
  const formB = new FormData();
  formB.set("companyId", "scope-b");
  formB.set("file", new File(["B resource"], "b.txt", { type: "text/plain" }));
  assert.equal((await api("POST", "/api/files", { cookie: user.cookie, form: formA })).status, 200);
  assert.equal((await api("POST", "/api/files", { cookie: user.cookie, form: formB })).status, 200);
  const filesA = await api("GET", "/api/files?companyId=scope-a", { cookie: user.cookie });
  assert.match(filesA.text, /a\.txt/);
  assert.doesNotMatch(filesA.text, /b\.txt/);
});

test("项目对话锁定所属公司，普通对话保持未绑定", async () => {
  const user = await newUser();
  await company(user.id, "chat-a", "A 公司");
  await company(user.id, "chat-b", "B 公司");
  const a = await api("POST", "/api/conversations", { cookie: user.cookie, body: { action: "create", title: "A 项目", companyId: "chat-a" } });
  const plain = await api("POST", "/api/conversations", { cookie: user.cookie, body: { action: "create", title: "普通对话" } });
  assert.equal(a.status, 200);
  assert.equal(plain.status, 200);

  const list = await api("GET", "/api/conversations", { cookie: user.cookie });
  const rows = list.json.conversations as { title: string; companyId: string }[];
  assert.equal(rows.find((row) => row.title === "A 项目")?.companyId, "chat-a");
  assert.equal(rows.find((row) => row.title === "普通对话")?.companyId, "");

  const mismatch = await api("POST", "/api/chat", {
    cookie: user.cookie,
    body: { conversationId: String(a.json.id), companyId: "chat-b", message: "继续", fileIds: [], deepMode: false },
  });
  assert.equal(mismatch.status, 409);
  assert.match(mismatch.text, /属于另一家公司/);
});
