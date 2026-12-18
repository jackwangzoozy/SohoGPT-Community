/**
 * API管理中心后台接口（管理员专用）。
 *
 * 为什么读写放在同一个文件里：这个中心的八块内容共享同一套「供应商 / 账户 / 账本 / 告警」口径，
 * 拆成八个 route 只会让同一段校验抄八遍；仓库里 `app/api/settings` 也是这种「GET 带 section、
 * POST 带 action」的写法，保持一致比形式上的 RESTful 更重要。
 *
 * 三条安全约定：
 * 1. 每个入口先 `requireAdmin`，没有例外；
 * 2. **响应里永远不出现明文密钥**，只有末四位提示（`keyHint`）；
 * 3. 任何写操作之后调用 `markProviderChanged()` 刷新进程内可用性快照 —— 这是「后台加 Key 不用重启」的关键。
 */
import { z } from "zod";
import { resolveUnknownLease } from "@/lib/api-center/request-pool";
import { requireAdmin } from "@/lib/admin";
import { authed } from "@/lib/tenancy";
import { createAccount, deleteAccount, rotateKey, setAccountStatus, updateAccount, verifyAccount } from "@/lib/api-center/accounts";
import { updateProvider } from "@/lib/api-center/providers";
import { autoVerifyPending } from "@/lib/api-center/auto-verify";
import { markProviderChanged } from "@/lib/api-center/runtime";
import { alertsView, costView, logsView, monitorView, overview, providerAccountsView, quotaView, schedulingView } from "@/lib/api-center/console";
import { resolveAlert, resolveProviderAlerts } from "@/lib/api-center/alerts";
import { savePolicy } from "@/lib/api-center/policies";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 读：一个入口按 section 分发，页面各自只拉自己那块 */
export const GET = authed(async ({ uid, req }) => {
  await requireAdmin(uid);
  const url = new URL(req.url);
  const section = url.searchParams.get("section") ?? "overview";
  const q = (k: string, d = "") => url.searchParams.get(k) ?? d;

  switch (section) {
    case "providers": {
      // 打开「API 凭据」就顺手把待验证 / 额度周期已重置的账户验一遍（只打免费接口）。
      // 最多等 4 秒：超时的那几个继续在后台跑，页面不为一个供应商的超时卡住。
      const auto = await Promise.race([
        autoVerifyPending({ trigger: "page", max: 3 }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
      return Response.json({ providers: await providerAccountsView(), autoVerify: auto ?? { pending: true } });
    }
    case "scheduling":
      return Response.json(await schedulingView());
    case "quota":
      return Response.json(await quotaView());
    case "monitor":
      return Response.json(await monitorView(Number(q("hours", "24")) || 24));
    case "cost":
      return Response.json(
        await costView({
          days: Number(q("days", "30")) || 30,
          from: q("from") || undefined,
          to: q("to") || undefined,
          campaignId: q("campaignId") || undefined,
          country: q("country") || undefined,
        }),
      );
    case "alerts": {
      const status = q("status", "open");
      return Response.json(await alertsView(status === "resolved" || status === "all" ? status : "open", Number(q("limit", "100")) || 100));
    }
    case "logs":
      return Response.json(
        await logsView({
          providerId: q("providerId") || undefined,
          status: q("status") || undefined,
          campaignId: q("campaignId") || undefined,
          limit: Number(q("limit", "80")) || 80,
        }),
      );
    case "overview":
    default:
      return Response.json({ ...(await overview()), section: "overview" });
  }
});

const Num = z.number().finite().optional();

const CreateBody = z.object({
  action: z.literal("account.create"),
  providerId: z.string().min(1),
  name: z.string().min(1).max(60),
  apiKey: z.string().min(4).optional(),
  externalAccountId: z.string().max(120).optional(),
  quotaGroup: z.string().trim().max(120).optional(),
  unitCostUsd: z.number().finite().min(0).nullable().optional(),
  allowedOperations: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
  priority: z.number().int().min(0).max(9999).optional(),
  plan: z.string().max(40).optional(),
  monthlyBudgetUsd: z.number().finite().min(0).nullable().optional(),
  dailyBudgetUsd: z.number().finite().min(0).nullable().optional(),
  quotaTotal: z.number().finite().min(0).nullable().optional(),
  maxConcurrency: z.number().int().min(0).max(1000).optional(),
  memoryMb: z.number().int().min(0).max(65536).optional(),
  ownerScope: z.enum(["platform", "tenant"]).optional(),
  tenantId: z.string().max(64).optional(),
  verifyNow: z.boolean().optional(),
  notes: z.string().max(500).optional(),
});

const UpdateBody = z.object({
  action: z.literal("account.update"),
  id: z.string().min(1),
  name: z.string().max(60).optional(),
  priority: z.number().int().min(0).max(9999).optional(),
  plan: z.string().max(40).optional(),
  monthlyBudgetUsd: z.number().finite().min(0).nullable().optional(),
  dailyBudgetUsd: z.number().finite().min(0).nullable().optional(),
  quotaTotal: z.number().finite().min(0).nullable().optional(),
  maxConcurrency: z.number().int().min(0).max(1000).optional(),
  memoryMb: z.number().int().min(0).max(65536).optional(),
  externalAccountId: z.string().max(120).optional(),
  quotaGroup: z.string().trim().max(120).optional(),
  unitCostUsd: z.number().finite().min(0).nullable().optional(),
  allowedOperations: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
  notes: z.string().max(500).optional(),
});

const Body = z.union([
  CreateBody,
  UpdateBody,
  z.object({ action: z.literal("account.resolve-usage"), id: z.string().min(1), amount: z.number().finite().min(0), usd: z.number().finite().min(0), basis: z.string().trim().min(8).max(300) }),
  z.object({ action: z.literal("account.pause"), id: z.string().min(1) }),
  z.object({ action: z.literal("account.resume"), id: z.string().min(1) }),
  z.object({ action: z.literal("account.delete"), id: z.string().min(1) }),
  z.object({ action: z.literal("account.rotate"), id: z.string().min(1), apiKey: z.string().min(4), verifyNow: z.boolean().optional() }),
  z.object({ action: z.literal("account.verify"), id: z.string().min(1) }),
  z.object({
    action: z.literal("provider.update"),
    id: z.string().min(1),
    unitPriceUsd: Num,
    priceVerified: z.boolean().optional(),
    schedulingPolicy: z.enum(["priority", "round_robin", "rotate", "quota_first", "cost_first", "manual"]).optional(),
    enabled: z.boolean().optional(),
    note: z.string().max(500).optional(),
  }),
  z.object({
    action: z.literal("policy.save"),
    scope: z.enum(["provider", "step"]),
    scopeKey: z.string().min(1).max(60),
    primaryProvider: z.string().max(40).optional(),
    fallbackProvider: z.string().max(40).optional(),
    policy: z.enum(["priority", "round_robin", "rotate", "quota_first", "cost_first", "manual"]).optional(),
    note: z.string().max(300).optional(),
  }),
  z.object({ action: z.literal("alert.resolve"), dedupeKey: z.string().min(1) }),
  z.object({ action: z.literal("alert.resolveProvider"), providerId: z.string().min(1) }),
]);

export const POST = authed(async ({ uid, req }) => {
  await requireAdmin(uid);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "参数不合法", detail: parsed.error.issues.slice(0, 3) }, { status: 400 });
  const body = parsed.data;

  try {
    switch (body.action) {
      case "account.create": {
        const { verify, id } = await createAccount({
          providerId: body.providerId,
          name: body.name,
          apiKey: body.apiKey,
          externalAccountId: body.externalAccountId,
          priority: body.priority,
          plan: body.plan,
          monthlyBudgetUsd: body.monthlyBudgetUsd,
          dailyBudgetUsd: body.dailyBudgetUsd,
          quotaTotal: body.quotaTotal,
          maxConcurrency: body.maxConcurrency,
          memoryMb: body.memoryMb,
          ownerScope: body.ownerScope,
          tenantId: body.tenantId,
          verifyNow: body.verifyNow,
          quotaGroup: body.quotaGroup,
          unitCostUsd: body.unitCostUsd,
          allowedOperations: body.allowedOperations,
          notes: body.notes,
        });
        await markProviderChanged();
        return Response.json({ ok: true, id, verify });
      }
      case "account.update": {
        // 显式列举要改的字段：不要把整个 body 透传给 updateAccount（那里会忽略多余字段，
        // 但显式列举能保证「新增字段时不会意外被写进数据库」）
        await updateAccount(body.id, {
          name: body.name,
          priority: body.priority,
          plan: body.plan,
          monthlyBudgetUsd: body.monthlyBudgetUsd,
          dailyBudgetUsd: body.dailyBudgetUsd,
          quotaTotal: body.quotaTotal,
          maxConcurrency: body.maxConcurrency,
          memoryMb: body.memoryMb,
          externalAccountId: body.externalAccountId,
          quotaGroup: body.quotaGroup,
          unitCostUsd: body.unitCostUsd,
          allowedOperations: body.allowedOperations,
          notes: body.notes,
        });
        await markProviderChanged();
        return Response.json({ ok: true });
      }
      case "account.resolve-usage":
        await resolveUnknownLease(body.id, { amount: body.amount, usd: body.usd }, body.basis);
        await markProviderChanged();
        return Response.json({ ok: true });
      case "account.pause":
        await setAccountStatus(body.id, "paused");
        await markProviderChanged();
        return Response.json({ ok: true });
      case "account.resume":
        await setAccountStatus(body.id, "active");
        await markProviderChanged();
        return Response.json({ ok: true });
      case "account.delete":
        await deleteAccount(body.id);
        await markProviderChanged();
        return Response.json({ ok: true });
      case "account.rotate": {
        const verify = await rotateKey(body.id, body.apiKey, { verifyNow: body.verifyNow });
        await markProviderChanged();
        return Response.json({ ok: true, verify });
      }
      case "account.verify": {
        const result = await verifyAccount(body.id);
        await markProviderChanged();
        return Response.json({ ok: true, verify: result });
      }
      case "provider.update": {
        await updateProvider(body.id, {
          unitPriceUsd: body.unitPriceUsd,
          priceVerified: body.priceVerified,
          schedulingPolicy: body.schedulingPolicy,
          enabled: body.enabled,
          note: body.note,
        });
        return Response.json({ ok: true });
      }
      case "policy.save": {
        // 平台级配置表的写入放在 lib/api-center/policies.ts：路由不直接碰 @/lib/db 或 asSystem
        await savePolicy({
          scope: body.scope,
          scopeKey: body.scopeKey,
          primaryProvider: body.primaryProvider,
          fallbackProvider: body.fallbackProvider,
          policy: body.policy,
          note: body.note,
        });
        await markProviderChanged();
        return Response.json({ ok: true });
      }
      case "alert.resolve":
        await resolveAlert(body.dedupeKey);
        return Response.json({ ok: true });
      case "alert.resolveProvider":
        await resolveProviderAlerts(body.providerId);
        return Response.json({ ok: true });
      default:
        return Response.json({ error: "未知操作" }, { status: 400 });
    }
  } catch (e) {
    // createAccount / rotateKey 里用的是带 status 的 Error（409 重复 Key、400 参数、404 不存在）
    const err = e as Error & { status?: number };
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    return Response.json({ error: err.message || "操作失败" }, { status });
  }
});
