import { and, eq } from "drizzle-orm";
import { tenant, schema, httpError } from "./tenancy";
import { addressTaken, draftPersonalized } from "./autopilot/pipeline";
import { checkRecipient } from "./recipient-check";
import { excludedMailboxReason } from "./email-kind";
import type { completeChat } from "./ai";
import type { BatchDraftResult } from "./customer-batch-summary";
import { isTavilyOnly } from "./tavily-mode-guard";
import { rankEmails } from "./email-kind";
import { claimTavilyResearch, settleTavilyResearch, saveTavilyDraft } from "./tavily-batch";
import { generateBatchFirstTouch } from "./write-email";
import { prepareCustomerResearch, finishCustomerResearch, recordCustomerResearchSkip } from "./customer-research";
import { CUSTOMER_AUTO_MODE, CUSTOMER_DIRECTORY_MODE, CUSTOMER_RESEARCH_MODE, type CustomerResearchMode } from "./customer-research-types";
import { isSuppressed } from "./mail";
import { isPendingApproval } from "./email-workflow";

/**
 * 生成返回 null 时写进结算备注的文案。
 *
 * 只写 `code` 会把「为什么降级」永久丢掉：2026-12-01 的真实 SSE E2E 里，两条都只留下
 * `draft_null:degraded`，看不出是解析失败、质检不过、还是字数超标 —— 排查只能靠猜。
 * `onDiagnostic` 明明把 `detail` 传过来了（见 lib/write-email.ts 的 degradedWrite 分支），
 * 这里必须接住。不存正文、prompt 或密钥，只留脱敏原因摘要。
 */
export function draftNullNote(diag: { code?: string; detail?: string } | null): string {
  if (!diag) return "draft_null";
  const code = String(diag.code ?? "unknown");
  const detail = String(diag.detail ?? "").replace(/\s+/g, " ").trim();
  return detail ? `draft_null:${code}:${detail.slice(0, 160)}` : `draft_null:${code}`;
}

/** 每次一位客户，浏览器逐家调用并展示进度；复用正式写信流程，从不排队。 */
export async function batchDraftCustomer(userId: string, customerId: string, companyId: string, complete?: typeof completeChat,
  options: { researchMode?: CustomerResearchMode; threshold?: number } = {}): Promise<BatchDraftResult> {
  const t = tenant(userId);
  const company = await t.companies.get(companyId);
  if (!company) throw httpError(404, "品牌不存在");
  const lead = await t.customers.get(customerId);
  if (!lead) throw httpError(404, "客户不存在");
  const linked = await t.customerCompanyLinks.find(and(eq(schema.customerCompanyLinks.companyId, companyId), eq(schema.customerCompanyLinks.customerId, customerId))!);
  if (!linked) throw httpError(409, "客户不在当前品牌的客户看板中，请刷新后重选");
  const result = (status: BatchDraftResult["status"], reason: string, id?: string): BatchDraftResult => ({ customerId, status, reason, ...(id ? { id } : {}) });
  // Task5：专用批次成员不走普通批量起草（不评分、不普通背调）
  // 人工拒绝：直接跳过，不调用任何模型（addressTaken 只表示已有信，不等于人工拒绝）
  if (String((lead as { qualifiedBy?: string }).qualifiedBy ?? "") === "user_reject") {
    return result("skipped", "已人工标记不联系，未发起起草");
  }

  // Task5 专用起草：只读**已成功的研究缓存**，不走普通研究/评分、不新增 Tavily
  if (await isTavilyOnly(t as never, customerId, companyId)) {
    const members = await t.batchMemberships.list({
      where: and(eq(schema.batchMemberships.companyId, companyId), eq(schema.batchMemberships.customerId, customerId))!,
    });
    // 与研究侧同一套择优：已成功缓存优先，其次原批次成员，最后 manual
    const rank = (m: { stage: string; batchId: string }) =>
      (m.stage === "researched" || m.stage === "drafted" ? 0 : m.stage === "insufficient" ? 2 : m.stage === "held" ? 4 : 1) +
      (m.batchId === "manual-research" ? 0.5 : 0);
    const member = [...members].sort((a, b) => rank(a) - rank(b))[0];
    if (!member) return result("skipped", "该客户还没有批次成员，请先在客户看板发起「批量背调」");
    if (member.stage === "insufficient") return result("skipped", "证据不足：请先重试背调再起草");
    if (member.stage === "held") return result("skipped", "该客户研究机会已用尽，暂不自动起草");
    // 已起草：直接回执现有邮件，不再调用模型
    if (member.stage === "drafted" && member.emailId) {
      const mail = await t.emails.get(member.emailId);
      // 唯一判定：只有“可待批的草稿”才算已有草稿；已删除/投递异常/降级都不算，原件不动
      if (mail && isPendingApproval(mail as never)) return result("drafted", "已有草稿，未重复生成", member.emailId);
      const why = !mail ? "原草稿已不存在" : (mail.deletedAt ? "原草稿已删除" : "原草稿有投递异常");
      return result("skipped", `${why}，请重新背调后再起草`, member.emailId);
    }
    if (member.stage !== "researched") return result("skipped", "先背调：该客户还没有可用的研究证据，请先发起「批量背调」");

    let ev: { summary?: string; sources?: unknown[] } = {};
    try { ev = JSON.parse(String(member.evidence ?? "{}")); } catch { ev = {}; }
    // 来源必须是 {channel, sourceUrl, excerpt}；旧数据只有字符串 URL 时按 Web 渠道兜底，摘要用 member 摘要片段
    const sources = (Array.isArray(ev.sources) ? ev.sources : [])
      .map((x) => typeof x === "string"
        ? { channel: "web", sourceUrl: x, excerpt: String(ev.summary ?? "").slice(0, 160) }
        : (x as { channel?: string; sourceUrl?: string; excerpt?: string; url?: string }))
      .map((x) => ({ channel: String(x.channel ?? "web"), sourceUrl: String(x.sourceUrl ?? x.url ?? ""), excerpt: String(x.excerpt ?? "").slice(0, 200) }))
      .filter((x) => /^https?:\/\//i.test(x.sourceUrl));
    if (!sources.length) return result("skipped", "背调证据里没有可引用来源，请先补充背调");

    let candidates: string[] = [];
    try { candidates = JSON.parse(String(member.emailCandidates || "[]")) as string[]; } catch { candidates = []; }
    // 只认该成员**持久化的**候选；canton 成员候选为空就必须跳过，绝不回落客户原邮箱
    const ranked = rankEmails(candidates).filter((e) => !excludedMailboxReason(e));
    if (!ranked.length) return result("skipped", "没有可用收件邮箱，请先补充联系方式");
    let to = "";
    for (const cand of ranked) {
      if (await isSuppressed(userId, cand)) continue;           // 禁联
      const hit = await addressTaken(userId, cand, companyId);   // 已被占用/人工拒绝
      if (hit) continue;
      to = cand;
      break;
    }
    if (!to) return result("skipped", "候选邮箱都在禁联或已被占用，未发起起草");

    const claim = await claimTavilyResearch(t, { membershipId: member.id, phase: "draft" });
    if (!claim.ok) return result("skipped", claim.reason === "cooling" ? "刚起草过，请稍后再试" : "该客户起草机会已用尽");
    try {
      let diag: { code?: string; detail?: string } | null = null;
      const out = await generateBatchFirstTouch({
        userId, companyId, customerId, membershipId: member.id, to,
        cutpoint: String(member.cutpoint ?? ""),
        evidence: String(ev.summary ?? ""),
        evidenceSources: sources,
      }, { complete: complete as never, onDiagnostic: (d) => { diag = d as never; } });
      if (!out) {
        const why = draftNullNote(diag);
        await settleTavilyResearch(t, { membershipId: member.id, token: claim.token, phase: "draft", outcome: "failed", kind: "draft_null", note: why });
        return result("failed", `草稿生成失败（${why}），已记录`);
      }
      const saved = await saveTavilyDraft(t, {
        userId, companyId, batchId: member.batchId, membershipId: member.id, customerId, token: claim.token, to,
        subject: out.subject, text: out.text, signatureText: out.signatureText,
        subjectVariant: out.subjectVariant, salesStrategy: out.salesStrategy, qualityScore: out.qualityScore,
        language: out.language, subjects: out.subjects, qualityReport: out.qualityReport,
        personalization: out.personalization, customerEvidence: out.customerEvidence, signatureImageId: out.signatureImageId,
      });
      if (saved.outcome === "needs_review") return result("skipped", "草稿需人工复核，未自动入库");
      if (saved.outcome === "skipped") return result("skipped", "已有草稿或收件人不可用，未重复生成");
      if (!saved.emailId) return result("skipped", "草稿保存失败，已记录");
      return result("drafted", saved.created ? "已用已有背调证据生成草稿" : "已有草稿，未重复生成", saved.emailId);
    } catch (e) {
      await settleTavilyResearch(t, { membershipId: member.id, token: claim.token, phase: "draft", outcome: "failed", kind: "upstream", note: String((e as Error)?.message ?? e).slice(0, 120) });
      return result("failed", "草稿生成异常，已记录");
    }
  }

  /**
   * 名录模式：跳过官网核实，直接用名单里已有的资料起草。
   *
   * 名单类客户（展会名录、海关名单）大多没有官网，走官网核实只会：
   * 抓取 403／纯 JS 空壳 → Apify 一轮约 1 分钟 → 拿回「身份依据不足」→ 再一轮。
   * 所以这里不抓也不搜，只把打分门槛降到 0（threshold=0 在 clampThreshold 里是合法下限），
   * 让「没有官网证据」不再自动等于「低分不合格」。
   * 硬排除照旧：竞争对手、禁止联系、重复、缺邮箱、邮箱无效仍然拦，草稿只进待确认。
   */
  const writeFromDirectory = async () => {
    if (!lead.email.trim()) return result("skipped", "没有收件邮箱，请先补充联系方式");
    const blocked = excludedMailboxReason(lead.email);
    if (blocked) return result("skipped", blocked);
    if (await isSuppressed(userId, lead.email)) return result("skipped", "该地址已加入禁止联系名单，未发起起草");
    if (await addressTaken(userId, lead.email, companyId)) return result("skipped", "这个品牌已给当前邮箱写过信，请在邮件中心查看或重写原草稿");
    const recipient = await checkRecipient(t, lead.email);
    if (recipient.reason) return result("skipped", recipient.reason);
    const saved = await draftPersonalized(userId, customerId, "", "manual", complete, {
      companyId, recipient, enriched: true, threshold: options.threshold ?? 0,
    });
    if (saved?.skipped) return result("skipped", saved.reason || "未达到合格条件，未起草");
    if (!saved?.id) return result("failed", "本次未保存新草稿，请刷新邮件中心核对后再重试");
    const mail = await t.emails.get(saved.id);
    if (!mail || mail.status !== "draft" || mail.companyId !== companyId) return result("failed", "未能确认草稿已保存，请刷新邮件中心核对");
    if (saved.degraded) return result("failed", "个性化生成未通过，失败记录已保留，请到邮件中心核对或重写", mail.id);
    return result("drafted", "已按名单资料起草（未核实官网，发送前请核对收件人与内容）", mail.id);
  };

  const mode = options.researchMode;
  // 自动模式：只有填了官网的客户才值得走核实；没官网的直接写，不再空跑 Apify。
  if (mode === CUSTOMER_DIRECTORY_MODE || (mode === CUSTOMER_AUTO_MODE && !lead.website.trim())) return writeFromDirectory();
  if (mode === CUSTOMER_RESEARCH_MODE || mode === CUSTOMER_AUTO_MODE) {
    const skip = async (reason: string, outcome: "not_target" | "needs_review" = "needs_review") => ({ ...result("skipped", reason), research: await recordCustomerResearchSkip(userId, customerId, companyId, outcome, reason) });
    if (lead.qualifiedBy === "user_reject") return skip("你已标记为不是目标客户，未发起背调或写信", "not_target");
    if (lead.email && await isSuppressed(userId, lead.email)) return skip("该地址已加入禁止联系名单，未发起背调或写信");
    if (lead.email && await addressTaken(userId, lead.email, companyId)) return skip("这个品牌已给当前邮箱写过信，请在邮件中心查看原记录");
    const prepared = await prepareCustomerResearch(userId, customerId, companyId);
    if (prepared.status === "pending") return { ...result("pending", prepared.report.reason), research: prepared.report };
    if (prepared.status === "terminal") return { ...result(prepared.report.outcome === "failed" ? "failed" : "skipped", prepared.report.reason), research: prepared.report };
    const finish = async (status: BatchDraftResult["status"], reason: string, outcome: Parameters<typeof finishCustomerResearch>[4], id?: string, opportunity?: string) => ({
      ...result(status, reason, id), research: await finishCustomerResearch(userId, customerId, companyId, prepared.token!, outcome, reason, opportunity),
    });
    try {
      const current = await t.customers.get(customerId);
      if (!current?.email.trim()) return finish("skipped", "经营资料已核实，但没有收件邮箱；请补充后再起草", "needs_review");
      const excluded = excludedMailboxReason(current.email);
      if (excluded) return finish("skipped", excluded, "needs_review");
      const recipient = await checkRecipient(t, current.email, { externalVerification: false });
      if (recipient.reason) return finish("skipped", recipient.reason, "needs_review");
      const saved = await draftPersonalized(userId, customerId, "", "manual", complete, { companyId, recipient, enriched: true, researchScope: prepared.scope });
      if (saved?.skipped) return finish("skipped", saved.reason || "未达到合格条件，未起草", saved.qualified === false ? "not_target" : "needs_review");
      if (!saved?.id) return finish("failed", "背调已完成，本次未确认保存新草稿，请核对邮件中心", "failed");
      const mail = await t.emails.get(saved.id);
      if (!mail || mail.status !== "draft" || mail.companyId !== companyId) return finish("failed", "未能确认草稿已保存，请核对邮件中心", "failed");
      if (saved.degraded) return finish("failed", "背调已完成，个性化生成未通过；失败记录已保留，请核对或重写", "failed", mail.id);
      let opportunity = "";
      try { opportunity = String(mail.salesStrategy?.reason || ""); } catch { /* 无策略时不虚构切入点 */ }
      return finish("drafted", "已根据核实网页完成背调并保存草稿；邮箱仅检查 DNS/MX，发送前请核对", "drafted", mail.id, opportunity);
    } catch {
      return finish("failed", "本次背调后的评估或起草未完成，请核对记录后再继续", "failed");
    }
  }
  if (!lead.email.trim()) return result("skipped", "没有收件邮箱，请先补充联系方式");
  const blocked = excludedMailboxReason(lead.email);
  if (blocked) return result("skipped", blocked);
  // 老路径原来漏了禁联检查：官网核实那条路有，这条没有，同一个地址会在两条路得到相反结论。
  if (await isSuppressed(userId, lead.email)) return result("skipped", "该地址已加入禁止联系名单，未发起起草");
  if (await addressTaken(userId, lead.email, companyId)) return result("skipped", "这个品牌已给当前邮箱写过信，请在邮件中心查看或重写原草稿");
  const recipient = await checkRecipient(t, lead.email);
  if (recipient.reason) return result("skipped", recipient.reason);
  const saved = await draftPersonalized(userId, customerId, "", "manual", complete, { companyId, recipient });
  if (saved?.skipped) return result("skipped", saved.reason || "未达到合格条件，未起草");
  if (!saved?.id) return result("failed", "本次未保存新草稿，请刷新邮件中心核对后再重试");
  const mail = await t.emails.get(saved.id);
  if (!mail || mail.status !== "draft" || mail.companyId !== companyId) return result("failed", "未能确认草稿已保存，请刷新邮件中心核对");
  if (saved.degraded) return result("failed", "个性化生成未通过，失败记录已保留，请到邮件中心核对或重写", mail.id);
  return result("drafted", "草稿已保存，请到邮件中心核对并确认发送", mail.id);
}
