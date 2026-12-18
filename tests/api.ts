/**
 * 统一的 API 客户端，两种模式跑同一套用例：
 *
 * 1) 默认（进程内）：直接调用 app/api/** 的 route handler，数据库是内存 PGlite。不需要构建，几秒跑完。
 * 2) E2E：设置 E2E_BASE_URL=http://127.0.0.1:3000 时，改为对真实运行的实例发 HTTP 请求
 *    （next build && next start / docker compose），用户通过 /api/auth/register 注册，走完整的 middleware + Cookie。
 */
import "./helpers";
import { createUser as createUserDb, type TestUser } from "./helpers";

import * as authRegister from "../app/api/auth/register/route";
import * as authMe from "../app/api/auth/me/route";
import * as chat from "../app/api/chat/route";
import * as collectors from "../app/api/collectors/route";
import * as conversations from "../app/api/conversations/route";
import * as credits from "../app/api/credits/route";
import * as customers from "../app/api/customers/route";
import * as customerById from "../app/api/customers/[id]/route";
import * as customerMerge from "../app/api/customers/[id]/merge/route";
import * as drafts from "../app/api/drafts/route";
import * as emails from "../app/api/emails/route";
import * as files from "../app/api/files/route";
import * as fileById from "../app/api/files/[id]/route";
import * as scheduledTasks from "../app/api/scheduled-tasks/route";
import * as settings from "../app/api/settings/route";
import * as campaigns from "../app/api/autopilot/campaigns/route";
import * as campaignById from "../app/api/autopilot/campaigns/[id]/route";
import * as orders from "../app/api/billing/orders/route";
import * as orderById from "../app/api/billing/orders/[id]/route";
import * as redeem from "../app/api/billing/redeem/route";
import * as transactions from "../app/api/billing/transactions/route";
import * as stats from "../app/api/stats/route";
import * as announcements from "../app/api/announcements/route";
import * as dismiss from "../app/api/announcements/[id]/dismiss/route";
import * as actors from "../app/api/actors/route";
import * as actorRun from "../app/api/actors/runs/[id]/route";

export const BASE = process.env.E2E_BASE_URL?.replace(/\/+$/, "");
export const E2E = Boolean(BASE);

type Params = Record<string, string>;
/** params 用 Promise<never>：任何 { params: Promise<P> } 形态的 handler 都能赋值给它 */
type Handler = (req: Request, ctx: { params: Promise<never> }) => Promise<Response>;
type Mod = Partial<Record<"GET" | "POST" | "PATCH" | "DELETE", Handler>>;

const ROUTES: [RegExp, Mod, string[]][] = [
  [/^\/api\/auth\/register$/, authRegister satisfies Mod, []],
  [/^\/api\/auth\/me$/, authMe satisfies Mod, []],
  [/^\/api\/chat$/, chat satisfies Mod, []],
  [/^\/api\/collectors$/, collectors satisfies Mod, []],
  [/^\/api\/conversations$/, conversations satisfies Mod, []],
  [/^\/api\/credits$/, credits satisfies Mod, []],
  [/^\/api\/customers$/, customers satisfies Mod, []],
  [/^\/api\/customers\/([^/]+)$/, customerById satisfies Mod, ["id"]],
  [/^\/api\/customers\/([^/]+)\/merge$/, customerMerge satisfies Mod, ["id"]],
  [/^\/api\/drafts$/, drafts satisfies Mod, []],
  [/^\/api\/emails$/, emails satisfies Mod, []],
  [/^\/api\/files$/, files satisfies Mod, []],
  [/^\/api\/files\/([^/]+)$/, fileById satisfies Mod, ["id"]],
  [/^\/api\/scheduled-tasks$/, scheduledTasks satisfies Mod, []],
  [/^\/api\/settings$/, settings satisfies Mod, []],
  [/^\/api\/autopilot\/campaigns$/, campaigns satisfies Mod, []],
  [/^\/api\/autopilot\/campaigns\/([^/]+)$/, campaignById satisfies Mod, ["id"]],
  [/^\/api\/billing\/orders$/, orders satisfies Mod, []],
  [/^\/api\/billing\/orders\/([^/]+)$/, orderById satisfies Mod, ["id"]],
  [/^\/api\/billing\/redeem$/, redeem satisfies Mod, []],
  [/^\/api\/billing\/transactions$/, transactions satisfies Mod, []],
  [/^\/api\/stats$/, stats satisfies Mod, []],
  [/^\/api\/announcements$/, announcements satisfies Mod, []],
  [/^\/api\/announcements\/([^/]+)\/dismiss$/, dismiss satisfies Mod, ["id"]],
  [/^\/api\/actors$/, actors satisfies Mod, []],
  [/^\/api\/actors\/runs\/([^/]+)$/, actorRun satisfies Mod, ["id"]],
];

export type ApiResult = { status: number; json: Record<string, unknown>; text: string };

export async function api(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  opts: { cookie?: string; body?: unknown; form?: FormData } = {},
): Promise<ApiResult> {
  const headers = new Headers();
  if (opts.cookie) headers.set("cookie", opts.cookie);
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers.set("content-type", "application/json");
  }

  let res: Response;
  if (BASE) {
    res = await fetch(`${BASE}${path}`, { method, headers, body, redirect: "manual" });
  } else {
    const url = new URL(path, "http://client099.test");
    const hit = ROUTES.find(([re]) => re.test(url.pathname));
    if (!hit) throw new Error(`测试路由表里没有 ${url.pathname}`);
    const [re, mod, names] = hit;
    const handler = mod[method];
    if (!handler) return { status: 405, json: {}, text: "" };
    const m = re.exec(url.pathname)!;
    const params: Params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)]));
    res = await handler(new Request(url, { method, headers, body }), { params: Promise.resolve(params) as Promise<never> });
  }
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    /* SSE / 文件下载等非 JSON 响应 */
  }
  return { status: res.status, json, text };
}

/** 新建一个登录用户：进程内直接写库 + 签 Cookie；E2E 模式走注册接口拿 Set-Cookie */
export async function newUser(initialCredits = 1000): Promise<TestUser> {
  if (!BASE) return createUserDb(initialCredits);
  const email = `e2e-${crypto.randomUUID().slice(0, 8)}@client099.test`;
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "e2e-password" }),
  });
  if (!res.ok) throw new Error(`注册失败 ${res.status}`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  const me = await api("GET", "/api/auth/me", { cookie });
  return { id: String(me.json.id), email, cookie };
}
