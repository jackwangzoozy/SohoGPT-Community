/** 与 sohogpt 共用建档节奏：报现状 → 事实提取 → 销售表达草案 → 修改 → 确认写入。 */
import { isPlaceholderCompanyName } from "./company-placeholder";
import { createHash } from "node:crypto";
import { companyCompleteness } from "./company-completeness";
import { composeIntakeText, sameCompanyName, websiteFromText } from "./company-intake";
import { crawlForIntake } from "./intake-site";
import { COMPANY_PROFILE_LIMITS, encodeProfileList, parseProfileList } from "./company-profile";
import { productLines } from "./product-lines";
import { readProfileMaterial, type ProfileAttachment } from "./profile-material";
import { analyzeProfileImages } from "./profile-images";
import {
  extractFacts, composeMarketing, assembleDraft, reviseDraft, applyRevision, buildSignature,
  fitMaterial, type PhaseDraft,
} from "./profile-phases.mjs";

export { PLACEHOLDER_COMPANY_NAME } from "./company-placeholder";
export const STEP = { ASK: "ask", REVIEW: "review", DONE: "done" } as const;
export type OnboardStep = (typeof STEP)[keyof typeof STEP] | "";

export type CompanyLike = {
  id: string; name: string; product: string; description: string; advantage: string;
  website: string; signature: string; mainCategories: string;
  onboardingStep: string; onboardingData: string;
  industry?: string; markets?: unknown; buyerPersonas?: unknown; applications?: unknown;
  certifications?: string; differentiators?: string; brandPositioning?: string;
  deliveryCapabilities?: string; contentExclusions?: string; profileSource?: string; profileEvidence?: unknown;
  foundedYear?: number | null; senderName?: string; senderTitle?: string; senderEmail?: string; whatsapp?: string;
};
export type ProfilePatch = Partial<Record<
  "name" | "website" | "mainCategories" | "product" | "description" | "advantage" | "signature" |
  "industry" | "markets" | "certifications" | "profileSource" | "buyerPersonas" | "applications" |
  "differentiators" | "brandPositioning" | "deliveryCapabilities" | "contentExclusions" | "profileEvidence" |
  "senderName" | "senderTitle" | "senderEmail" | "whatsapp", string>> & { foundedYear?: number };
/** product/advantage/mainCategories 保留旧草案兼容，刷新后仍可确认以前的草案。 */
export type Draft = Partial<PhaseDraft> & { product?: string; advantage?: string; mainCategories?: string; profileSource?: string };

const str = (v: unknown) => typeof v === "string" ? v.trim() : "";
const CONFIRM_RE = /^(确认|确定|可以|好的|好|写入|保存|没问题|ok|yes)$/i;
/**
 * 产品线的拆法只写一份，放在 `lib/product-lines.ts`（纯函数，客户端也能引）。
 * 这里保留 `productList` 这个名字，是因为建档的一串调用点都在用它，改名字只会制造噪音。
 * 注意用 import 再 export，不能用 `export { x } from` —— 那种写法不产生本地绑定，本文件下面的调用会全部失效。
 */
export const productList = productLines;
export function parseData(raw: string): { draft?: Draft; conversationId?: string; profileFingerprint?: string } {
  try { const data = JSON.parse(raw || "{}"); return data && typeof data === "object" ? data : {}; }
  catch { return {}; }
}

/** 查询进度不是修改资料，也不是重新开始建档。 */
export function isOnboardingStatusQuestion(text: string): boolean {
  const value = text.trim();
  return /(?:公司|企业|品牌)?(?:档案|资料|信息)|建档/.test(value)
    && /配置|建档|整理|保存|填|完成|状态|进度|齐全|完善|就绪|缺/.test(value)
    && /[?？]|吗|么|是否|有没有|怎么样|如何|到哪|好了|完成了|还缺/.test(value)
    && !/^(?:请|帮我|麻烦)?(?:重新|开始)?(?:配置|建立|创建|补充|修改|更新|完善)(?:一下)?(?:我的|我们的)?(?:公司|企业|品牌)/.test(value);
}

/** 明确的建档命令才重开；“公司档案配置好了吗”“重新分析客户”都不算。 */
export function isOnboardingStartRequest(text: string): boolean {
  const value = text.trim().replace(/[。！!\s]+$/, "");
  if (isOnboardingStatusQuestion(value)) return false;
  return /^(?:重新配置|重配|重来|重新建档|再来一次)$/.test(value)
    || /^(?:(?:请|帮我|麻烦|我要|我想|现在|开始|继续|重新|再)\s*)*(?:配置|建立|创建|整理|补全|完善|修改|更新)(?:一下)?(?:我的|我们的|这家)?(?:公司|企业|品牌)(?:档案|资料|信息)/.test(value)
    || /^(?:公司|企业|品牌)(?:档案|资料|信息)(?:重新配置|重新建档|重新整理)(?:一下)?$/.test(value);
}

export function profileStatus(company: CompanyLike, mailboxes: { total: number; verified: number }) {
  const fields = [company.website, company.industry, company.description, company.advantage].filter(str);
  return { companyName: str(company.name), hasWebsite: Boolean(str(company.website)), filledFields: fields.length,
    hasProfile: fields.length >= 2, products: productList(company.product || company.mainCategories).length,
    mailboxes: mailboxes.total, verifiedMailboxes: mailboxes.verified };
}
export function statusLines(s: ReturnType<typeof profileStatus>): string {
  return [s.hasProfile
    ? `• 公司档案：已建立（企业名「${s.companyName || "未填写"}」，已填 ${s.filledFields} 项关键信息，${s.products} 个主营产品）。`
    : `• 公司档案：尚未建立（关键字段 ${s.filledFields}/4，${s.products} 个主营产品）。`,
    s.mailboxes > 0 ? `• 工作邮箱（SMTP）：已保存 ${s.mailboxes} 个发信账号，已验证 ${s.verifiedMailboxes} 个。` : "• 工作邮箱（SMTP）：尚未配置发信账号。",
    s.hasProfile && s.mailboxes > 0 ? "• 建议：两项都已就绪，可以直接开始任务；如需补充，回复要修改的字段即可。"
      : "• 建议顺序：先补齐公司档案 → 再配置 SMTP → 最后在「公司管理」里逐项核对。"].join("\n");
}

function baselineOf(c: CompanyLike): Draft {
  return { name: isPlaceholderCompanyName(c.name) ? "" : c.name, website: c.website, industry: c.industry || "",
    founded: c.foundedYear ? String(c.foundedYear) : "", categories: c.mainCategories, products: productList(c.product),
    description: c.description, strengths: c.advantage, certifications: productList(c.certifications || ""),
    markets: parseProfileList(c.markets), buyerPersonas: parseProfileList(c.buyerPersonas), applications: parseProfileList(c.applications),
    differentiators: c.differentiators || "", brandPositioning: c.brandPositioning || "", deliveryCapabilities: c.deliveryCapabilities || "",
    contentExclusions: c.contentExclusions || "", signature: c.signature,
    contact: { contactName: c.senderName || "", position: c.senderTitle || "", email: c.senderEmail || "", whatsapp: c.whatsapp || "" },
    profileSource: c.profileSource || "" };
}

function profileFingerprint(company: CompanyLike): string {
  return createHash("sha256").update(JSON.stringify({ ...baselineOf(company), name: company.name,
    evidence: parseProfileList(company.profileEvidence) })).digest("hex");
}

/** 旧版草案没有基线版本；已有业务资料时必须重新核对，不能仅凭旧消息恢复编辑。 */
export function legacyDraftNeedsRefresh(company: CompanyLike): boolean {
  return !parseData(company.onboardingData).profileFingerprint &&
    [company.product, company.description, company.advantage, company.industry].some(str);
}

export async function draftProfile(input: { text: string; hint: string; url: string; company: CompanyLike; sourceNames?: string[]; baseline?: Draft }): Promise<Draft> {
  const baseline = input.baseline || baselineOf(input.company);
  const stage1 = await extractFacts({ text: input.text, hint: input.hint, url: input.url, sourceNames: input.sourceNames || [] });
  if (!stage1) return { ...baseline, website: input.url || baseline.website,
    warnings: ["这次未能完成事实提取，已有草案保持原样。请稍后重试或补充公司资料。"] };
  const stage2 = await composeMarketing({ facts: stage1.facts, hint: input.hint });
  const result = assembleDraft({ facts: stage1.facts, evidence: stage1.evidence, marketing: stage2?.marketing || {},
    marketingResult: stage2, url: input.url, company: isPlaceholderCompanyName(input.company.name) ? "" : input.company.name });
  // 补充材料只补新识别的内容，不让空结果清掉已经整理好的草案。
  const nonempty = Object.fromEntries(Object.entries(result).filter(([, v]) => Array.isArray(v) ? v.length : v && (typeof v !== "object" || Object.values(v).some(Boolean))));
  return { ...baseline, ...nonempty,
    contact: { ...baseline.contact, ...Object.fromEntries(Object.entries(result.contact || {}).filter(([, value]) => value)) },
    evidence: [...(baseline.evidence || []), ...(result.evidence || [])].slice(0, 60),
    missingFields: stage1.missingFields,
    warnings: [...stage1.warnings, ...(result.warnings || []), ...(!stage2 ? ["销售表达这次未生成，已识别的事实和认证保留。"] : [])].slice(0, 8) };
}

const list = (items?: string[]) => items?.length ? items.join("、") : "（待补充）";
function draftMessage(draft: Draft, note = "", revised = false): string {
  return `${revised ? "已按你的要求更新草案" : "已整理出草案"}${note ? `（${note}）` : ""}：\n\n` +
    `• 公司名：${draft.name || "（待补充）"}\n• 官网：${draft.website || "（未提供）"}\n` +
    `• 行业：${draft.industry || "（待补充）"}\n• 成立年份：${draft.founded || "（待补充）"}\n` +
    `• 主营类目：${draft.categories || draft.mainCategories || "（待补充）"}\n` +
    `• 主营产品：${list(draft.products || productList(draft.product || ""))}\n` +
    `• 简介：${draft.description || "（待补充）"}\n• 可核实优势：${draft.strengths || draft.advantage || "（待补充）"}\n` +
    `• 资质认证：${list(draft.certifications)}\n• 明确市场：${list(draft.markets)}\n` +
    `• 理想客户：${list(draft.buyerPersonas)}\n• 应用场景：${list(draft.applications)}\n` +
    `• 差异化卖点：${draft.differentiators || "（待补充）"}\n• 品牌定位：${draft.brandPositioning || "（待补充）"}\n` +
    `• 交付能力：${draft.deliveryCapabilities || "（待补充）"}\n• 不应对外声称：${draft.contentExclusions || "（无）"}\n` +
    `• 联系方式：${Object.values(draft.contact || {}).filter(Boolean).join(" / ") || "（待补充）"}\n` +
    `• 邮件署名：${draft.signature?.replace(/\n+/g, " / ") || "（待补充）"}` +
    (draft.evidence?.length ? `\n• 逐字段证据：\n${draft.evidence.map(e => `  - ${e.field}｜${e.source || e.sourceUrl || ""}｜${e.quote || ""}`).join("\n")}` : "") +
    (draft.inferred?.length ? `\n• 按行业惯例补写、请核对：${draft.inferred.join("、")}` : "") +
    (draft.phases?.facts.droppedCertifications ? `\n• 认证容量提示：保留 ${draft.phases.facts.certifications} 项，另有 ${draft.phases.facts.droppedCertifications} 项超出档案容量；来源证据仍可核对。` : "") +
    (draft.warnings?.length ? `\n• 需确认：${draft.warnings.join("；")}` : "") +
    "\n\n回复「确认」即写入公司档案；也可以直接告诉我要改哪一项，或继续补充文件和资料。";
}

/** 参考草案字段映射到 2.0 已有列，数组仍按统一 JSON 字符串口径存储。 */
function profilePatch(d: Draft, c: CompanyLike): ProfilePatch {
  const patch: ProfilePatch = {};
  const fields: Partial<Record<keyof ProfilePatch, unknown>> = {
    name: isPlaceholderCompanyName(c.name) ? d.name : undefined, website: d.website, industry: d.industry,
    mainCategories: d.categories || d.mainCategories, product: d.products?.join("\n") || d.product,
    description: d.description, advantage: d.strengths || d.advantage, certifications: d.certifications?.join("、"),
    differentiators: d.differentiators, brandPositioning: d.brandPositioning, deliveryCapabilities: d.deliveryCapabilities,
    contentExclusions: d.contentExclusions, profileSource: d.profileSource,
    senderName: d.contact?.contactName, senderTitle: d.contact?.position, senderEmail: d.contact?.email,
    whatsapp: d.contact?.whatsapp || d.contact?.phone,
    signature: d.signature || buildSignature({ company: isPlaceholderCompanyName(c.name) ? d.name || "" : c.name,
      facts: { contact: d.contact || {}, website: d.website || "" }, marketing: { brandPositioning: d.brandPositioning || "" } }),
  };
  for (const [key, value] of Object.entries(fields)) if (str(value)) (patch as Record<string, string>)[key] = str(value);
  const year = Number(d.founded);
  if (/^\d{4}$/.test(d.founded || "") && year >= 1800 && year <= new Date().getFullYear()) patch.foundedYear = year;
  for (const key of ["markets", "buyerPersonas", "applications"] as const) {
    if (d[key]?.length) patch[key] = encodeProfileList(d[key]);
  }
  if (d.evidence?.length) patch.profileEvidence = encodeProfileList(d.evidence.map(e =>
    `${e.field}｜${e.source || e.sourceUrl || ""}｜${e.quote || e.value || ""}`));
  return patch;
}

export type TurnResult = { step: OnboardStep; done: boolean; message: string; session: { step: OnboardStep; data: string }; patch?: ProfilePatch; readOnly?: boolean };
type TurnInput = {
  company: CompanyLike; answer: string; mailboxes: { total: number; verified: number }; start?: boolean;
  attachments?: ProfileAttachment[]; userId?: string; conversationId?: string;
};

function savedProfileMessage(company: CompanyLike): string {
  const readiness = companyCompleteness(company);
  const pending = company.onboardingStep === STEP.ASK || company.onboardingStep === STEP.REVIEW;
  return `我查的是「公司管理」里已保存的公司档案。\n\n` +
    `• 公司：${company.name}\n• 已保存的主营产品：${company.product || "尚未填写"}\n` +
    `• 已保存的介绍：${company.description || "尚未填写"}\n` +
    `• 档案就绪度：${readiness.percent}%（${readiness.note}）\n\n` +
    (pending ? "另外还留有一份未确认的建档草案，它和已保存档案是两份内容，不表示已保存的资料丢失。新项目对话会使用已保存资料。" : "项目对话会自动使用这些已保存资料。") +
    "\n如果要重新整理档案，请明确回复「重新配置公司档案」。";
}

export async function onboardingTurn(input: {
  company: CompanyLike; answer: string; mailboxes: { total: number; verified: number }; start?: boolean;
  attachments?: ProfileAttachment[]; userId?: string; conversationId?: string;
}): Promise<TurnResult> {
  const result = await resolveTurn(input);
  if (result.readOnly) return result;
  const prior = parseData(input.company.onboardingData);
  const data = parseData(result.session.data);
  if (input.conversationId) data.conversationId = input.conversationId;
  // 在同一份草案上修改时保留起始版本；不能让修改操作替过期草案刷新版本。
  const continuing = !input.start && !isOnboardingStartRequest(input.answer) && input.company.onboardingStep === STEP.REVIEW;
  data.profileFingerprint = continuing ? prior.profileFingerprint : profileFingerprint(input.company);
  result.session.data = JSON.stringify(data);
  return result;
}

async function resolveTurn(input: TurnInput): Promise<TurnResult> {
  const { company, mailboxes } = input;
  const text = String(input.answer || "").trim();
  const step = (input.start ? "" : company.onboardingStep || "") as OnboardStep;
  const status = profileStatus(company, mailboxes);
  const attachments = input.attachments || [];
  if (isOnboardingStatusQuestion(text) && !attachments.length) {
    return { step, done: step === STEP.DONE, readOnly: true,
      session: { step, data: company.onboardingData || "{}" }, message: savedProfileMessage(company) };
  }
  if (!input.start && isOnboardingStartRequest(text)) return askTurn(status);
  const hasMaterial = attachments.length > 0 || Boolean(websiteFromText(text)) || Boolean(text && !isOnboardingStartRequest(text));
  if (!step || step === STEP.DONE) {
    if (step === STEP.DONE && !input.start && !(isOnboardingStartRequest(text) || websiteFromText(text) || attachments.length)) {
      return { step: STEP.DONE, done: true, session: { step: STEP.DONE, data: company.onboardingData || "{}" },
        message: "公司档案已经保存。要重新走一遍配置，回复「重新配置」；要改单个字段，直接告诉我字段和新值。" };
    }
    if (hasMaterial) return collectTurn(input, text);
    return askTurn(status);
  }
  if (step === STEP.ASK) return hasMaterial ? collectTurn(input, text) : askTurn(status);
  const storedDraft = parseData(company.onboardingData).draft || {};
  const draft: Draft = { ...storedDraft,
    products: storedDraft.products || productList(storedDraft.product || ""),
    strengths: storedDraft.strengths || storedDraft.advantage || "",
    categories: storedDraft.categories || storedDraft.mainCategories || "" };
  // 同一轮带附件和「确认」时先读附件出新草案，防止新增资料未经审核直接落库。
  if (attachments.length || websiteFromText(text)) return collectTurn(input, text, draft);
  if (CONFIRM_RE.test(text.replace(/[。.!！\s]/g, ""))) {
    const prior = parseData(company.onboardingData);
    if (legacyDraftNeedsRefresh(company) || (prior.profileFingerprint && prior.profileFingerprint !== profileFingerprint(company))) {
      return { step, done: false, readOnly: true, session: { step, data: company.onboardingData },
        message: "这份旧草案已过期，或无法核对它对应的档案版本；公司管理里已有更新的资料，本次没有覆盖任何字段。\n\n" + savedProfileMessage(company) };
    }
    const patch = profilePatch(storedDraft, company);
    const after = profileStatus({ ...company, ...patch }, mailboxes);
    return { step: STEP.DONE, done: true, patch, session: { step: STEP.DONE, data: JSON.stringify({ draft }) },
      message: "已写入公司档案 ✅\n\n" + `• 企业名：${after.companyName}\n• 关键字段：${after.filledFields}/4，主营产品 ${after.products} 个\n\n` +
        "第三步：邮箱（公司信息确认后再做）\n请在「公司管理 → 邮箱配置」中配置发信邮箱，填写 SMTP 主机、端口、SSL、登录账号、授权码与发件人地址。\n授权码不在对话里回显。\n\n要补充公司信息，直接说改哪一项即可。" };
  }
  const revision = await reviseDraft({ baseline: draft, instruction: text });
  const merged: Draft = revision ? { ...draft, ...applyRevision(draft, revision) } : draft;
  return { step: STEP.REVIEW, done: false, session: { step: STEP.REVIEW, data: JSON.stringify({ draft: merged }) },
    message: revision ? draftMessage(merged, "", true) : "这次没能接上修改要求，草案保持原样。请换个说法再试，或回复「确认」保存现有草案。" };
}

function askTurn(status: ReturnType<typeof profileStatus>): TurnResult {
  return { step: STEP.ASK, done: false, session: { step: STEP.ASK, data: "{}" },
    message: "正在检查您当前的公司档案与邮箱配置状态。\n\n" + `现状（第一步）\n${statusLines(status)}\n\n` +
      "第二步：公司信息（先从这一步开始）\n请先回复下面 1～2 项即可（不必一次写全）：\n" +
      "1. 是否有独立站／官网？若有，请发完整链接。\n" +
      "2. 若没有，请先发公司全称和主营产品／应用场景，也可以上传公司资料文件。\n" +
      "文件、粘贴文字和官网可以一起提供。我会整理定位、产品、优势、认证、目标市场等草案，经您确认后再写入档案。" };
}

async function collectTurn(input: { company: CompanyLike; attachments?: ProfileAttachment[]; userId?: string }, text: string, baseline?: Draft): Promise<TurnResult> {
  const materials = [];
  for (const file of input.attachments || []) materials.push(await readProfileMaterial(file));
  // 复用导入流程的内嵌图片识别，让证书图不再因为没有文字层而丢失。
  for (const item of materials) {
    if (!item.bytes || !/\.(pdf|docx|pptx)$/i.test(item.name)) continue;
    const extracted: import("./company-intake").Extracted = {};
    const images = await analyzeProfileImages(item.bytes, item.name, extracted);
    if (images.error) item.note = [item.note, images.note].filter(Boolean).join("；");
    if (extracted.certifications) item.text += `\n【文件图片识别：${item.name}】\n${extracted.certifications}\n${extracted.profileEvidence?.join("\n") || ""}`;
  }
  const perFile = Math.floor(30_000 / Math.max(1, materials.length));
  const docText = materials.filter(m => m.text).map(m => `文件：${m.name}\n${fitMaterial(m.text, perFile)}`).join("\n\n");
  const url = websiteFromText(text) || websiteFromText(materials.map(m => m.text).join("\n"));
  const site = url ? await crawlForIntake(input.userId || "", url) : undefined;
  const draft = await draftProfile({ company: input.company, text: composeIntakeText({ docText, pastedText: text, site }),
    hint: text, url, sourceNames: materials.map(m => m.name), baseline });
  const warnings = materials.filter(m => !m.text || m.note).map(m => `${m.name}：${m.note || "没有读到可用正文"}`);
  if (draft.name && !isPlaceholderCompanyName(input.company.name) && !sameCompanyName(draft.name, input.company.name))
    warnings.unshift(`识别名称「${draft.name}」与当前公司「${input.company.name}」不一致，请确认资料归属；当前公司名称不会自动覆盖。`);
  draft.warnings = [...warnings, ...(draft.warnings || [])].slice(0, 8);
  draft.profileSource = [draft.profileSource, ...materials.filter(m => m.text).map(m => m.name), ...(site?.ok ? site.pages.map(p => p.url) : [])].filter(Boolean).join("; ").slice(0, COMPANY_PROFILE_LIMITS.profileSource);
  return { step: STEP.REVIEW, done: false, session: { step: STEP.REVIEW, data: JSON.stringify({ draft }) },
    message: draftMessage(draft, [materials.length ? `已读取 ${materials.filter(m => m.text).length}/${materials.length} 份附件` : "", site?.note].filter(Boolean).join("；")) };
}
