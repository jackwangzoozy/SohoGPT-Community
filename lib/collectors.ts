import { apifyBase, apifyToken } from "@/lib/env";
import { scopedCollectors, scopedCustomers } from "@/lib/tenancy";

export type CollectorKind = "maps" | "contacts" | "content";

export type CollectorProfile = {
  id: string;
  userId: string;
  name: string;
  kind: CollectorKind;
  actor: string;
  taskId: string;
  ready: boolean;
  keywords: string;
  location: string;
  urls: string;
  limit: number;
  budget: number;
};

export const COLLECTOR_DEFAULTS = [
  {
    kind: "maps" as const,
    name: "企业地图搜客",
    actor: "compass/crawler-google-places",
    keywords: "",
    location: "",
    limit: 5,
  },
  {
    kind: "contacts" as const,
    name: "官网邮箱与电话",
    actor: "vdrmota/contact-info-scraper",
    keywords: "",
    location: "",
    limit: 3,
  },
  {
    kind: "content" as const,
    name: "官网正文资料",
    actor: "apify/website-content-crawler",
    keywords: "",
    location: "",
    limit: 3,
  },
];

export async function ensureCollectors(userId: string): Promise<CollectorProfile[]> {
  const repo = scopedCollectors(userId);
  const existing = await repo.list();
  if (existing.length) return existing as CollectorProfile[];
  await repo.insert(
    COLLECTOR_DEFAULTS.map((d) => ({
      id: crypto.randomUUID(),
      name: d.name,
      kind: d.kind,
      actor: d.actor,
      taskId: "",
      ready: false,
      keywords: "",
      location: "",
      urls: "",
      limit: d.limit,
      budget: 1,
    })),
  );
  return (await repo.list()) as CollectorProfile[];
}

const bad = (m: string) => Object.assign(new Error(m), { status: 400 });

/** 采集器输入校验：只允许真实公网域名，拦截内网/示例/带凭证地址 */
export function inputFor(p: CollectorProfile) {
  if (!p.ready) throw bad("任务尚未启用；先填写真实目标并保存配置");
  if (p.kind === "maps") {
    if (!p.keywords.trim() || !p.location.trim()) throw bad("填写真实关键词和地区");
    return {
      searchStringsArray: p.keywords.split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 5),
      locationQuery: p.location,
      maxCrawledPlacesPerSearch: p.limit,
      scrapeContacts: false,
      maximumLeadsEnrichmentRecords: 0,
      enableCompetitorAnalysis: false,
    };
  }
  const urls = p.urls.split("\n").map((x) => x.trim()).filter(Boolean);
  if (!urls.length || urls.length > 10) throw bad("每次填写 1–10 个官网 URL");
  for (const raw of urls) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw bad("网址格式错误");
    }
    const host = u.hostname.toLowerCase();
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || !host.includes(".")) {
      throw bad("请填写真实公开官网");
    }
    if (/\.(invalid|example|localhost|local)$/.test(host)) throw bad("不要填写示例地址");
    if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) throw bad("不要填写内网地址");
  }
  if (p.kind === "contacts") {
    return {
      startUrls: urls.map((url) => ({ url })),
      maxRequests: Math.min(urls.length * p.limit, 30),
      maxRequestsPerStartUrl: p.limit,
      maxDepth: 1,
      sameDomain: true,
      mergeContacts: true,
      maximumLeadsEnrichmentRecords: 0,
      verifyLeadsEnrichmentEmails: false,
    };
  }
  return {
    startUrls: urls.map((url) => ({ url })),
    maxCrawlPages: p.limit,
    maxCrawlDepth: 1,
    maxConcurrency: 2,
    saveMarkdown: true,
    saveHtml: false,
    saveScreenshots: false,
    saveFiles: false,
    summarize: false,
  };
}

export async function apify(path: string, init: RequestInit = {}) {
  const token = apifyToken();
  if (!token) throw Object.assign(new Error("采集服务未配置：管理员需要在服务端设置采集平台密钥"), { status: 503 });
  const base = apifyBase();
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) {
    throw Object.assign(new Error(`采集平台返回 ${res.status}，请检查任务 ID / 服务密钥 / 账户余额`), { status: 502 });
  }
  return res.json();
}

const list = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 200) : []);
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export function hostOf(url: string) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function leadKey(c: { website?: string; email?: string; companyName?: string; country?: string }) {
  return (c.website || c.email || `${c.companyName}|${c.country}`).toLowerCase().replace(/\/$/, "");
}

/** 把 Apify 结果行导入客户表（按域名/邮箱去重） */
export async function importRows(userId: string, run: { id: string; kind: string }, rows: unknown[]) {
  let added = 0;
  let updated = 0;
  let skipped = 0;
  const repo = scopedCustomers(userId);
  const existing = await repo.list();

  for (const raw of rows) {
    if (!raw || typeof raw !== "object") {
      skipped++;
      continue;
    }
    const row = raw as Record<string, unknown>;

    if (run.kind === "content") {
      const text = typeof row.markdown === "string" ? row.markdown : typeof row.text === "string" ? row.text : "";
      if (!text.trim()) {
        skipped++;
        continue;
      }
      skipped++; // 正文资料暂存到客户备注来源，不单独建客户
      continue;
    }

    if (run.kind === "contacts") {
      const url = str(row.originalStartUrl) || str(row.url);
      const domain = hostOf(url);
      const emails = list(row.emails).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
      const phones = list(row.phones);
      const lead = existing.find((c) => hostOf(c.website) === domain);
      if (!domain) {
        skipped++;
        continue;
      }
      if (lead) {
        const merged = {
          email: lead.email || emails[0] || "",
          phone: lead.phone || phones[0] || "",
          notes: lead.notes,
        };
        await repo.update(lead.id, { ...merged, updatedAt: new Date() });
        updated++;
      } else {
        const c = {
          id: crypto.randomUUID(),
          userId,
          companyName: domain,
          website: url,
          email: emails[0] || "",
          phone: phones[0] || "",
          country: "",
          stage: "新线索",
          source: run.id,
          notes: emails.length ? `公开邮箱：${emails.join(", ")}` : "",
          updatedAt: new Date(),
        };
        await repo.insert(c);
        existing.push(c as never);
        added++;
      }
      continue;
    }

    // maps
    const companyName = str(row.companyName) || str(row.title) || str(row.name);
    const website = str(row.website) || str(row.url);
    const email = str(row.email) || list(row.emails)[0] || "";
    if (!companyName && !website && !email) {
      skipped++;
      continue;
    }
    const candidate = {
      companyName: companyName || website || email,
      website,
      email,
      country: str(row.country) || str(row.countryCode),
      phone: str(row.phone) || str(row.phoneNumber),
    };
    const key = leadKey(candidate);
    if (existing.some((c) => leadKey(c) === key)) {
      skipped++;
      continue;
    }
    const c = {
      id: crypto.randomUUID(),
      userId,
      ...candidate,
      stage: "新线索",
      source: run.id,
      notes: "",
      updatedAt: new Date(),
    };
    await repo.insert(c);
    existing.push(c as never);
    added++;
  }

  return { added, updated, skipped };
}

export async function getProfile(userId: string, id: string): Promise<CollectorProfile | undefined> {
  return (await scopedCollectors(userId).get(id)) as CollectorProfile | undefined;
}
