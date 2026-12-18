import { NextResponse } from "next/server";
import { authed } from "@/lib/tenancy";
import { isAdminEmail } from "@/lib/admin";
import { aiKey, aiModel } from "@/lib/env";

export const runtime = "nodejs";

export const GET = authed(async ({ t }) => {
  const u = await t.me();
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  // 首页「AI 已配置」必须来自真实配置，不能写死。
  // 只回布尔值和模型名，不回密钥本身。
  const key = aiKey();
  return NextResponse.json({
    id: u.id,
    email: u.email,
    name: u.name,
    company: u.company,
    position: u.position,
    credits: u.credits,
    tokensUsed: u.tokensUsed,
    isAdmin: isAdminEmail(u.email),
    /** 是否真的有可用的模型密钥（决定首页显示「AI 已配置」还是「AI 服务待接入」） */
    aiConfigured: Boolean(key),
    /** 当前会用的模型名，便于排查「配了但接错模型」 */
    aiModelName: key ? aiModel() : "",
    /** 测试环境顶部横条文字（APP_ENV_LABEL），正式环境为空 */
    envLabel: (process.env.APP_ENV_LABEL || "").slice(0, 40),
  });
});
