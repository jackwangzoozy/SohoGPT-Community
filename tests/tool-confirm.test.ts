/**
 * 任务 6：工具调用确认门控 + 停止生成。
 * 用一个本地“OpenAI 兼容”假模型服务走真实的 streamChat / tool_calls 路径（不调用真实模型）。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { createUser, setupDb, teardownDb, schema, type TestUser } from "./helpers";
import * as chat from "../app/api/chat/route";
import { asSystem } from "../lib/tenancy";

let server: http.Server;
let nextTool: { name: string; args: string } | null = null;

before(async () => {
  await setupDb();
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msgs = (JSON.parse(body) as { messages: { role: string; content: string }[] }).messages;
      const last = msgs[msgs.length - 1]!;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (last.role === "user" && last.content.includes("慢慢说")) {
        let i = 0;
        const t = setInterval(() => {
          if (i >= 60 || res.destroyed) {
            clearInterval(t);
            if (!res.destroyed) {
              send({ choices: [{ delta: {}, finish_reason: "stop" }] });
              res.end("data: [DONE]\n\n");
            }
            return;
          }
          send({ choices: [{ delta: { content: `片段${i++} ` } }] });
        }, 40);
        res.on("close", () => clearInterval(t));
        return;
      }
      if (last.role === "user" && nextTool) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_model_0", function: { name: nextTool.name, arguments: nextTool.args } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else {
        send({ choices: [{ delta: { content: `收到工具结果：${last.content.slice(0, 80)}` } }] });
        send({ choices: [{ delta: {}, finish_reason: "stop" }] });
      }
      send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.AI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.AI_API_KEY = "test-key";
  process.env.TOOL_CONFIRM_TIMEOUT_MS = "1500";
});
after(async () => {
  server.close();
  await teardownDb();
});

type Ev = Record<string, unknown> & { type: string };

/** 发起一次聊天，逐个事件回调；onEvent 返回 "abort" 时中断请求（模拟点“停止生成”） */
async function chatStream(u: TestUser, message: string, onEvent: (ev: Ev) => Promise<void | "abort"> | void | "abort", deepMode = false) {
  const ac = new AbortController();
  const req = new Request("http://client099.test/api/chat", {
    method: "POST",
    headers: { cookie: u.cookie, "content-type": "application/json" },
    body: JSON.stringify({ message, deepMode }),
    signal: ac.signal,
  });
  const res = await chat.POST(req);
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const events: Ev[] = [];
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, i).replace(/^data: /, "");
        buf = buf.slice(i + 2);
        const ev = JSON.parse(line) as Ev;
        events.push(ev);
        if ((await onEvent(ev)) === "abort") {
          const runId = events.find(e=>e.type==="start")!.runId;
          const { POST } = await import("../app/api/chat/progress/route");
          const stopped=await POST(new Request("http://client099.test/api/chat/progress",{method:"POST",headers:{cookie:u.cookie,"content-type":"application/json"},body:JSON.stringify({runId})}),{params:Promise.resolve({})});
          assert.equal((await stopped.json()).ok,true);
          ac.abort();
          void reader.cancel().catch(() => {});
          return events;
        }
      }
    }
  } catch {
    /* 中断 */
  }
  return events;
}

const confirm = (u: TestUser, callId: string, approved: boolean) =>
  chat.POST(
    new Request("http://client099.test/api/chat", {
      method: "POST",
      headers: { cookie: u.cookie, "content-type": "application/json" },
      body: JSON.stringify({ toolConfirm: callId, approved }),
    }),
  );

const leadsOf = (uid: string) => asSystem((tx) => tx.select().from(schema.customers).where(eq(schema.customers.userId, uid)));

test("read 工具（list_leads）直接执行，不发 confirm_tool", async () => {
  const u = await createUser();
  nextTool = { name: "list_leads", args: "{}" };
  const evs = await chatStream(u, "看看我的线索", () => {});
  assert.ok(!evs.some((e) => e.type === "confirm_tool"));
  const r = evs.find((e) => e.type === "tool_result");
  assert.equal(r?.ok, true);
  assert.ok(evs.some((e) => e.type === "done"));
});

test("write 工具（add_lead）：先发 confirm_tool 并暂停；批准后才写入", async () => {
  const u = await createUser();
  nextTool = { name: "add_lead", args: JSON.stringify({ companyName: "Approved GmbH", email: "a@client007.test" }) };
  let sawConfirm: Ev | undefined;
  const evs = await chatStream(u, "加一个客户", async (ev) => {
    if (ev.type === "confirm_tool") {
      sawConfirm = ev;
      // 暂停期间工具尚未执行
      assert.equal((await leadsOf(u.id)).length, 0);
      const r = await confirm(u, String(ev.callId), true);
      assert.equal(r.status, 200);
    }
  });
  assert.equal(sawConfirm?.name, "add_lead");
  assert.equal(sawConfirm?.risk, "write");
  assert.ok(String(sawConfirm?.args).includes("Approved GmbH"));
  const order = evs.map((e) => e.type);
  assert.ok(order.indexOf("tool_call") < order.indexOf("confirm_tool") && order.indexOf("confirm_tool") < order.indexOf("tool_result"));
  assert.equal(evs.find((e) => e.type === "tool_result")?.ok, true);
  assert.deepEqual((await leadsOf(u.id)).map((c) => c.companyName), ["Approved GmbH"]);
});

test("write 工具：用户拒绝 → 不执行，tool_result 返回拒绝原因", async () => {
  const u = await createUser();
  nextTool = { name: "add_lead", args: JSON.stringify({ companyName: "Rejected Ltd" }) };
  const evs = await chatStream(u, "加一个客户", async (ev) => {
    if (ev.type === "confirm_tool") await confirm(u, String(ev.callId), false);
  });
  const r = evs.find((e) => e.type === "tool_result");
  assert.equal(r?.ok, false);
  assert.match(String(r?.error), /拒绝/);
  assert.equal((await leadsOf(u.id)).length, 0);
});

test("超时未确认（测试中 1.5s，生产 60s）→ 视为拒绝；过期后再批准无效", async () => {
  const u = await createUser();
  nextTool = { name: "save_draft", args: JSON.stringify({ leadId: "x", subject: "s", body: "b" }) };
  let callId = "";
  const started = Date.now();
  const evs = await chatStream(u, "写封信", (ev) => {
    if (ev.type === "confirm_tool") callId = String(ev.callId);
  });
  assert.ok(Date.now() - started >= 1400);
  const r = evs.find((e) => e.type === "tool_result");
  assert.equal(r?.ok, false);
  assert.match(String(r?.error), /超时/);
  assert.equal((await confirm(u, callId, true)).status, 404);
});

test("别人不能替我确认（写操作仍需确认）", async () => {
  const u = await createUser();
  const attacker = await createUser();
  nextTool = { name: "add_lead", args: JSON.stringify({ companyName: "Victim Co" }) };
  const evs = await chatStream(u, "加一个客户", async (ev) => {
    if (ev.type === "confirm_tool") {
      assert.equal((await confirm(attacker, String(ev.callId), true)).status, 404);
      await confirm(u, String(ev.callId), false);
    }
  });
  assert.equal(evs.find((e) => e.type === "tool_result")?.ok, false);
  assert.equal((await leadsOf(u.id)).length, 0);

});

test("停止生成：中断请求后服务端停止调用模型，已生成部分落库并标记 interrupted", async () => {
  const u = await createUser();
  nextTool = null;
  let texts = 0;
  const evs = await chatStream(u, "请慢慢说一段话", (ev) => {
    if (ev.type === "text" && ++texts >= 3) return "abort";
  });
  const convId = String(evs.find((e) => e.type === "start")?.conversationId);
  // 等服务端 finally 落库
  let saved: { content: string; meta: string } | undefined;
  for (let i = 0; i < 40 && !saved; i++) {
    await new Promise((r) => setTimeout(r, 50));
    [saved] = await asSystem((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.conversationId, convId)).then((rows) => rows.filter((m) => m.role === "assistant")),
    );
  }
  assert.ok(saved, "已生成内容应落库");
  assert.match(saved.content, /片段0/);
  assert.ok(!saved.content.includes("片段59"), "中断后不应继续生成到结尾");
  assert.equal((JSON.parse(saved.meta) as { interrupted: boolean }).interrupted, true);
});

test("停止生成发生在等待确认期间 → 确认记录置为 aborted，工具不执行", async () => {
  const u = await createUser();
  nextTool = { name: "add_lead", args: JSON.stringify({ companyName: "Stopped Inc" }) };
  let callId = "";
  await chatStream(u, "加一个客户", (ev) => {
    if (ev.type === "confirm_tool") {
      callId = String(ev.callId);
      return "abort";
    }
  });
  await new Promise((r) => setTimeout(r, 600));
  const [row] = await asSystem((tx) => tx.select().from(schema.toolConfirmations).where(eq(schema.toolConfirmations.callId, callId)));
  assert.equal(row?.status, "aborted");
  assert.equal((await leadsOf(u.id)).length, 0);
});

test("复现（0071 验收）：AI 自己合计“46.4 积分”和流水 51 对不上 → 服务端按余额前后差发 spent，并存进这条回复", async () => {
  const u = await createUser(500);
  const start = (await asSystem((tx) => tx.select().from(schema.users).where(eq(schema.users.id, u.id))))[0]!.credits;
  nextTool = { name: "list_leads", args: "{}" };
  const evs = await chatStream(u, "看看我的线索", () => {});
  const c = evs.find((e) => e.type === "credits")!;
  assert.equal(typeof c.spent, "number");
  assert.equal(c.spent, start - Number(c.balance));
  const msgs = await asSystem((tx) => tx.select().from(schema.messages).where(eq(schema.messages.role, "assistant")));
  const mine = msgs.filter((m) => m.meta && JSON.parse(m.meta).spent === c.spent);
  assert.ok(mine.length >= 1, "spent 存进回复的 meta，刷新页面后还能看到");
});

test("0085：断开 reader 后仍落库；重复提交、轮询和重开只读，不再执行或预扣", async () => {
  const u = await createUser(),
    stranger = await createUser(),
    runId = crypto.randomUUID();
  const request = () =>
    new Request("http://client099.test/api/chat", {
      method: "POST",
      headers: { cookie: u.cookie, "content-type": "application/json" },
      body: JSON.stringify({ message: "慢慢说", runId }),
    });
  const reader = (await chat.POST(request())).body!.getReader();
  const start = JSON.parse(
    new TextDecoder()
      .decode((await reader.read()).value)
      .trim()
      .slice(5),
  );
  assert.equal(start.runId, runId);
  await reader.cancel();
  const { readRun, claimCall, card, emptyProgress } = await import("../lib/chat-progress");
  assert.equal((await chat.POST(request())).status, 409);
  assert.equal(await readRun(stranger.id, runId, null), null);
  assert.equal(await readRun(stranger.id, null, start.conversationId), null);
  const callId = crypto.randomUUID(),
    snap = card(callId, Date.now(), emptyProgress("模拟"));
  assert.deepEqual(
    (await Promise.all([claimCall(u.id, runId, callId, snap), claimCall(u.id, runId, callId, snap)])).sort(),
    [false, true],
  );
  for (let i = 0; i < 150; i++) {
    if ((await readRun(u.id, null, start.conversationId))?.completed) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.equal((await readRun(u.id, runId, null))?.status, "done");
  const { tenant } = await import("../lib/tenancy");
  const t = tenant(u.id);
  const messages = await t.messages.list();
  assert.equal(messages.length, 2);
  assert.match(messages.find((m) => m.role === "assistant")!.content, /片段59/);
  assert.equal((await t.transactions.list()).filter((x) => x.note === "对话预扣").length, 1);
});
