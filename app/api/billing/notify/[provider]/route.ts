import { open } from "@/lib/tenancy";
import { getProvider, PaymentError, settleOrder } from "@/lib/payment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 支付平台异步通知：POST /api/billing/notify/wechat | /api/billing/notify/alipay
 * 无需登录（middleware 已放行），身份完全由平台签名证明。
 *
 *   验签 + 解密（provider.verifyCallback）
 *   → 幂等 + 状态机 + 金额校验 + 入账（settleOrder，同一事务）
 *   → 按平台要求应答（微信：204 / {"code":"FAIL"}；支付宝："success"）
 */
export const POST = open<{ provider: string }>(async ({ req, params }) => {
  const provider = getProvider(params.provider);
  if (!provider) return Response.json({ code: "FAIL", message: "unknown provider" }, { status: 404 });
  if (!provider.configured()) return provider.ackFail("支付方式未启用", 503);

  // 必须用原始报文验签，不能先 req.json()
  const body = await req.text();
  if (body.length > 64 * 1024) return provider.ackFail("报文过大", 413);

  let verified;
  try {
    verified = await provider.verifyCallback({ headers: req.headers, body });
  } catch (e) {
    const err = e instanceof PaymentError ? e : new PaymentError("验签异常", 500);
    console.warn(`[payment] ${provider.id} 回调被拒绝：${err.message}`);
    return provider.ackFail(err.message, err.status);
  }

  try {
    const r = await settleOrder(verified);
    if (r.result === "review" || r.result === "unknown_order") {
      console.error(`[payment] ${provider.id} 回调需人工复核：${JSON.stringify(r)}`);
    }
    // 已验签且已落库（含需复核的情况）→ 告诉平台“收到了”，停止重试
    return provider.ackOk();
  } catch (e) {
    // 数据库等临时故障：返回失败，让平台稍后重试（事务已回滚，重试时可再次处理）
    console.error(`[payment] ${provider.id} 入账失败`, e);
    return provider.ackFail("处理失败，请重试", 500);
  }
});
