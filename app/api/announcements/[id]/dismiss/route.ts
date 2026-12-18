import { authed } from "@/lib/tenancy";
import { dismissAnnouncement } from "@/lib/announcements";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 关闭一条公告（只对当前用户生效，可重复调用） */
export const POST = authed<{ id: string }>(async ({ uid, params }) => {
  if (!(await dismissAnnouncement(uid, params.id))) return Response.json({ error: "公告不存在" }, { status: 404 });
  return Response.json({ ok: true });
});
