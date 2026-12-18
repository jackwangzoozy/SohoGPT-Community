import { authed } from "@/lib/tenancy";
import { ledger } from "@/lib/billing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ uid }) => Response.json({ transactions: await ledger(uid) }));
