/**
 * 结构化背调。只抽取 Apify 官网正文 / 联系方式 / 已入库证据里真实出现的字段。
 * 匹配度是规则分，理由写在 fitReasons，不当成事实。
 */
import { and, desc, eq } from "drizzle-orm";
import { schema } from "@/lib/db";
import { tenant } from "@/lib/tenancy";
import { fitScore, productKeywords } from "@/lib/actors/leads";
import type { Confidence } from "@/lib/actors/catalog";
import { hostOf } from "@/lib/autopilot/budget";
import { isJunkPage, stripReportText } from "@/lib/lead-fit";
import { normalizeEmail } from "@/lib/email-normalize";
import { createHash } from "node:crypto";
import { httpError } from "./tenancy";

export type ResearchContact = { name?: string; email?: string; phone?: string; source: string };
export type ResearchEvidence = { channel: string; sourceUrl: string; excerpt: string; capturedAt?: string };
export type ResearchSocial = { network: string; url: string };

export type ResearchDraft = {
  business: string;
  fitScore: number | null;
  fitReasons: string[];
  contacts: ResearchContact[];
  evidence: ResearchEvidence[];
  social: ResearchSocial[];
  gaps: string[];
  status: "ready" | "partial";
};

type SourceRow = { channel: string; sourceUrl: string; evidence: Record<string, unknown>; capturedAt?: string };
export type ResearchScope = { runId: string; website: string; customerKey?: string; inputWebsite?: string };
export const researchIdentityKey = (lead: { companyName: string; country: string; email: string; phone: string }) =>
  createHash("sha256").update(JSON.stringify([lead.companyName, lead.country, lead.email, lead.phone])).digest("hex");

const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

function asObj(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v) as unknown;
      if (p && typeof p === "object" && !Array.isArray(p)) return p as Record<string, unknown>;
    } catch {
      /* ignore */
    }
  }
  return {};
}

/** Reuse the same parser for staged contact preflight, without issuing a new provider request. */
export function persistedOfficialBuyerEvidence(row: { channel: string; sourceUrl: string; evidence: unknown; createdAt: Date }): ResearchEvidence | null {
  if (row.channel !== "content") return null;
  const ev = asObj(row.evidence);
  const text = excerptOf(ev);
  if (!row.sourceUrl || !text || isJunkPage(text)) return null;
  return { channel: row.channel, sourceUrl: row.sourceUrl, excerpt: text.slice(0, 400), capturedAt: str(ev.fetchedAt) || row.createdAt.toISOString() };
}

const BUSINESS_KEYS = ["markdown", "text", "description", "about", "biography", "categoryName", "headline", "snippet", "metaDescription"];

function excerptOf(evidence: Record<string, unknown>) {
  const meta = asObj(evidence.metadata);
  const chunks: string[] = [];
  for (const key of BUSINESS_KEYS) {
    const v = str(evidence[key]) || str(meta[key]);
    if (v) chunks.push(v);
  }
  const text = chunks
    .join("\n")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 800);
  return text;
}

const SOCIAL_RE: [string, RegExp][] = [
  ["linkedin", /https?:\/\/[^\s"'<>]*linkedin\.com\/[^\s"'<>]+/i],
  ["facebook", /https?:\/\/[^\s"'<>]*facebook\.com\/[^\s"'<>]+/i],
  ["instagram", /https?:\/\/[^\s"'<>]*instagram\.com\/[^\s"'<>]+/i],
  ["x", /https?:\/\/[^\s"'<>]*(?:twitter|x)\.com\/[^\s"'<>]+/i],
  ["whatsapp", /https?:\/\/[^\s"'<>]*(?:wa\.me|whatsapp\.com)\/[^\s"'<>]+/i],
];

function socialsOf(blob: string): ResearchSocial[] {
  const out: ResearchSocial[] = [];
  const seen = new Set<string>();
  for (const [network, re] of SOCIAL_RE) {
    const m = blob.match(re);
    if (!m) continue;
    const url = m[0].replace(/[),.;]+$/, "");
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ network, url });
  }
  return out;
}

function emailsOf(evidence: Record<string, unknown>) {
  const raw = [
    ...(Array.isArray(evidence.emails) ? evidence.emails : []),
    evidence.email,
    evidence.businessEmail,
    evidence.contactEmail,
  ];
  const out: string[] = [];
  for (const item of raw) {
    // 证据里的邮箱同样可能是 URL 编码的，统一过一道再判
    const e = normalizeEmail(item);
    if (!e) continue;
    if (/\.(png|jpe?g|gif|webp|svg)$/.test(e) || /^(noreply|no-reply)@/.test(e)) continue;
    if (!out.includes(e)) out.push(e);
  }
  return out.slice(0, 8);
}

function phonesOf(evidence: Record<string, unknown>) {
  const raw = [...(Array.isArray(evidence.phones) ? evidence.phones : []), evidence.phone, evidence.phoneUnformatted, evidence.phoneNumber];
  const out: string[] = [];
  for (const item of raw) {
    const p = str(item);
    if (p && !out.includes(p)) out.push(p);
  }
  return out.slice(0, 5);
}

function nameFromText(text: string, companyName: string) {
  const label = text.match(/(?:contact(?:\s+person)?|attn|attention)\s*[:：]\s*([^\n,;]{2,80})/i);
  const name = label?.[1]?.match(/^([A-Z][A-Za-z.'’-]+(?:\s+[A-Z][A-Za-z.'’-]+){0,3})/)?.[1]?.trim() || "";
  if (!name || name.toLowerCase() === companyName.toLowerCase()) return "";
  return name.slice(0, 80);
}

function rememberName(contacts: ResearchContact[], name: string, source: string) {
  if (!name || contacts.some((c) => c.name === name)) return;
  const slot = contacts.find((c) => c.source.includes(name) && !c.name);
  if (slot) slot.name = name;
  else contacts.push({ name, source });
}

function personName(evidence: Record<string, unknown>, channel: string, companyName: string) {
  const direct = str(evidence.contactName) || str(evidence.personName);
  if (direct) return direct.slice(0, 80);
  const first = str(evidence.firstName);
  const last = str(evidence.lastName);
  if (first || last) return `${first} ${last}`.trim().slice(0, 80);
  if (channel === "linkedin") {
    const full = str(evidence.fullName);
    if (full && full.toLowerCase() !== companyName.toLowerCase()) return full.slice(0, 80);
  }
  return "";
}

function confidenceOf(sources: SourceRow[], emails: string[]): Confidence {
  if (sources.some((s) => s.channel === "contacts" || s.channel === "maps" || s.channel === "linkedin") && emails.length) return "high";
  if (emails.length || sources.length) return "medium";
  return "low";
}

export function extractResearch(input: {
  customer: { companyName?: string; website?: string; email?: string; phone?: string; country?: string; notes?: string; contactName?: string };
  sources: SourceRow[];
  product?: string;
}): ResearchDraft {
  const companyName = input.customer.companyName?.trim() || "";
  const evidence: ResearchEvidence[] = [];
  const contacts: ResearchContact[] = [];
  const seenEmails = new Set<string>();
  let business = "";
  const blobs: string[] = [];

  const pushEmail = (email: string, source: string) => {
    const e = email.toLowerCase();
    if (!e || seenEmails.has(e)) return;
    seenEmails.add(e);
    contacts.push({ email: e, source });
  };
  const pushPhone = (phone: string, source: string) => {
    if (!phone || contacts.some((c) => c.phone === phone && !c.email)) return;
    contacts.push({ phone, source });
  };

  if (input.customer.email) pushEmail(input.customer.email, "客户档案");
  if (input.customer.phone) pushPhone(input.customer.phone, "客户档案");
  rememberName(contacts, str(input.customer.contactName), "客户档案");

  for (const src of input.sources) {
    const ev = src.evidence;
    blobs.push(JSON.stringify(ev));
    const text = excerptOf(ev);
    if (!text) {
      if (src.sourceUrl) evidence.push({ channel: src.channel || "apify", sourceUrl: src.sourceUrl, excerpt: "" });
    } else if (!isJunkPage(text)) {
      if (text.length > business.length) business = text;
      evidence.push({ channel: src.channel || "apify", sourceUrl: src.sourceUrl || "", excerpt: text.slice(0, 400), ...(src.capturedAt ? { capturedAt: src.capturedAt } : {}) });
    }
    const name = personName(ev, src.channel, companyName) || nameFromText(text, companyName);
    for (const email of emailsOf(ev)) {
      pushEmail(email, name ? `${src.channel}:${name}` : src.channel || "apify");
    }
    for (const phone of phonesOf(ev)) pushPhone(phone, src.channel || "apify");
    rememberName(contacts, name, src.channel || "apify");
  }

  const notes = stripReportText((input.customer.notes || "").trim());
  rememberName(contacts, nameFromText(`${business}\n${notes}`, companyName), "正文");
  if (!business && notes && !notes.startsWith("公开邮箱") && !isJunkPage(notes)) {
    business = notes.slice(0, 800);
    evidence.push({ channel: "客户备注", sourceUrl: input.customer.website || "", excerpt: business.slice(0, 400) });
  }

  const social = socialsOf(blobs.join("\n"));
  const product = input.product?.trim() || "";
  const keywords = productKeywords(product);
  const text = `${business} ${companyName}`.toLowerCase();
  const hits = keywords.filter((k) => text.includes(k.toLowerCase()));
  const emails = contacts.map((c) => c.email).filter((e): e is string => Boolean(e));
  const phone = contacts.find((c) => c.phone)?.phone ?? "";
  const confidence = confidenceOf(input.sources, emails);
  const score = business || emails.length || input.sources.length
    ? fitScore(
        { confidence, emails, phone, website: input.customer.website || "", text: `${business} ${companyName}` },
        keywords,
      )
    : null;
  const fitReasons: string[] = [];
  if (score != null) {
    fitReasons.push(`规则分 ${score}（推断，不是事实）`);
    fitReasons.push(`证据可信度 ${confidence}`);
    if (hits.length) fitReasons.push(`产品词命中：${hits.join("、")}`);
    else if (keywords.length) fitReasons.push("产品词未在已知正文中出现");
    if (emails.length) fitReasons.push("有可核验邮箱");
  }

  const gaps: string[] = [];
  if (!business) gaps.push("客户主营业务");
  if (!emails.length) gaps.push("收件邮箱");
  if (!evidence.some((e) => e.sourceUrl)) gaps.push("来源链接");
  if (!product) gaps.push("我方产品");

  const status = business && evidence.some((e) => e.excerpt || e.sourceUrl) ? "ready" : "partial";
  return {
    business,
    fitScore: score,
    fitReasons,
    contacts: contacts.slice(0, 12),
    // Direct product detail pages with crawler timestamps should not be pushed out by general directory snippets.
    evidence: evidence.map((e, index) => ({ e, index, product: Boolean(e.capturedAt && e.channel === "content" && /\/(?:products?|p|item|shop)\/[^/?#]+(?:[/?#]|$)/i.test(e.sourceUrl)) }))
      .sort((a, b) => Number(b.product) - Number(a.product) || a.index - b.index).slice(0, 8).map(({ e }) => e),
    social,
    gaps,
    status,
  };
}

export async function loadResearchSources(userId: string, customerId: string, scope?: ResearchScope) {
  const t = tenant(userId);
  const customer = await t.customers.get(customerId);
  if (!customer) return null;
  if (scope?.customerKey && (researchIdentityKey(customer) !== scope.customerKey ||
      customer.website !== scope.website && customer.website !== scope.inputWebsite)) throw httpError(409, "客户身份或官网已变化，请重新核对本次背调");
  const stored = await t.leadSources.list({ where: and(eq(schema.leadSources.customerId, customerId), scope ? eq(schema.leadSources.runId, scope.runId) : undefined) });
  const sources: SourceRow[] = stored.map((s) => ({
    channel: s.channel,
    sourceUrl: s.sourceUrl,
    evidence: asObj(s.evidence),
    capturedAt: s.channel === "content" ? str(asObj(s.evidence).fetchedAt) || s.createdAt?.toISOString() : undefined,
  }));

  // 当前定向背调的已核实网页是唯一经营证据；旧名录备注、旧采集结果和历史姓名不混入本次判断。
  if (scope) return { customer: { ...customer, website: scope.website, notes: "", contactName: "" }, sources };
  const host = hostOf(customer.website);
  if (host) {
    const runs = await t.actorRuns.list({ orderBy: desc(schema.actorRuns.createdAt), limit: 30 });
    for (const run of runs) {
      let rows: unknown[] = [];
      try {
        const parsed = JSON.parse(run.rawSample) as unknown;
        if (Array.isArray(parsed)) rows = parsed;
      } catch {
        continue;
      }
      for (const raw of rows) {
        const ev = asObj(raw);
        const url = str(ev.url) || str(ev.originalStartUrl) || str(ev.website) || str(ev.inputUrl);
        const rowHost = hostOf(url);
        if (rowHost && rowHost !== host) continue;
        if (!rowHost && !JSON.stringify(ev).toLowerCase().includes(host)) continue;
        sources.push({ channel: run.channel || "apify", sourceUrl: url, evidence: ev, capturedAt: run.channel === "content" ? str(ev.fetchedAt) || run.createdAt?.toISOString() : undefined });
      }
    }
  }
  return { customer, sources };
}

export async function saveResearch(userId: string, customerId: string, draft: ResearchDraft, { updateLead = false } = {}) {
  const t = tenant(userId);
  const now = new Date();
  const patch = {
    business: draft.business,
    fitScore: draft.fitScore,
    fitReasons: JSON.stringify(draft.fitReasons),
    contacts: JSON.stringify(draft.contacts),
    evidence: JSON.stringify(draft.evidence),
    social: JSON.stringify(draft.social),
    gaps: JSON.stringify(draft.gaps),
    status: draft.status,
    updatedAt: now,
  };
  return t.atomic(async (s, tx) => {
    const [row] = await tx.insert(schema.leadResearches)
      .values({ id: crypto.randomUUID(), userId, customerId, ...patch, createdAt: now })
      .onConflictDoUpdate({ target: [schema.leadResearches.userId, schema.leadResearches.customerId], set: patch })
      .returning({ id: schema.leadResearches.id });
    if (updateLead && draft.fitScore != null && (await s.customers.get(customerId))?.qualifiedBy !== "user") {
      await s.customers.update(customerId, { fitScore: draft.fitScore, updatedAt: now });
    }
    return row!.id;
  });
}

/** 旧采集器的正文/联系方式行挂到已有客户，供背调读取。匹配不到客户则不新建。 */
export async function attachCollectorRow(
  userId: string,
  run: { id: string; kind: string },
  row: Record<string, unknown>,
) {
  const url = str(row.url) || str(row.originalStartUrl) || str(row.website);
  const host = hostOf(url);
  if (!host) return false;
  const t = tenant(userId);
  const all = await t.customers.list();
  const lead = all.find((c) => hostOf(c.website) === host);
  if (!lead) return false;
  const sourceUrl = url || `https://${host}`;
  const dup = await t.leadSources.count(
    and(eq(schema.leadSources.customerId, lead.id), eq(schema.leadSources.runId, run.id), eq(schema.leadSources.sourceUrl, sourceUrl)),
  );
  if (dup) return false;
  const evidence = { ...row };
  if (typeof evidence.markdown === "string" && evidence.markdown.length > 4000) evidence.markdown = evidence.markdown.slice(0, 4000);
  if (typeof evidence.text === "string" && evidence.text.length > 4000) evidence.text = evidence.text.slice(0, 4000);
  delete evidence.html;
  await t.leadSources.insert({
    id: crypto.randomUUID(),
    customerId: lead.id,
    runId: run.id,
    actorId: "",
    channel: run.kind,
    sourceUrl,
    evidence: JSON.stringify(evidence).slice(0, 8000),
    fields: JSON.stringify(["website"].concat(Array.isArray(row.emails) ? ["email"] : [])),
    confidence: run.kind === "contacts" ? "medium" : "low",
    tags: "[]",
    createdAt: new Date(),
  });
  return true;
}
