/**
 * 「按域名找人 + 按邮箱反查身份」两个 Apify actor 的接入层（2026-11-21）。
 *
 * 为什么要单独一层：
 *  - 这两个 actor **一次只能填一个域名 / 一封邮箱**，而且是**异步任务**（几十秒才出结果），
 *    和原来 Hunter 的同步 HTTPS 调用不是一回事；调用点不能直接 await 结果，只能起任务、下一轮导入。
 *  - 返回字段是各家自己起的名字，且「查不到」和「查到了」是**两种完全不同的结构**：
 *      b2bdata     有结果：{fullName,title,workEmail,signature...}
 *                  无结果：{inputDomain,status:"no_results",message}
 *      neuralverge 有/无结果都带 {email,found}，只有 found=true 才有身份字段
 *      blueskyscraper 无结果：{type:"notice",kind:"no-results"}（数据集里可能干脆是空的）
 *    直接把 items 当"人"来处理，会在「没查到」时造出一堆空人，或者在「查到了」时读不到字段。
 *
 * 实测样本（2026-11-21，openai.com / 2 位高管 $0.0065）：
 *   {"inputDomain":"openai.com","fullName":"Kevin Weil","title":"Chief Product Officer",
 *    "seniority":"c_suite","country":"us","linkedinUrl":"https://linkedin.com/in/kevinweil",
 *    "workEmail":"kevin@openai.com","workEmailStatus":"current_company_matched",
 *    "emailAvailabilityFlag":true,"leadScore":100,"confidence":"medium"}
 */

export const B2B_EXEC_EMAIL = { actorId: "b2bdata/executive-email-finder-by-domain", perPersonUsd: 0.0031, startUsd: 0.0005 } as const;
export const BLUESKY_EMAIL = { actorId: "blueskyscraper/linkedin-profile-email-finder", perPersonUsd: 0.008 } as const;
export const NEURALVERGE_IDENTITY = { actorId: "neuralverge/neuralverge-email-enrichment", perResultUsd: 0.01 } as const;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
const first = (...vals: unknown[]) => vals.map(str).find((v) => v.length > 0) ?? "";

/** 从一堆可能写法的字段里取邮箱（不同 actor 用 workEmail / email / foundEmail） */
function pickEmail(o: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = str(o[k]).toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v)) return v;
  }
  return "";
}

/** 只保留裸域名：调用方可能给 host、带协议的 url 或 "www." 前缀 */
export function bareDomain(input: string): string {
  return String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]!
    .split("?")[0]!
    .replace(/:\d+$/, "");
}

export type FoundPerson = { name: string; title: string; email: string; emailStatus: string; linkedinUrl: string; confidence: string };

export function parseB2bExecutives(items: unknown[]): FoundPerson[] {
  return items.flatMap((raw) => {
    const o = obj(raw);
    // 无结果行：{status:"no_results"}。有结果行没有 status 字段，只有 inputDomain。
    if (str(o.status) === "no_results") return [];
    const name = first(o.fullName, o.name, [o.firstName, o.lastName].map(str).filter(Boolean).join(" "));
    const email = pickEmail(o, ["workEmail", "email", "work_email", "foundEmail"]);
    if (!name && !email) return [];
    return [{
      name,
      title: first(o.title, o.position, o.jobTitle, o.headline),
      email,
      emailStatus: first(o.workEmailStatus, o.emailStatus),
      linkedinUrl: first(o.linkedinUrl, o.linkedin, o.profileUrl),
      confidence: first(o.confidence),
    }];
  });
}

/**
 * blueskyscraper 的结果（2026-11-21 实测：jobTitles 过滤太窄时数据集为空，没拿到成功样本）。
 * 字段名按它的 README 命名做了多重兼容；解析不到人时返回空数组，绝不造空人。
 */
export function parseBlueskyProfiles(items: unknown[]): FoundPerson[] {
  return items.flatMap((raw) => {
    const o = obj(raw);
    if (str(o.type) === "notice" || str(o.kind) === "no-results" || str(o.error)) return [];
    const name = first(o.fullName, o.name, o.personName, [o.firstName, o.lastName].map(str).filter(Boolean).join(" "));
    const email = pickEmail(o, ["email", "workEmail", "work_email", "foundEmail"]);
    if (!name && !email) return [];
    return [{
      name,
      title: first(o.headline, o.title, o.position, o.jobTitle),
      email,
      emailStatus: first(o.emailStatus, o.confidence, o.emailConfidence),
      linkedinUrl: first(o.profileUrl, o.linkedinUrl, o.url),
      confidence: first(o.confidence),
    }];
  });
}

export type FoundIdentity = { fullName: string; title: string; company: string; linkedinUrl: string };

/**
 * neuralverge 的反查结果。`found !== true` 一律当没查到（它会为「查了但没数据」也计费，
 * 那种行的 identity 字段全是空的，绝不能当成「找到了一个没名字的人」）。
 */
export function parseNeuralvergeIdentity(items: unknown[]): FoundIdentity | null {
  for (const raw of items) {
    const o = obj(raw);
    if (o.found === false) continue;
    const nested = obj(o.person ?? o.data ?? o.result);
    const pick = (k: string) => first(o[k], nested[k]);
    const fullName = first(pick("fullName"), [pick("firstName"), pick("lastName")].filter(Boolean).join(" "), pick("name"));
    const title = first(pick("position"), pick("title"), pick("jobTitle"), pick("headline"));
    const company = first(pick("company"), pick("companyName"), pick("organization"), pick("employer"));
    const linkedinUrl = first(pick("linkedinUrl"), pick("linkedin"), pick("linkedinProfile"));
    if (!fullName && !title && !linkedinUrl) continue;
    return { fullName, title, company, linkedinUrl };
  }
  return null;
}

/* ---------------- 起任务的输入（只造 call，不发请求） ---------------- */

export type ActorCall = { actorId: string; input: Record<string, unknown>; maxItems: number; estimatedUsd: number; purpose: string };

/** 第 15 步：按公司域名找决策人。一次一个域名（actor 限制），最多 5 人 */
export function executiveCall(domain: string, opts: { maxPeople?: number } = {}): ActorCall | null {
  const host = bareDomain(domain);
  if (!host || !host.includes(".")) return null;
  const maxPeople = Math.min(5, Math.max(1, opts.maxPeople ?? 5));
  return {
    actorId: B2B_EXEC_EMAIL.actorId,
    input: { domain: host, executiveLevels: ["c_suite", "vp", "director"], maxExecutives: maxPeople },
    maxItems: maxPeople + 2,
    estimatedUsd: B2B_EXEC_EMAIL.startUsd + maxPeople * B2B_EXEC_EMAIL.perPersonUsd,
    purpose: "people",
  };
}

/** 第 10 步：按域名查公开邮箱。同一个人接口，优先要「采购/老板」这类能拍板的人 */
export function emailFinderCall(domain: string, opts: { maxPeople?: number } = {}): ActorCall | null {
  const call = executiveCall(domain, { maxPeople: opts.maxPeople ?? 3 });
  return call ? { ...call, purpose: "email" } : null;
}

/** 找决策人时优先要的职位（和 LinkedIn 员工搜索那套口径保持一致） */
export const DECISION_TITLES = ["purchasing", "procurement", "buyer", "sourcing", "supply chain", "category manager", "merchandising", "vendor management", "owner", "founder", "general manager", "managing director", "ceo"] as const;

/** 每次请求仍用 actor 已有的 jobTitles 字段；按客户类型缩小找人的方向。 */
export function buyerRoleTitles(buyerTypes: string[] = []): string[] {
  const type = buyerTypes.join(" ").toLowerCase();
  if (/chain|retail|连锁|零售/.test(type)) return ["buyer", "purchasing", "procurement", "category manager", "merchandising", "vendor management", "sourcing"];
  if (/import|wholesale|distribut|进口|批发|经销/.test(type)) return ["purchasing", "procurement", "sourcing", "import manager", "supply chain", "owner", "managing director"];
  if (/independent|local|门店|独立店|本地/.test(type)) return ["owner", "founder", "general manager", "purchasing"];
  return [...DECISION_TITLES];
}

/**
 * 第 15 步（业主 2026-11-21 改）：用 **blueskyscraper 的批量接口** 一次送多家公司，
 * 而不是一家一个任务 —— 免费账户只有 5 个并发，一家一个任务排队太慢。
 *
 * 注意两个实测坑：
 *  - `jobTitles` 是**模糊匹配 headline**，填得太窄（比如只要 "head of marketing"）会一个人都搜不到，
 *    数据集直接是空的（实测 hubspot + 收敛的职位 → 0 人、未计费）。这里用的是宽词，
 *    真正"是不是采购/老板"由解析后再用 DECISION_TITLES 过一遍。
 *  - 只有 `findEmail: true` 才会去查邮箱（$0.008/人，找不到邮箱的人不计费）。
 */
export function execBatchCall(companies: string[], opts: { country?: string; maxPeoplePerCompany?: number; buyerTypes?: string[] } = {}): ActorCall | null {
  const list = companies.map(bareDomain).filter((d) => d.includes("."));
  const uniq = [...new Set(list)];
  if (!uniq.length) return null;
  const perCompany = Math.min(5, Math.max(1, opts.maxPeoplePerCompany ?? 2));
  const maxItems = uniq.length * perCompany;
  return {
    actorId: BLUESKY_EMAIL.actorId,
    input: {
      companies: uniq,
      jobTitles: buyerRoleTitles(opts.buyerTypes),
      ...(opts.country ? { locations: [opts.country] } : {}),
      maxProfilesPerCompany: perCompany,
      findEmail: true,
      maxItems,
    },
    maxItems,
    estimatedUsd: maxItems * BLUESKY_EMAIL.perPersonUsd,
    purpose: "people",
  };
}

/**
 * 第 10 步第二档：bluesky 按**单个域名**找人 + 邮箱（`companies` 只放一家）。
 * b2bdata 查不到时才用它，所以每家只取 2 个人，别为了 1 个邮箱买 5 个 profile。
 */
export function skyEmailCall(domain: string, opts: { country?: string; maxPeople?: number; buyerTypes?: string[] } = {}): ActorCall | null {
  const host = bareDomain(domain);
  if (!host || !host.includes(".")) return null;
  const maxPeople = Math.min(3, Math.max(1, opts.maxPeople ?? 2));
  return {
    actorId: BLUESKY_EMAIL.actorId,
    input: {
      companies: [host],
      jobTitles: buyerRoleTitles(opts.buyerTypes),
      ...(opts.country ? { locations: [opts.country] } : {}),
      maxProfilesPerCompany: maxPeople,
      findEmail: true,
      maxItems: maxPeople,
    },
    maxItems: maxPeople,
    estimatedUsd: maxPeople * BLUESKY_EMAIL.perPersonUsd,
    purpose: "email",
  };
}

/* ---------------- 按具体的人补邮箱（profileUrls 模式，2026-11-29 实测打通） ----------------
 *
 * 为什么值得单独做：`companies` 域名模式实测是 **0 产出** ——
 * 两次运行都是 `0 of 0 profile(s) read, 0 with a work e-mail; 1 input value(s) not usable`，
 * 花了钱什么也没拿到。而同一家 actor 的 `profileUrls` 模式一次就通了：
 *   输入 `["https://www.linkedin.com/in/satyanadella"]`
 *   → `{type:"profile", fullName:"Satya Nadella", title:"Chairman and CEO", company:"Microsoft",
 *      email:"satya@microsoft.com", confidence:"verified", emailStatus:"mailbox-verified",
 *      linkedinUrl:"https://www.linkedin.com/in/satyanadella"}`，$0.02。
 * 也就是说：**先知道人（memo23 抓到 profileUrl），再按人换邮箱** 这条路才是通的。
 *
 * 两个必须知道的限制（都写进注释，免得以后以为是自己写错了）：
 *  1. 免费档**一个 run 只有 2 次邮箱核验**（mailbox check 要去付费服务买）。
 *     多传的 profile 会退回 `type:"no-match"` + `hasEmail:false`（不返回猜测地址），
 *     所以一次只送 2 个人，多了不会多出邮箱，只会白等。
 *  2. 开 `findEmail: true`（actor 的默认值）就够了，不用再叠 `payOnlyForEmails`：
 *     实测（2026-11-28，run `yaIOnjfVephcmlEPo`）两种入参拿到的结果**完全一样**
 *     （`satya@microsoft.com` / `verified` / `mailbox-verified`），但计费口径变了 ——
 *     叠 `payOnlyForEmails` 是「按找到的邮箱 $0.02/个」，只开 `findEmail` 是
 *     **按人 $0.008/个**（`run.usageTotalUsd = 0.008`），带不带邮箱都算。
 *     2 人一次 = $0.016，比原来便宜一半多。
 */
export const MAX_PROFILES_PER_RUN = 2;
/** 一个主页的单价（按人算，不分成不成功） */
export const BLUESKY_PROFILE_USD = 0.008;

/** 只接受 linkedin.com/in/… 的个人主页；别把人名或公司页传进去，会白占一次核验名额 */
export function linkedinProfileUrl(raw: string): string {
  const v = String(raw ?? "").trim().split("?")[0]!.replace(/\/+$/, "");
  if (!/linkedin\.com\/in\/[^/]+/i.test(v)) return "";
  return /^https?:\/\//i.test(v) ? v : `https://${v.replace(/^\/+/, "")}`;
}

/** 按人补邮箱：一次最多 2 个 profileUrl（免费档只核验 2 个） */
export function profileEmailCall(profileUrls: string[], opts: { maxPeople?: number } = {}): ActorCall | null {
  const cap = Math.min(MAX_PROFILES_PER_RUN, Math.max(1, opts.maxPeople ?? MAX_PROFILES_PER_RUN));
  const urls = [...new Set(profileUrls.map(linkedinProfileUrl).filter(Boolean))].slice(0, cap);
  if (!urls.length) return null;
  return {
    actorId: BLUESKY_EMAIL.actorId,
    input: {
      profileUrls: urls,
      findEmail: true,
      emailMatch: "best",
      minConfidence: "low",
      maxItems: urls.length,
    },
    maxItems: urls.length,
    estimatedUsd: urls.length * BLUESKY_PROFILE_USD,
    purpose: "email",
  };
}

/** 批量结果拿回来之后再过一遍：headline 里没有采购/老板字样的不算决策人 */const DECISION_RE = new RegExp(`\\b(${DECISION_TITLES.join("|")})\\b`, "i");
export function isDecisionTitle(title: string): boolean {
  return DECISION_RE.test(String(title ?? ""));
}

/**
 * 职位优先级（同一家公司给了好几个人时，挑分数最高的那个去称呼）：
 *   3 = 采购/供应链（真正下单的人）
 *   2 = 老板 / 一号位（能拍板的人，但通常不管具体采购）
 *   1 = 其它（运营、市场、行政……只在没别人时才用）
 * `isDecisionTitle` 只管「算不算决策人」，这里负责「谁最该被称呼」。
 */
export function titleRank(title: string): number {
  const t = String(title ?? "").toLowerCase();
  if (/purchas|procure|buyer|sourcing|supply ?chain|category|merchandis|vendor management|import manager/.test(t)) return 3;
  if (/owner|founder|\bceo\b|chief executive|president|managing director|general manager|proprietor/.test(t)) return 2;
  return 1;
}

/** 第 14 步：按邮箱反查身份。一次一封（actor 限制） */
export function identityCall(email: string): ActorCall | null {
  const address = str(email).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(address)) return null;
  return {
    actorId: NEURALVERGE_IDENTITY.actorId,
    input: { email: address },
    maxItems: 1,
    estimatedUsd: NEURALVERGE_IDENTITY.perResultUsd,
    purpose: "identity",
  };
}
