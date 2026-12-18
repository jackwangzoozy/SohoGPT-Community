import { authed } from "@/lib/tenancy";
import { mockPaymentAllowed, settleMock } from "@/lib/payment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 订单状态（前端扫码后轮询） */
export const GET = authed<{ id: string }>(async ({ t, params }) => {
  const o = await t.orders.get(params.id);
  if (!o) return Response.json({ error: "订单不存在" }, { status: 404 });
  return Response.json({
    id: o.id,
    status: o.status,
    method: o.method,
    amountCents: o.priceCents,
    credits: o.credits,
    codeUrl: o.codeUrl,
    paidAt: o.paidAt,
  });
});

/**
 * 模拟支付：仅本地开发 / 显式 PAYMENT_MOCK=1 时可用；正式部署或已接入真实通道时返回 403。
 * 真实到账只走 /api/billing/notify/{provider}（验签 + 幂等）。
 */
export const POST = authed<{ id: string }>(async ({ t, uid, params }) => {
  const order = await t.orders.get(params.id);
  if (!order) return Response.json({ error: "订单不存在" }, { status: 404 });
  if (!mockPaymentAllowed(order.method)) {
    return Response.json({ error: "模拟支付已关闭，请使用真实支付" }, { status: 403 });
  }
  const r = await settleMock(uid, order.id);
  if (r.status === 404) return Response.json({ error: "订单不存在" }, { status: 404 });
  if (r.already) return Response.json({ ok: true, balance: undefined, already: true });
  return Response.json({ ok: true, balance: r.balance, added: r.added });
});
