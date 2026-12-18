import { authed } from "@/lib/tenancy";
import { ensurePackages } from "@/lib/billing";
import { getProvider, mockPaymentAllowed } from "@/lib/payment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ t }) => {
  // 下架的套餐不给用户看（管理后台里仍能看到并重新上架）
  const packages = (await ensurePackages()).filter((p) => p.active);
  const user = await t.me();
  return Response.json({
    packages,
    balance: user?.credits ?? 0,
    methods: [
      { id: "wechat", name: "微信支付" },
      { id: "alipay", name: "支付宝" },
      { id: "card", name: "银行卡" },
    ]
      .map((m) => ({
        ...m,
        note: getProvider(m.id)?.configured() ? "" : mockPaymentAllowed(m.id) ? "模拟" : "未开通",
      }))
      .filter((m) => m.note !== "未开通"),
  });
});
