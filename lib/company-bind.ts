import type { TenantRepos } from "@/lib/tenancy";

type Binding = { companyId?: string | null; smtpId?: string | null; smtpIds?: string | null };

function idList(raw: string | null | undefined): string[] | null {
  try {
    const ids: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(ids) && ids.every((id) => typeof id === "string" && id.length > 0) ? ids : null;
  } catch {
    return null;
  }
}

export async function resolveCampaignBrand(t: TenantRepos, binding: Binding) {
  const companies = await t.companies.list();
  const existing = new Set(companies.map((c) => c.id));
  const invalid = (reason: string) => ({ company: null, reason, needsSelection: false } as const);
  if (binding.companyId && !existing.has(binding.companyId)) return invalid("任务品牌不存在，请重新选择本账号的品牌");
  let candidates = companies.filter((c) => !binding.companyId || c.id === binding.companyId);
  const pool = idList(binding.smtpIds);
  if (!pool) return invalid("发件邮箱池格式无效，请重新选择邮箱");
  if (binding.smtpId && pool.length && !pool.includes(binding.smtpId)) return invalid("主发件邮箱与邮箱池不一致，请重新选择");
  let unbound: string | null = null;
  for (const id of new Set([...pool, ...(binding.smtpId ? [binding.smtpId] : [])])) {
    const box = await t.smtpAccounts.get(id);
    if (!box) return invalid("发件邮箱不存在，请重新选择本账号的邮箱");
    const ids = idList(box.companyIds);
    if (!ids || ids.some((brand) => !existing.has(brand))) return invalid(`邮箱 ${box.email} 的品牌绑定已失效，请在设置中重新选择品牌`);
    if (!ids.length) {
      unbound = box.email;
      continue;
    }
    candidates = candidates.filter((c) => ids.includes(c.id));
    if (!candidates.length) return invalid(`邮箱 ${box.email} 与任务或池内其他邮箱没有共同品牌，请调整品牌或邮箱池`);
  }
  if (unbound !== null) return { company: null, reason: `发件邮箱${unbound ? " " + unbound : ""}未绑定品牌，请在设置中选择品牌`, needsSelection: true } as const;
  if (!binding.companyId || candidates.length !== 1) {
    const names = candidates.map((c) => c.name).join("、");
    return { company: null, reason: names ? `请选择任务品牌（${names}）` : "请先添加品牌资料", needsSelection: true } as const;
  }
  return { company: candidates[0]!, reason: "", needsSelection: false } as const;
}

export function parseCompanyIds(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw || "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

// Standalone scheduled work can proceed without an explicit choice only for a single-brand tenant.
export async function companyForStandaloneDraft(t: TenantRepos, opts: Binding = {}) {
  if (opts.companyId) return (await resolveCampaignBrand(t, opts)).company;
  const companies = await t.companies.list({ limit: 2 });
  if (companies.length !== 1) return null;
  return (await resolveCampaignBrand(t, { ...opts, companyId: companies[0]!.id })).company;
}

/**
 * 工具里「这次该用哪家公司」的唯一口径（get_company / save_draft 都走这里）。
 *
 * - 有 companyId（项目对话）→ 读这家；
 * - mode=scheduled（自动任务，上下文里根本没有 companyId）→ 第一家公司，
 *   否则 schedule.ts 里「先 get_company 再 save_draft」的模板任务全线失败；
 * - 普通对话 → 不认任何公司。绝不拿「公司列表第一条」顶替：那会让草稿挂到第一家名下、
 *   盖上第一家的署名、还拿第一家的认证去放行事实校验，而用户完全看不出来。
 *
 * 原来这两处各写各的回退，其中 get_company 已经收紧、save_draft 还漏着，所以收成一个函数。
 */
export async function companyForTool(
  t: TenantRepos,
  ctx: { companyId?: string; mode?: "chat" | "scheduled" },
) {
  if (ctx.companyId) return (await t.companies.get(ctx.companyId)) ?? undefined;
  if (ctx.mode === "scheduled") return (await t.companies.list({ limit: 1 }))[0];
  return undefined;
}

/** A manual branded draft may be saved without a mailbox. Sending requires a compatible one. */
export async function manualMailboxBlock(t: TenantRepos, mail: { origin: string; companyId?: string; smtpId: string }) {
  if (mail.origin !== "manual" || !mail.companyId) return null;
  if (!mail.smtpId) return "请选择与发信品牌绑定的邮箱";
  const binding = await resolveCampaignBrand(t, mail);
  return binding.company ? null : binding.reason;
}
