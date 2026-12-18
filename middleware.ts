import { sessionKey } from "./lib/session-key";
import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { rateLimit } from "./lib/rate-limit";

const COOKIE = "sohobot_session";
const PUBLIC_PAGES = ["/login", "/register", "/reset-password"];
const PUBLIC_API = ["/api/auth/login", "/api/auth/register", "/api/auth/send-code", "/api/auth/reset-password", "/api/billing/notify/"];

async function sessionUserId(req: NextRequest): Promise<string | null> {
  const token = req.cookies.get(COOKIE)?.value;
  const secret = sessionKey();
  if (!token || !secret) return null;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

function clientIp(req: NextRequest): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]!.trim();
  return "unknown";
}

/** 命中限流时返回 429 响应，否则 null */
function rejectIfLimited(kind: "auth" | "chat" | "customers", subject: string): NextResponse | null {
  const r = rateLimit(kind, subject);
  if (r.ok) return null;
  return new NextResponse(JSON.stringify({ error: "请求过于频繁，请稍后再试" }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(r.retryAfter) },
  });
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (pathname.startsWith("/api/")) {
    const isAuthApi = PUBLIC_API.filter((p) => p.startsWith("/api/auth/")).some((p) => pathname.startsWith(p));

    if (isAuthApi) {
      // 认证接口在登录前就限流：按 IP
      const blocked = rejectIfLimited("auth", clientIp(req));
      if (blocked) return blocked;
      return NextResponse.next();
    }

    if (PUBLIC_API.some((p) => pathname.startsWith(p))) return NextResponse.next();

    const uid = await sessionUserId(req);
    if (!uid) return NextResponse.json({ error: "未登录" }, { status: 401 });

    if (pathname === "/api/chat") {
      const blocked = rejectIfLimited("chat", uid);
      if (blocked) return blocked;
    } else if (pathname === "/api/customers") {
      const blocked = rejectIfLimited("customers", uid);
      if (blocked) return blocked;
    }
    return NextResponse.next();
  }

  const ok = (await sessionUserId(req)) !== null;

  if (PUBLIC_PAGES.some((p) => pathname.startsWith(p))) {
    if (ok) return NextResponse.redirect(new URL("/", req.url));
    return NextResponse.next();
  }

  if (!ok) {
    const url = new URL("/login", req.url);
    if (pathname !== "/") url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  // 静态资源不走鉴权：否则登录页要用的品牌图（public/brand/*）会被 307 到 /login，图片裂开
  //
  // ⚠️ `api/company/intake` 和 `api/files` 必须排除，这不是为了省事，是 Next 的硬限制：
  // 只要中间件命中，Next 就会把请求体克隆一份给中间件（`cloneBodyStream`），而克隆上限
  // 硬编码 DEFAULT_BODY_CLONE_SIZE_LIMIT = 10MB。超了它**不报错**，而是给两边都 push(null)，
  // 让下游以为「body 正常结束了」—— 结果就是 42MB 的 PDF 变成 10MB 的残片，解析必然失败，
  // 用户看到的是「文件损坏」。两个路由都走 saveFileStream 流式落盘、且都自己调 authed()
  // 做鉴权，绕开中间件不影响安全性，内存也不再随文件大小走（克隆是 PassThrough，中间件不读就全堆在内存里）。
  // 想让它们重新走中间件，必须同时把 experimental.middlewareClientMaxBodySize 调到 ≥ 上传上限。
  matcher: [
    "/((?!_next/static|_next/image|brand|favicon.ico|icon|apple-icon|api/company/intake|api/files|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico)$).*)",
  ],
};
