/** 任务 11：公告 + 文档中心 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setupDb, teardownDb, schema } from "./helpers";
import { api, newUser } from "./api";
import { asSystem } from "../lib/tenancy";
import { listDocs, getDoc } from "../lib/docs";
import Markdown from "../app/docs/Markdown";

before(setupDb);
after(teardownDb);

const ids = { info: crypto.randomUUID(), crit: crypto.randomUUID(), off: crypto.randomUUID() };

test("公告：只返回 active 且未关闭的；critical 排前；关闭后隐藏且幂等；只影响自己", async () => {
  await asSystem((tx) =>
    tx.insert(schema.announcements).values([
      { id: ids.info, title: "新功能上线", body: "客户详情页", level: "info", active: true, createdAt: new Date() },
      { id: ids.crit, title: "今晚 23:00 维护", body: "", level: "critical", active: true, createdAt: new Date(Date.now() - 3600_000) },
      { id: ids.off, title: "旧公告", body: "", level: "info", active: false, createdAt: new Date() },
    ]),
  );
  const a = await newUser();
  const b = await newUser();
  const list = async (c: string) => ((await api("GET", "/api/announcements", { cookie: c })).json.announcements as { id: string }[]).map((x) => x.id);

  assert.deepEqual(await list(a.cookie), [ids.crit, ids.info]);
  assert.equal((await api("POST", `/api/announcements/${ids.crit}/dismiss`, { cookie: a.cookie })).status, 200);
  assert.equal((await api("POST", `/api/announcements/${ids.crit}/dismiss`, { cookie: a.cookie })).status, 200, "重复关闭幂等");
  assert.deepEqual(await list(a.cookie), [ids.info]);
  assert.deepEqual(await list(b.cookie), [ids.crit, ids.info], "A 关闭不影响 B");

  assert.equal((await api("POST", `/api/announcements/${ids.off}/dismiss`, { cookie: a.cookie })).status, 404, "下线公告不能关闭");
  assert.equal((await api("POST", `/api/announcements/${crypto.randomUUID()}/dismiss`, { cookie: a.cookie })).status, 404);
  assert.equal((await api("GET", "/api/announcements")).status, 401, "未登录不显示");
});

test("文档：读取 content/docs，标题/摘要来自 frontmatter", () => {
  const docs = listDocs();
  assert.ok(docs.length >= 4);
  assert.deepEqual(docs.map((d) => d.slug).slice(0, 4), ["getting-started", "customers", "email", "credits"]);
  assert.equal(getDoc("email")?.title, "邮件发送与退信");
  assert.ok(docs.every((d) => d.title && d.summary && !d.body.startsWith("---")));
});

test("Markdown 渲染：标题/列表/表格/代码；HTML 原样转义，javascript: 链接被替换", () => {
  const html = renderToStaticMarkup(
    createElement(Markdown, {
      source: "# 标题\n\n- 一\n- **二**\n\n| a | b |\n|---|---|\n| 1 | `x` |\n\n<script>alert(1)</script>\n\n[坏链接](javascript:alert(1)) [好链接](/docs/email)",
    }),
  );
  assert.match(html, /<h1[^>]*>标题<\/h1>/);
  assert.match(html, /<ul[^>]*><li>一<\/li><li><strong[^>]*>二<\/strong><\/li><\/ul>/);
  assert.match(html, /<th[^>]*>a<\/th>/);
  assert.match(html, /<code[^>]*>x<\/code>/);
  assert.ok(!html.includes("<script>"), "原始 HTML 不执行");
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /href="#"[^>]*>坏链接/);
  assert.match(html, /href="\/docs\/email"/);
});
