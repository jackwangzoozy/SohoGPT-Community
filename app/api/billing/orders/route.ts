import { authed } from "@/lib/tenancy";
import { z } from "zod";
import { ensurePackages } from "@/lib/billing";
import { getProvider, mockPaymentAllowed, PaymentError } from "@/lib/payment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 只接受套餐 id 与支付方式；金额/积分字段即使传了也会被 zod 丢弃
const Body = z.object({
  packageId: z.string(),
  method: z.enum(["wechat", "alipay", "card"]).default("wechat"),
});

export const POST = authed(async ({ t, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });

  // 金额与积分只取服务端套餐表
  const pkg = (await ensurePackages()).find((p) => p.id === parsed.data.packageId && p.active);
  if (!pkg) return Response.json({ error: "套餐不存在" }, { status: 404 });

  const method = parsed.data.method;
  const provider = getProvider(method);
  const live = Boolean(provider?.configured());
  if (!live && !mockPaymentAllowed(method)) {
    return Response.json({ error: "该支付方式暂未开通" }, { status: 503 });
  }

  const id = crypto.randomUUID();
  await t.orders.insert({
    id,
    packageId: pkg.id,
    credits: pkg.credits,
    priceCents: pkg.priceCents,
    method,
    status: "pending",
    createdAt: new Date(),
  });

  if (!live || !provider) {
    return Response.json({ ok: true, orderId: id, amountCents: pkg.priceCents, mode: "mock" });
  }

  try {
    const { codeUrl } = await provider.createOrder({
      orderId: id,
      amountCents: pkg.priceCents, // 服务端订单金额
      description: `SohoGPT2.0 ${pkg.name} ${pkg.credits} 积分`,
    });
    await t.orders.update(id, { codeUrl });
    return Response.json({ ok: true, orderId: id, amountCents: pkg.priceCents, mode: "live", codeUrl });
  } catch (e) {
    await t.orders.update(id, { status: "failed" });
    const err = e instanceof PaymentError ? e : new PaymentError("下单失败", 502);
    return Response.json({ error: err.message }, { status: err.status });
  }
});
