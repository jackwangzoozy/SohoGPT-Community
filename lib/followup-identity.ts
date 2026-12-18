import { and, desc, eq, sql } from "drizzle-orm";
import { schema } from "./db";
import type { TenantRepos } from "@/lib/tenancy";
import { resolveCampaignBrand } from "@/lib/company-bind";
import { signatureFromSentBody, outboundBody } from "@/lib/write-email";

type Original = { companyId: string; smtpId: string; text: string; to: string; status: string; followUpN: number };

export async function followUpSource(t: TenantRepos, address: string) {
  const originals = await t.emails.list({
    where: and(eq(schema.emails.to, address), eq(schema.emails.status, "sent"), eq(schema.emails.followUpN, 0),
      sql`(${schema.emails.campaignId} <> '' or ${schema.emails.scheduledTaskId} <> '')`)!,
    orderBy: [desc(sql`coalesce(${schema.emails.sendingAt}, ${schema.emails.createdAt})`), desc(schema.emails.id)],
  });
  const original = originals[0];
  if (original && originals.some((m) => m.companyId !== original.companyId || m.smtpId !== original.smtpId)) {
    return { error: "多个首封的品牌或邮箱不同，请人工选择要跟进的首封" } as const;
  }
  return { original } as const;
}

export async function followUpIdentity(t: TenantRepos, original: Original) {
  if (original.status !== "sent" || original.followUpN !== 0 || !original.companyId || !original.smtpId) {
    return { error: "请核对首封的品牌和发件邮箱，无法自动跟进" } as const;
  }
  const { company, reason } = await resolveCampaignBrand(t, original);
  if (!company) return { error: reason } as const;
  const box = await t.smtpAccounts.get(original.smtpId);
  if (!box?.email || box.paused) return { error: "首封发件邮箱已停用或缺少地址，请核对邮箱" } as const;
  const signature = signatureFromSentBody(original.text, company);
  if (signature === null) return { error: "无法确认首封实际签名，请人工核对后跟进" } as const;
  return { company, signature } as const;
}

type FollowUp = { parentId: string; companyId?: string; smtpId: string; to: string; text: string };

export async function followUpBlock(t: TenantRepos, mail: FollowUp) {
  const parent = await t.emails.get(mail.parentId);
  if (!parent || parent.to.toLowerCase() !== mail.to.toLowerCase() || parent.companyId !== mail.companyId || parent.smtpId !== mail.smtpId) {
    return "跟进信必须沿用已发送首封的品牌、发件邮箱和收件人";
  }
  const identity = await followUpIdentity(t, parent);
  if ("error" in identity) return identity.error;
  if (identity.signature && !outboundBody(mail.text).endsWith("\n" + identity.signature)) return "跟进信必须沿用首封的签名";
  return null;
}
