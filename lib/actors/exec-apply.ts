/**
 * 把「按域名找决策人 / 按邮箱反查身份」这三家 Apify actor 的结果写回客户档案（2026-11-21）。
 *
 * 为什么单独一层：`finalizeRun` 是按 channel 分发的，这三个 actor 不在任何 channel 里
 * （它们只服务托管的第 10/14/15 步），拿 channel 的默认抽取器去抽会得到一堆空候选。
 * 这里直接按「域名 → 客户」「邮箱 → 客户」对回去，只写 contactName / email，不动其它字段。
 *
 * 两条硬规则：
 *  1. 0109：有更合适的邮箱走统一升级入口；只自动改尚未确认、未排期的草稿；
 *  2. 查不到就什么都不写（b2bdata 的 `status:"no_results"` 不是人，见 email-finder.ts）。
 */
import { schema } from "@/lib/db";
import type { TenantRepos } from "@/lib/tenancy";
import { bareDomain, parseB2bExecutives, parseBlueskyProfiles, parseNeuralvergeIdentity, titleRank } from "./email-finder";
import { normalizeEmail, normalizeEmails } from "@/lib/email-normalize";
import { baseDomainOf, emailBelongsToSite, personBelongsToLead } from "@/lib/lead-identity";
import { applyBetterEmail } from "@/lib/autopilot/upgrade-email";
import { and, eq } from "drizzle-orm";

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** 一行结果属于哪个公司：b2bdata 给 inputDomain，bluesky 给 company / companyUrl / input */
function rowDomain(raw: unknown): string {
  const o = obj(raw);
  const candidate = str(o.inputDomain) || str(o.domain) || str(o.companyDomain) || str(o.companyUrl) || str(o.company) || str(o.input);
  if (!candidate) return "";
  // 公司名（不带点）当不了域名，别拿它去对客户
  const host = bareDomain(candidate);
  return host.includes(".") ? host : "";
}

type Customer = Awaited<ReturnType<TenantRepos["customers"]["list"]>>[number];

/** 客户和域名是否对得上：官网、备用站、邮箱域名、来源 url 任一处命中即可 */
function matchesDomain(c: Customer, domain: string): boolean {
  if (!domain) return false;
  const d = baseDomainOf(domain);
  // 来源链接和任意字符串子串不能证明公司归属（not-acme.com != acme.com）。
  let alt: string[] = [];
  try { const value = JSON.parse(c.altWebsites || "[]"); alt = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []; } catch { /* 没有备用站 */ }
  return [c.website, ...alt].some((site) => site && baseDomainOf(site) === d);
}

export type AppliedPerson = { customerId: string; company: string; name: string; title: string; email: string };

/**
 * 第 15 步（blueskyscraper 批量）/ 第 10 步（b2bdata）：把邮箱和决策人写回客户。
 * 同一家出现多个人时按职位优先级挑一个（采购 > 老板 > 其它），其余放进 altEmails。
 */
export async function applyExecContacts(s: TenantRepos, run: { id: string; actorId: string }, rows: unknown[]): Promise<AppliedPerson[]> {
  const customers = await s.customers.list({ limit: 2000 });
  /**
   * 「按人补邮箱」（profileUrls 模式）的结果里没有公司域名，只有个人主页，没法按域名对回客户。
   * 这类 run 一个只服务一家 → 从启动记录（people_lookup + 这个 runId）反推出唯一客户。
   * 批量 run（一次 10 家域名）反推不出唯一客户，soloId 为空，行为不变。
   */
  const launch = await s.leadSources.list({ where: eq(schema.leadSources.runId, run.id), limit: 50 }).catch(() => []);
  const soloIds = [...new Set(launch.filter((r) => r.channel === "people_lookup" && r.customerId).map((r) => r.customerId))];
  const soloId = soloIds.length === 1 ? soloIds[0]! : "";
  // 一条结果一个 (domain, person)
  const pairs: { domain: string; person: ReturnType<typeof parseB2bExecutives>[number] }[] = [];
  for (const raw of rows) {
    const domain = rowDomain(raw);
    const person = [...parseB2bExecutives([raw]), ...parseBlueskyProfiles([raw])][0];
    if (person) pairs.push({ domain, person });
  }
  if (!pairs.length) return [];

  const byCustomer = new Map<string, typeof pairs>();
  for (const p of pairs) {
    const hit = customers.find((c) => matchesDomain(c, p.domain)) ?? (soloId ? customers.find((c) => c.id === soloId) : undefined);
    if (!hit) continue;
    byCustomer.set(hit.id, [...(byCustomer.get(hit.id) ?? []), p]);
  }

  const applied: AppliedPerson[] = [];
  for (const [customerId, list] of byCustomer) {
    const c = customers.find((x) => x.id === customerId)!;
    // 按人补邮箱时，主页本身就是这家公司的员工，邮箱域名不一定是官网域名（品牌域名、集团域名），
    // 再要求同域会把刚花钱买到的邮箱直接扔掉 —— 这一档只认「是不是这个人」。
    const solo = Boolean(soloId) && soloId === customerId;
    // 采购 > 老板/一号位 > 其它；分数相同保持 actor 给的顺序（b2bdata 本身按 leadScore 排过）
    const ranked = list.filter(({ person }) => {
      /**
       * 按人补邮箱：主页 URL 是我们自己给的（memo23 从这家公司的员工里挑出来的人），
       * 「这个人是不是这家公司的」早就定了，只剩「有没有换到邮箱」这一个问题。
       * 还去套 `emailBelongsToSite` / `personBelongsToLead` 会把它全部否掉 ——
       * 海关来的线索没有官网，任何域名都「不等于官网域名」，等于每次花钱都白花。
       */
      if (solo) return Boolean(person.email);
      return (
        (!person.email || emailBelongsToSite(normalizeEmail(person.email), c.website)) &&
        (!person.name || personBelongsToLead({ name: person.name, email: normalizeEmail(person.email), title: person.title, source: person.linkedinUrl || c.website }, c).ok)
      );
    }).sort((a, b) => titleRank(b.person.title) - titleRank(a.person.title) || Number(Boolean(b.person.email)) - Number(Boolean(a.person.email)));
    if (!ranked.length || titleRank(ranked[0]!.person.title) < 2) continue;
    const top = ranked[0]!;
    const extra = ranked.map((x) => x.person.email).filter((e) => e && e !== top.person.email);

    await s.leadSources.insert({
      id: crypto.randomUUID(),
      customerId,
      runId: run.id,
      actorId: run.actorId,
      channel: "people_lookup",
      sourceUrl: top.person.linkedinUrl || c.website || "",
      evidence: JSON.stringify({ stage: solo ? "profile" : "exec", contactName: top.person.name, title: top.person.title, email: top.person.email, domain: top.domain, people: ranked.slice(0, 3).map((x) => x.person) }),
      fields: JSON.stringify([top.person.name ? "contactName" : "", top.person.email ? "email" : ""].filter(Boolean)),
      confidence: top.person.confidence || "medium",
      tags: JSON.stringify([solo ? "按人补邮箱" : "Apify 决策人"]),
      createdAt: new Date(),
    });

    const patch: Partial<typeof schema.customers.$inferInsert> = { updatedAt: new Date() };
    if (top.person.name && !c.contactName.trim()) patch.contactName = top.person.name;
    // 与网页搜索、Hunter 共用升级入口；不能因已有 info@ 而丢掉付费查到的个人邮箱。
    const topEmail = normalizeEmail(top.person.email);
    // blueskyscraper 的 profileUrls 模式给的是 `emailStatus:"mailbox-verified"` + `confidence:"verified"`
    // （真的做了 SMTP 核验）。以前只认 `"verified"` 一个字符串，会把核验过的邮箱记成 public_found，
    // 白白降一档可信度，发信闸门还要重新核一次。
    const verified = /^(verified|mailbox-verified|mailbox_verified)$/i.test(top.person.emailStatus) || /^verified$/i.test(top.person.confidence);
    const upgraded = topEmail ? await applyBetterEmail(s, { leadId: customerId, next: topEmail, name: top.person.name,
      confidence: verified ? "verified" : "public_found", provider: "apify" }) : null;
    const current = await s.customers.get(customerId);
    let previous: string[] = [];
    try { const value = JSON.parse(current?.altEmails || "[]"); previous = Array.isArray(value) ? value : []; } catch { /* 无有效备用地址 */ }
    const alt = normalizeEmails([...previous, ...extra], 20).filter((e) => e !== current?.email);
    if (alt.length) patch.altEmails = JSON.stringify(alt);
    if (current?.contactName) delete patch.contactName;
    if (Object.keys(patch).length > 1) await s.customers.updateWhere(and(eq(schema.customers.id, customerId), eq(schema.customers.contactName, current?.contactName || ""), eq(schema.customers.altEmails, current?.altEmails || "[]"))!, patch);
    if (patch.contactName || upgraded?.changed) {
      applied.push({ customerId, company: c.companyName || c.email, name: String(top.person.name || ""), title: top.person.title, email: upgraded?.changed ? upgraded.to : "" });
    }
  }
  return applied;
}

/** 第 14 步（neuralverge）：邮箱已知、不知道是谁 → 补 contactName。按邮箱精确对客户 */
export async function applyIdentityLookup(s: TenantRepos, run: { id: string; actorId: string }, rows: unknown[]): Promise<AppliedPerson[]> {
  const customers = await s.customers.list({ limit: 2000 });
  const applied: AppliedPerson[] = [];
  for (const raw of rows) {
    const identity = parseNeuralvergeIdentity([raw]);
    if (!identity?.fullName) continue;
    const address = normalizeEmail(obj(raw).email);
    if (!address) continue;
    const lead = customers.find((c) => c.email.toLowerCase() === address);
    if (!lead || lead.contactName.trim()) continue;
    await s.customers.update(lead.id, { contactName: identity.fullName, updatedAt: new Date() });
    await s.leadSources.insert({
      id: crypto.randomUUID(),
      customerId: lead.id,
      runId: run.id,
      actorId: run.actorId,
      channel: "people_lookup",
      sourceUrl: identity.linkedinUrl || lead.website || "",
      evidence: JSON.stringify({ stage: "identify", contactName: identity.fullName, title: identity.title, company: identity.company }),
      fields: JSON.stringify(["contactName"]),
      confidence: "medium",
      tags: JSON.stringify(["邮箱反查身份"]),
      createdAt: new Date(),
    });
    applied.push({ customerId: lead.id, company: lead.companyName || lead.email, name: identity.fullName, title: identity.title, email: address });
  }
  return applied;
}
