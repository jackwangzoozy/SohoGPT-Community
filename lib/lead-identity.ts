/**
 * 「这个人是不是这家公司的人」—— 邮箱主人与线索公司的归属校验（0106）。
 *
 * 复盘（2026-11-25）看到的现象：`Monica Dennis` 同时是 4 家公司的联系人、`James Harper` 也是 4 家，
 * `Larry Selby` 挂在 3 家兽医医院上。姓名全部来自模型联网搜索（`ai/web-search` 122 次），
 * 而收件邮箱来自官网联系页（`self/website-crawler` 228 次）—— 两条路各走各的，从来没有对过账。
 * 于是「Hi Monica」被发到 `wholesale@client098.test`，甚至 `info@client081.test` 被当成 PETSSIFIED 的收件箱。
 *
 * 这里只做一件事：给「姓名/邮箱能不能写在这条线索上」一个可复核的判据。
 * 判据宁可保守：证据不足就不写名字，总比把别人的名字发给客户强。
 */

/** 免费邮箱域名：出现在客户档案上说明「这家公司没有企业邮箱」，不能用来证明归属 */
const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "hotmail.com", "outlook.com", "live.com", "msn.com",
  "aol.com", "icloud.com", "me.com", "mac.com", "mail.com", "gmx.com", "gmx.de", "proton.me", "protonmail.com",
  "web.de", "yandex.com", "yandex.ru", "qq.com", "163.com", "126.com", "sina.com", "foxmail.com", "zoho.com",
  "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "bellsouth.net", "cox.net", "earthlink.net",
]);

/** `co.uk` / `com.au` / `com.br` 这类二级公共后缀：取三段才算公司域名 */
const SECOND_LEVEL = /^(co|com|org|net|gov|edu|ac|ne|or|go)\.[a-z]{2}$/;

/**
 * 归一成「公司域名」：小写、去 `www.`、去末尾点，多段后缀保留三段。
 * `https://www.client089.test/about` → `client089.test`；`shop.client094.test` → `client094.test`
 */
export function baseDomainOf(value: string): string {
  const raw = (value || "").trim().toLowerCase();
  if (!raw) return "";
  let host = raw;
  try {
    host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    // 不是 URL（`info@xdemo.test`、`x.com/path`）：手工切一次
    host = raw.split("/")[0]!.split("@").pop() || raw;
  }
  host = host.replace(/^www\./, "").replace(/\.+$/, "");
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const keep = SECOND_LEVEL.test(parts.slice(-2).join(".")) ? 3 : 2;
  return parts.slice(-keep).join(".");
}

export const emailDomainOf = (email: string) => (email || "").trim().toLowerCase().split("@")[1] || "";

/** 邮箱域名就是这家公司的域名（子域也算：`shop.` / `mail.`） */
export function emailBelongsToSite(email: string, website: string): boolean {
  const mail = baseDomainOf(emailDomainOf(email));
  const site = baseDomainOf(website);
  return Boolean(mail && site && mail === site);
}

/** 邮箱挂在免费邮箱上（gmail/yahoo…）：这类地址无法证明属于哪家公司 */
export const freeMailbox = (email: string) => FREE_MAIL.has(baseDomainOf(emailDomainOf(email)));

/**
 * 来源链接是不是「本公司自己的页面」或这个人的领英档案。
 * 以前这段逻辑写在 `pipeline.ts` 里且只用来挑「最可信的一个人」，没有拦住「有邮箱但来源不明」的那条路。
 */
export function trustedSource(url: string, website: string): boolean {
  const src = (url || "").trim();
  if (!src) return false;
  try {
    const url = new URL(/^https?:\/\//i.test(src) ? src : `https://${src}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.replace(/^www\./, "").toLowerCase().replace(/\.+$/, "");
    const site = baseDomainOf(website);
    if (host === "linkedin.com" || host.endsWith(".linkedin.com")) return true;
    return Boolean(site) && (host === site || host.endsWith("." + site));
  } catch {
    return false;
  }
}

export type PersonClaim = { name?: string; title?: string; email?: string; source?: string };

export type PersonVerdict = {
  ok: boolean;
  /** 说得清为什么的判据，写进事件与备注，方便以后复核 */
  reason: string;
};

/**
 * 这个联系人能不能写在这条线索上。
 *
 * 通过顺序（满足任意一条即通过，都不满足就否掉）：
 * 1. 有邮箱且域名就是这家公司的域名 —— 最硬的证据，企业邮箱只会发给本公司的人；
 * 2. 来源是本公司的页面（官网团队页/关于我们）—— 页面在我们手里，能复核；
 * 3. 来源是这个人的领英档案，且头衔或来源里带着公司名 —— 领英改了东家也还有公司名兜底。
 *
 * 明确否掉：邮箱域名属于**另一家公司**（`info@client081.test` 挂在 PETSSIFIED 上就是这一条），
 * 或者只在免费邮箱上留下一个名字（`sampleuser@gmail.com`）—— 免费邮箱不能证明归属。
 */
export function personBelongsToLead(person: PersonClaim, lead: { website: string; companyName?: string }): PersonVerdict {
  const name = (person.name || "").trim();
  if (!name) return { ok: false, reason: "没有姓名" };
  const email = (person.email || "").trim();
  const site = baseDomainOf(lead.website);
  const company = (lead.companyName || "").trim().toLowerCase();

  if (email) {
    if (emailBelongsToSite(email, lead.website)) return { ok: true, reason: "邮箱域名与本公司一致" };
    if (freeMailbox(email)) {
      // 免费邮箱：只有在来源确实是本公司页面时才认（老板用自己的 gmail 挂在官网联系页上）
      if (trustedSource(person.source || "", lead.website) && !/linkedin\.com/i.test(person.source || "")) {
        return { ok: true, reason: "官网页面留的免费邮箱" };
      }
      return { ok: false, reason: `免费邮箱不能证明属于本公司（${emailDomainOf(email)}）` };
    }
    return { ok: false, reason: `邮箱域名属于另一家公司（${emailDomainOf(email)}${site ? ` ≠ ${site}` : ""}）` };
  }

  if (trustedSource(person.source || "", lead.website)) {
    if (/linkedin\.com/i.test(person.source || "")) {
      const hint = `${person.title || ""} ${person.source || ""}`.toLowerCase();
      if (company && !hint.includes(company) && !(site && hint.includes(site.split(".")[0]!))) {
        return { ok: false, reason: "领英档案没有写明这家公司" };
      }
    }
    return { ok: true, reason: "来源是本公司页面或该人的领英档案" };
  }

  return { ok: false, reason: "没有可复核的来源（官网或领英档案）" };
}
