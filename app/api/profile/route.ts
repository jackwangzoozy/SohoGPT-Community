import { authed } from "@/lib/tenancy";
import { loadProfileCenter } from "@/lib/profile-center";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ t }) => {
  const data = await loadProfileCenter(t);
  return data ? Response.json(data) : Response.json({ error: "未登录" }, { status: 401 });
});

const ProfileBody = z.object({
  name: z.string().trim().max(60),
  company: z.string().trim().max(160),
  position: z.string().trim().max(90),
});

export const PUT = authed(async ({ t, req }) => {
  const parsed = ProfileBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "个人资料格式不正确" }, { status: 400 });
  const profile = await t.updateMe(parsed.data);
  return profile ? Response.json({ ok: true, profile }) : Response.json({ error: "用户不存在" }, { status: 404 });
});
