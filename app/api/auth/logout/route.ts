import { NextResponse } from "next/server";
import { destroySession } from "@/lib/auth";
import { open } from "@/lib/tenancy";

export const runtime = "nodejs";

export const POST = open(async () => {
  await destroySession();
  return NextResponse.json({ ok: true });
});
