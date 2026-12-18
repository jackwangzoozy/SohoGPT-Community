import { authed } from "@/lib/tenancy";
import { visibleAnnouncements } from "@/lib/announcements";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 当前登录用户可见、未关闭的公告 */
export const GET = authed(async ({ uid }) => Response.json({ announcements: await visibleAnnouncements(uid) }));
