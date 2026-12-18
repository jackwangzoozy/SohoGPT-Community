import { z } from "zod";
import { authed } from "@/lib/tenancy";
import { buildMarketPlan } from "@/lib/market-plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  companyId: z.string().min(1).max(128),
  country: z.string().trim().min(1).max(80),
  buyerType: z.string().trim().min(1).max(80),
});

export const POST = authed(async ({ t, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "请选择品牌、国家和买家类型" }, { status: 400 });
  const company = await t.companies.get(parsed.data.companyId);
  if (!company) return Response.json({ error: "品牌不存在" }, { status: 404 });
  const product = company.product.trim().slice(0, 300);
  if (!product) return Response.json({ error: "请先在品牌档案填好产品" }, { status: 422 });
  return Response.json({ plan: await buildMarketPlan({ ...parsed.data, product }) });
});
