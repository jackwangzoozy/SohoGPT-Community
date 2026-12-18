import { authed } from "@/lib/tenancy";
import { buyerSuggestionsFor } from "@/lib/buyer-suggest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 按品牌资料推荐客户类型。
 * · ?companyId= 不传就用第一个品牌
 * · ?product=  传了建任务时选定的产品线，就按这条产品线推荐（不传 = 公司全部产品线）
 * · ?refresh=1 强制重新推荐
 */
export const GET = authed(async ({ uid, req }) => {
  const url = new URL(req.url);
  const r = await buyerSuggestionsFor(uid, url.searchParams.get("companyId") || "", {
    product: url.searchParams.get("product") || undefined,
    refresh: url.searchParams.get("refresh") === "1",
  });
  return Response.json(r);
});
