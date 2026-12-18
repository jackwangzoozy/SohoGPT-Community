/**
 * AI 对话里“帮我找 N 家 XX 公司”（0071）：不限行业，模型联网找、打开官网核实，带回公开邮箱、电话、WhatsApp、负责人。
 * 以前对话只能用 Apify 地图/搜索渠道，关键词不对就 0 条，用户只拿到一堆“建议你换关键词”。
 *
 * 做法：按城市、细分方向分几路并行搜（一路最多 15 家），去掉客户看板里已有的，凑到目标数为止（最多 3 轮）。
 * 找到的写进客户看板（新线索，来源 AI 联网）。每新增 1 家扣 CHAT_WEB_COMPANY_CREDITS 积分（默认 2），重复的、没找到的不扣。
 */
import { tenant } from "@/lib/tenancy";
import { spendCredits } from "@/lib/billing";
import { aiResearchCompanies, type FoundCompany } from "@/lib/actors/ai-discovery";
import { hostOf, matchCustomer, registrableDomain } from "@/lib/actors/leads";
import { sameCountry } from "@/lib/markets";
import { crawlSite } from "@/lib/actors/self-crawl";
import { rankEmails } from "@/lib/email-kind";
import { linkCustomerToCompany } from "@/lib/customer-company-links";

export const webCompanyCredits = () => {
  const n = Number(process.env.CHAT_WEB_COMPANY_CREDITS);
  return Number.isInteger(n) && n >= 0 ? n : 2;
};

export const WEB_FIND_MAX = 60;

type Finder = typeof aiResearchCompanies;
type Crawler = (url: string) => Promise<{ ok: boolean; items: { emails?: string[]; phone?: string }[]; reason: string }>;

const VERIFY_MS = Number(process.env.CHAT_WEB_VERIFY_MS || 25_000);

export type Verified = "官网" | "联网搜索（官网未见）" | "官网打不开" | "没有官网";

/**
 * 0072：模型给的邮箱、电话不一定是官网现在挂的（YOF 官网上已经换了）。每家都自己打开官网看一遍：
 * 官网上有邮箱/电话就用官网的；官网能打开但没有，保留模型找到的并标“官网未见”；打不开就标出来。
 */
export async function verifyOnSite(c: FoundCompany, crawl: Crawler): Promise<FoundCompany & { verified: Verified }> {
  if (!c.website) return { ...c, verified: "没有官网" };
  // 一家最多等 25 秒，免得几家慢站拖住整条回复
  const slow = new Promise<{ ok: false; items: never[]; reason: string }>((res) => setTimeout(() => res({ ok: false, items: [], reason: "timeout" }), VERIFY_MS).unref?.());
  const r = await Promise.race([crawl(c.website).catch(() => ({ ok: false, items: [], reason: "error" })), slow]);
  if (!r.ok) return { ...c, verified: "官网打不开" };
  const emails = rankEmails([...new Set(r.items.flatMap((i) => i.emails ?? []))]);
  const phone = r.items.map((i) => i.phone).find(Boolean) || "";
  if (!emails.length && !phone) return { ...c, verified: c.email || c.phone ? "联网搜索（官网未见）" : "官网" };
  const siteHasAiEmail = c.email && emails.includes(c.email.toLowerCase());
  return {
    ...c,
    email: siteHasAiEmail ? c.email : emails[0] || c.email,
    emailConfidence: emails.length && (!siteHasAiEmail || !c.emailConfidence) ? "public_found" : c.emailConfidence,
    phone: phone || c.phone,
    verified: emails.length || !c.email ? "官网" : "联网搜索（官网未见）",
  };
}

async function inBatches<T, R>(list: T[], size: number, fn: (x: T) => Promise<R>) {
  const out: R[] = [];
  for (let i = 0; i < list.length; i += size) out.push(...(await Promise.all(list.slice(i, i + size).map(fn))));
  return out;
}

export async function webFindCompanies(
  userId: string,
  input: { need: string; country: string; cities?: string[]; segments?: string[]; count?: number },
  deps: { find?: Finder; crawl?: Crawler; signal?: AbortSignal; companyId?: string; onProgress?: (p:import("./chat-progress").Progress)=>Promise<void> } = {},
) {
  const t = tenant(userId);
  const per = webCompanyCredits();
  const target = Math.max(1, Math.min(WEB_FIND_MAX, Math.floor(Number(input.count) || 20)));
  const me = await t.me();
  if (per > 0 && (me?.credits ?? 0) < per) return { ok: false as const, error: `积分不足：每找到 1 家扣 ${per} 积分，你还有 ${me?.credits ?? 0}。` };
  const affordable = per > 0 ? Math.min(target, Math.floor((me?.credits ?? 0) / per)) : target;

  const existing = await t.customers.list({ limit: 5000 });
  const known = new Set<string>([...existing.map((c) => registrableDomain(hostOf(c.website))).filter(Boolean),
    ...existing.filter((c) => sameCountry(c.country, input.country)).map((c) => c.companyName.toLowerCase())]);
  const matches = existing.map(({ companyName, website, country, email, phone, altEmails, altWebsites }) =>
    ({ companyName, website, country, email, phone, altEmails, altWebsites }));
  const find = deps.find ?? aiResearchCompanies;
  const cities = (input.cities ?? []).map((s) => s.trim()).filter(Boolean);
  const segments = (input.segments ?? []).map((s) => s.trim()).filter(Boolean);
  // 几路并行：城市 × 细分方向，最多 6 路；都没给就一路
  const lanes: { city?: string; segment?: string }[] = [];
  for (const city of cities.length ? cities : [undefined]) for (const segment of segments.length ? segments : [undefined]) lanes.push({ city, segment });
  const plan = lanes.slice(0, 6);

  const found: FoundCompany[] = [];
  let verified = 0;
  const report = async (stage:string) => {
    deps.signal?.throwIfAborted();
    await deps.onProgress?.({stage, companies:found.map(c=>({name:c.companyName, website:c.website})),verified});
  };
  let failures = 0;
  for (let round = 0; round < 3 && found.length < affordable; round++) {
    const stage = `搜索第 ${round+1}/3 轮`;
    await report(stage);
    const need = affordable - found.length;
    const each = Math.max(5, Math.min(15, Math.ceil(need / plan.length) + 2));
    const exclude = [...known, ...found.map((f) => hostOf(f.website) || f.companyName.toLowerCase())];
    const batches = await Promise.all(plan.map((lane) => find({ need: input.need, country: input.country, city: lane.city, segment: lane.segment, count: each, exclude })));
    let added = 0;
    for (const list of batches) {
      if (list === null) {
        failures++;
        continue;
      }
      for (const c of list) {
        const candidate = { ...c, country: input.country, emails: c.email ? [c.email.toLowerCase()] : [], nameInferred: false };
        if (matchCustomer(matches, candidate)) continue;
        matches.push({ companyName: c.companyName, website: c.website, country: input.country, email: c.email, phone: c.phone, altEmails: "[]", altWebsites: "[]" });
        found.push(c);
        await report(stage);
        added++;
        if (found.length >= affordable) break;
      }
      if (found.length >= affordable) break;
    }
    if (!added) break;
  }
  if (!found.length) {
    return failures
      ? { ok: false as const, error: "联网找公司失败，请稍后再试（没有扣积分）" }
      : { ok: true as const, data: { found: 0, creditsCharged: 0, companies: [], note: "联网搜了几轮，没找到能核实的新公司（客户看板里已有的不算）。可以换城市或细分方向再试。" } };
  }

  // 官网逐家核实，12 家一组并行（一家最多 25 秒）
  await report("打开官网核实");
  // Verification remains parallel; publish finished checks in order without racing DB snapshots.
  let writes = Promise.resolve();
  const checked = await inBatches(found, 12, async (c) => {
    deps.signal?.throwIfAborted();
    const r = await verifyOnSite(c,deps.crawl ?? crawlSite);
    writes = writes.then(async()=>{verified++; await report("打开官网核实");});
    await writes;
    return r;
  });
  await report("保存客户");
  const saved: (FoundCompany & { id: string; verified: Verified })[] = [];
  for (const c of checked) {
    deps.signal?.throwIfAborted();
    if (per > 0 && !(await spendCredits(userId, per, `对话联网找公司：${c.companyName}`))) break;
    const id = crypto.randomUUID();
    const email = rankEmails([c.email].filter(Boolean))[0] || "";
    await t.customers.insert({
      id,
      companyName: c.companyName,
      website: c.website,
      email,
      emailConfidence: email ? c.emailConfidence ?? "unverified" : "",
      phone: c.phone,
      whatsapp: c.whatsapp,
      contactName: c.contactName,
      country: input.country,
      stage: "新线索",
      source: "ai_web",
      channel: "ai_web",
      sourceUrl: c.sources[0] || c.website,
      confidence: c.verified === "官网" ? "high" : c.sources.length ? "medium" : "low",
      notes: [c.summary, `核实：${c.verified}`, c.contactTitle && c.contactName ? `负责人：${c.contactName}（${c.contactTitle}）` : ""].filter(Boolean).join("\n"),
      tags: JSON.stringify(["AI 联网"]),
      updatedAt: new Date(),
    });
    await linkCustomerToCompany(t, id, deps.companyId ?? "");
    await t.leadSources.insert({
      id: crypto.randomUUID(),
      customerId: id,
      runId: `ai-web-${Date.now()}`,
      actorId: c.provider ? `${c.provider}/company` : "ai/web-search",
      channel: "ai_web",
      sourceUrl: c.sources[0] || c.website,
      evidence: JSON.stringify({ text: c.summary, verified: c.verified, provider: c.provider ?? "", emailConfidence: c.emailConfidence ?? "", contactName: c.contactName, title: c.contactTitle, emails: email ? [email] : [], phones: c.phone ? [c.phone] : [], sources: c.sources }),
      fields: JSON.stringify(["companyName", ...(c.website ? ["website"] : []), ...(email ? ["email"] : []), ...(c.phone ? ["phone"] : []), ...(c.contactName ? ["contactName"] : [])]),
      confidence: c.verified === "官网" ? "high" : c.sources.length ? "medium" : "low",
      createdAt: new Date(),
    });
    saved.push({ ...c, email, id });
  }
  return {
    ok: true as const,
    data: {
      found: saved.length,
      target,
      creditsCharged: saved.length * per,
      perCompany: per,
      withEmail: saved.filter((c) => c.email).length,
      companies: saved.map((c) => ({
        id: c.id,
        company: c.companyName,
        type: c.type,
        city: c.city,
        website: c.website,
        email: c.email,
        phone: c.phone,
        whatsapp: c.whatsapp,
        contact: c.contactName ? `${c.contactName}${c.contactTitle ? `（${c.contactTitle}）` : ""}` : "",
        summary: c.summary,
        source: c.sources[0] || c.website,
        verified: c.verified,
      })),
      verifiedOnSite: saved.filter((c) => c.verified === "官网").length,
      note: saved.length < target ? `目标 ${target} 家，能核实的新公司只找到 ${saved.length} 家${saved.length < affordable ? "" : "（积分只够这么多）"}。` : "",
    },
  };
}
