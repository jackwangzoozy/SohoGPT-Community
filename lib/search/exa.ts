/**
 * Exa（https://exa.ai/docs）—— 找公司、找人名/决策者。
 *
 * 按 Exa 官方 skill 的建议：推荐请求 = query + 精简内容提取（contents.highlights），
 * 只在本次任务确实需要时才加 category / numResults / objective。
 * 这里我们要的是“公司实体”和“人”，所以显式带 category；objective 说明这一轮搜索服务的下游目标。
 */
import { exaBase, exaKey } from "@/lib/env";
import { jsonRequest, ProviderError } from "./http";
import type { CompanyResult, ContactResult, WebResult } from "./types";

export const exaConfigured = () => Boolean(exaKey());

type ExaEntity = {
  type?: string;
  properties?: {
    name?: string;
    description?: string;
    workforce?: { total?: number };
    headquarters?: { city?: string; country?: string; address?: string };
  };
};

type ExaResult = {
  title?: string;
  url?: string;
  highlights?: string[];
  text?: string;
  entities?: ExaEntity[];
};

type ExaBody = {
  query: string;
  count: number;
  category?: "company" | "people";
  objective?: string;
};

async function search(body: ExaBody, override?: string): Promise<ExaResult[]> {
  const key = String(override || "").trim() || exaKey();
  if (!key) throw new ProviderError("exa", "not_configured", "未配置 EXA_API_KEY");

  const payload: Record<string, unknown> = {
    query: body.query,
    type: "auto",
    numResults: Math.max(1, Math.min(100, body.count)),
    contents: { highlights: true },
  };
  if (body.category) payload.category = body.category;
  if (body.objective) payload.objective = body.objective;

  const raw = (await jsonRequest("exa", `${exaBase()}/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key },
    body: JSON.stringify(payload),
  })) as { results?: ExaResult[] } | null;

  if (!raw || !Array.isArray(raw.results)) throw new ProviderError("exa", "upstream", "Exa 返回格式无法识别");
  return raw.results;
}

function hostOf(url: string) {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

/** 找公司：Exa 公司库（category: company），返回实体化的公司信息 */
export async function exaCompanies(input: { query: string; count: number; objective?: string; apiKey?: string }): Promise<CompanyResult[]> {
  const results = await search({ query: input.query, count: input.count, objective: input.objective, category: "company" }, input.apiKey);
  const out: CompanyResult[] = [];
  const seen = new Set<string>();

  for (const r of results) {
    const url = String(r.url || "");
    const domain = hostOf(url);
    if (!domain || !domain.includes(".")) continue;
    if (/^(linkedin|facebook|twitter|x|instagram|youtube|crunchbase|bloomberg|wikipedia|exa\.ai)\./.test(domain)) continue;
    if (seen.has(domain)) continue;
    seen.add(domain);

    const entity = (r.entities ?? []).find((e) => e.type === "company") ?? r.entities?.[0];
    const p = entity?.properties ?? {};
    const hq = p.headquarters ?? {};
    const name = String(p.name || r.title || domain).trim().slice(0, 120);
    const description = String(p.description || (r.highlights ?? []).join("\n"))
      .replace(/^#\s*/gm, "")
      .replace(/\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 600);

    out.push({
      name,
      website: `https://${domain}`,
      domain,
      city: String(hq.city || "").trim().slice(0, 60),
      country: String(hq.country || "").trim().slice(0, 60),
      description,
      workforce: typeof p.workforce?.total === "number" ? p.workforce.total : undefined,
      provider: "exa",
      sourceUrl: url,
    });
  }
  return out;
}

const TITLE_RE =
  /(owner|founder|co-?founder|ceo|chief executive|general manager|managing director|president|partner|procurement|purchasing|purchase|buyer|sourcing|supply chain|sales (?:manager|director)|commercial director|head of [a-z ]{3,20}|director)/i;

/** 从 Exa 的人物摘录里刨出“头衔”和“公司名”，刨不到就留空，不猜 */
function parsePersonHighlight(raw: string, fallbackName: string) {
  const lines = raw
    .replace(/^#\s*/gm, "")
    .split("\n")
    .map((l) => l.replace(/\[[^\]]*\]\([^)]*\)/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const headline = lines.filter((l) => l.toLowerCase() !== fallbackName.toLowerCase()).slice(0, 2).join(" · ").slice(0, 240);
  const title = (TITLE_RE.exec(headline)?.[0] ?? "").trim();
  const at = /(?:\bat\b|@)\s+([A-Z][\w&.'-]*(?:\s+[A-Z][\w&.'-]*){0,4})/.exec(headline);
  return { title: title.slice(0, 80), company: (at?.[1] ?? "").trim().slice(0, 80), headline };
}

/** 找人名/决策者：Exa people（主要是 LinkedIn 人物页） */
export async function exaPeople(input: { query: string; count: number; objective?: string; apiKey?: string }): Promise<ContactResult[]> {
  const results = await search({ query: input.query, count: input.count, objective: input.objective, category: "people" }, input.apiKey);
  const out: ContactResult[] = [];
  const seen = new Set<string>();

  for (const r of results) {
    const name = String(r.title || "").trim().replace(/\s+/g, " ").slice(0, 80);
    if (!name || name.split(" ").length > 6) continue;
    const url = String(r.url || "");
    const key = `${name.toLowerCase()}|${hostOf(url)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const parsed = parsePersonHighlight((r.highlights ?? []).join("\n"), name);
    out.push({
      name,
      title: parsed.title,
      company: parsed.company,
      linkedinUrl: url,
      headline: parsed.headline,
      provider: "exa",
      sourceUrl: url,
    });
  }
  return out;
}

/** 通用搜索兜底：不加 category 的语义搜索 */
export async function exaWeb(input: { query: string; count: number; apiKey?: string }): Promise<WebResult[]> {
  const results = await search({ query: input.query, count: input.count }, input.apiKey);
  return results
    .map((r) => ({
      title: String(r.title || "").trim().slice(0, 200),
      url: String(r.url || "").trim(),
      content: (r.highlights ?? []).join("\n").replace(/^#\s*/gm, "").trim().slice(0, 4000),
      provider: "exa" as const,
    }))
    .filter((r) => /^https?:\/\//i.test(r.url));
}
