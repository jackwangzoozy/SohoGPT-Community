/**
 * 测试工具：内存 PGlite + 直接调用路由 handler（不起 HTTP 服务）。
 * 每个 *.test.ts 由 node:test 在独立子进程运行，各自拥有一个全新的内存数据库。
 */
// 默认内存 PGlite；设置 TEST_DATABASE_URL 时改用真实 Postgres（请用一次性的测试库！）
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else {
  delete process.env.DATABASE_URL;
  process.env.PGLITE_DIR = "memory://";
}
process.env.WORKER_MODE = "off";
delete process.env.EMAIL_VERIFY_URL;
delete process.env.EMAIL_VERIFY_TOKEN;
process.env.MAIL_SECRET_KEY ||= crypto.randomUUID();
process.env.SESSION_SECRET ||= "test-secret-test-secret-test-secret-123456";

import { mock } from "node:test";
import { promises as dns } from "node:dns";
import { eq } from "drizzle-orm";
import { closeDb, migrateDb, schema } from "../lib/db";
import { signSession } from "../lib/auth";
import { asSystem } from "../lib/tenancy";

export { schema };

export async function setupDb() {
  mock.method(dns, "resolveMx", async () => [{ priority: 10, exchange: "mx.test" }]);
  await migrateDb();
}

export async function teardownDb() {
  await closeDb();
}

export type TestUser = { id: string; email: string; cookie: string };

let seq = 0;
export async function createUser(credits = 1000): Promise<TestUser> {
  const id = crypto.randomUUID();
  const email = `u${++seq}-${id.slice(0, 6)}@client099.test`;
  await asSystem((tx) =>
    tx.insert(schema.users).values({ id, email, passwordHash: "x", credits, tokensUsed: 0, createdAt: new Date() }),
  );
  return { id, email, cookie: `sohobot_session=${await signSession(id)}` };
}

export async function createTestBrand(user: TestUser, signature = "") {
  const { POST } = await import("../app/api/settings/route");
  const result = await call(POST, "POST", "/api/settings", { cookie: user.cookie, body: { action: "company.save", name: "Test Brand", signature } });
  if (result.status !== 200) throw new Error("创建测试品牌失败");
  return String(result.json.id);
}

export async function createTestMailbox(user: TestUser, companyId: string) {
  const { POST } = await import("../app/api/settings/route");
  const result = await call(POST, "POST", "/api/settings", { cookie: user.cookie, body: {
    action: "smtp.save", email: "team@brand.test", host: "smtp.brand.test", port: 465, user: "team",
    secretEnv: "TEST_MAIL", dailyLimit: 10, companyIds: [companyId],
  } });
  if (result.status !== 200) throw new Error("创建测试邮箱失败");
  return String(result.json.id);
}

export async function userRow(id: string) {
  const [u] = await asSystem((tx) =>
    tx.select().from(schema.users).where(eq(schema.users.id, id)).limit(1),
  );
  return u;
}

type Handler<P> = (req: Request, ctx: { params: Promise<P> }) => Promise<Response>;

export type CallInit<P> = {
  cookie?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  params?: P;
  query?: Record<string, string>;
};

/** 直接调用 route handler，返回状态码与解析后的 JSON（非 JSON 时为文本） */
export async function call<P = Record<string, never>>(
  handler: Handler<P>,
  method: string,
  path: string,
  init: CallInit<P> = {},
) {
  const url = new URL(path, "http://client099.test");
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  let body: string | undefined = init.rawBody;
  if (init.body !== undefined) {
    body = JSON.stringify(init.body);
    headers.set("content-type", "application/json");
  }
  const req = new Request(url, { method, headers, body });
  const res = await handler(req, { params: Promise.resolve((init.params ?? {}) as P) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { _text: text };
  }
  return { status: res.status, json, headers: res.headers };
}
