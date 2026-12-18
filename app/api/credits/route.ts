import { authed } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ t }) => {
  const u = await t.me();
  if (!u) return Response.json({ error: "未登录" }, { status: 401 });
  return Response.json({ balance: u.credits, tokensUsed: u.tokensUsed });
});
