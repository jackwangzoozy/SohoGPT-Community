import { open } from "node:fs/promises";
import { join } from "node:path";
import { filesDir } from "./files-store";
import { editableOutreachBody, outboundBody, splitPersonalization, withPersonalization } from "./personalization-note";
import type { TenantRepos } from "./tenancy";
import { optOutIndex } from "./email-closing";
import { buildSignature, stripModelSignoff } from "./write-email";

type Company = NonNullable<Awaited<ReturnType<TenantRepos["companies"]["get"]>>>;
type SignatureMail = {
  companyId?: string;
  campaignId?: string;
  text: string;
  signatureText?: string;
  signatureImageId?: string;
};

const IMAGE_MAX_BYTES = 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG = Buffer.from([255, 216, 255]);
const normal = (text: string) => text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

function signatureForCompany(company: Company) {
  return {
    signatureText: normal(company.signature.trim() || (company.senderName.trim() ? buildSignature(company) : "")),
    signatureImageId: company.signatureImageId,
  };
}

/**
 * 老结构：正文 → 退订句 → 签名。退订句现在按语言出（历史数据是英文那句），
 * 所以按段落找最后一条退订句，它后面就是签名，不能再写死比对英文原文。
 */
function legacyParts(body: string) {
  const paragraphs = body.split(/\n[ \t]*\n/);
  const index = paragraphs.findLastIndex((p) => optOutIndex(p) !== null);
  if (index < 0) return null;
  return {
    prose: paragraphs.slice(0, index + 1).join("\n\n"),
    footer: paragraphs.slice(index + 1).join("\n\n").trim(),
  };
}

export function applyCompanySignature(company: Company, text: string, previousSignature?: string) {
  const signature = signatureForCompany(company);
  const note = splitPersonalization(text).note;
  const original = editableOutreachBody(text, previousSignature);
  const legacy = previousSignature ? null : legacyParts(original);
  const website = company.website.trim();
  let prose = legacy?.prose ?? original;
  if (!legacy) {
    for (const footer of [signature.signatureText, normal(buildSignature(company))].filter(Boolean)) {
      if (website) prose = editableOutreachBody(prose, footer + "\n\n" + website);
      prose = editableOutreachBody(prose, footer);
    }
    prose = stripModelSignoff(prose);
  }
  return { ...signature, text: withPersonalization([prose, signature.signatureText].filter(Boolean).join("\n\n"), note) };
}

export type SignatureImage = { filename: string; contentType: string; content: Buffer };

export async function readSignatureImage(t: TenantRepos, companyId: string, id: string): Promise<SignatureImage | null> {
  const file = await t.files.get(id);
  if (!file || (file.companyId && file.companyId !== companyId) || file.size < 1 || file.size > IMAGE_MAX_BYTES) return null;
  const handle = await open(join(filesDir(), file.storageKey), "r").catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== file.size) return null;
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) return null;
    const content = bytes.subarray(0, bytesRead);
    const valid =
      (file.mime === "image/png" && content.subarray(0, 8).equals(PNG)) ||
      (file.mime === "image/jpeg" && content.subarray(0, 3).equals(JPEG)) ||
      (file.mime === "image/webp" && content.toString("ascii", 0, 4) === "RIFF" && content.toString("ascii", 8, 12) === "WEBP");
    return valid ? { filename: file.name, contentType: file.mime, content } : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

export async function checkOutreachSignature(t: TenantRepos, mail: SignatureMail): Promise<
  { error: string; image?: never } | { error: null; image?: SignatureImage }
> {
  // Older general-purpose mail (such as a reply) may not be affiliated with a campaign or brand.
  if (!mail.companyId && !mail.campaignId) return { error: null };
  const company = mail.companyId ? await t.companies.get(mail.companyId) : null;
  if (!company) return { error: "找不到邮件所属的公司档案，已留草稿" };
  const { signatureText, signatureImageId } = signatureForCompany(company);
  if (!signatureText && !signatureImageId) return { error: "公司档案缺少邮件签名，已留草稿" };
  if ((mail.signatureImageId || "") !== signatureImageId) {
    return { error: signatureImageId && !mail.signatureImageId
      ? "邮件缺少公司档案中的签名图片，已留草稿"
      : "邮件签名图片与公司档案不一致，已留草稿" };
  }
  const body = normal(outboundBody(mail.text));
  const website = company.website.trim();
  const footers = website && signatureText && !mail.signatureText ? [signatureText, signatureText + "\n\n" + website] : [signatureText];
  const legacy = mail.signatureText ? null : legacyParts(body);
  const matches = signatureText
    ? footers.some((footer) => legacy ? legacy.footer === footer : body.endsWith("\n\n" + footer))
    : !mail.signatureText && !legacy?.footer;
  if (!matches || (mail.signatureText && normal(mail.signatureText) !== signatureText)) {
    return { error: "邮件签名与公司档案不一致，已留草稿" };
  }
  if (!signatureImageId) return { error: null };
  const image = await readSignatureImage(t, company.id, signatureImageId);
  return image ? { error: null, image } : { error: "公司档案中的签名图片无法加载，请重新上传，邮件已留草稿" };
}
