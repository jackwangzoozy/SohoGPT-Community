/**
 * 邮箱样式分三类（0062）；0108 起选址按用途排序，不再机械地认为个人样式一定优于采购部门。
 * 公共邮箱不排除：沙特这类中小公司常常只有 info@，老板本人在看。只是有更好的就换掉，
 * 待确认里标出“公共邮箱”，发不发由用户决定；11 月 3 日复盘按类型比回复率再定要不要彻底排除。
 *
 * 0106 扩容（2026-11-25 复盘）：
 * 词典漏一个词会同时造成两个后果 ——
 *   ① 页面不标「公共」，用户看不出这封信其实是发给公司的；
 *   ② 写信时把 `pr@client079.test`、`welcome@client033.test`、`products@client001.test`、
 *      `dealerservices@client012.test` 当成「个人邮箱」，于是模型写的名字（来自联网搜索，未必是这个
 *      信箱的主人）被塞进称呼，变成「Hi Monica」发给公司前台。
 * 所以这里宁可把「明显不是某一个人」的词全部收进来。
 */
export type EmailKind = "personal" | "department" | "generic";

const GENERIC =
  /^(info|contact|contactus|hello|hi|office|admin|administrator|support|help|helpdesk|enquir\w*|inquir\w*|care|customercare|cs|service|services|customerservice|customer|webmaster|postmaster|hostmaster|mailer|mail|email|general|reception|feedback|team|noreply|no-reply|donotreply|do-not-reply|reply|bounce|bounces|spam|test|ksa|uae|ae|sa|pr|press|media|publicity|news|newsletter|newsroom|welcome|products?|store|stores|shop|shopping|dealer|dealers|dealerservices|dealerinfo|affiliate|affiliates|affiliatesupport|jobs?|careers?|employment|hr|recruiting|consumerservices|consumer|consumers|rewards|loyalty|subscribe|unsubscribe|notifications?|notify|abuse|security|collaboration|collab|partnership|partners)$/;

const DEPARTMENT =
  /^(sales|sale|purchas\w*|procure\w*|buying|buyer|buyers|sourcing|vendor\w*|supplier\w*|order|orders|ordersupport|export|import|trade|marketing|business|bd|commercial|wholesale|b2b|supply|supplies|projects?|tender\w*|hotel\w*|operations|ops|accounts?|finance|billing|payments?|invoice|invoices|legal|compliance|privacy|returns?|refunds?|shipping|tracking|management|managers?)$/;

/**
 * 收件地址规范化：去空格、转小写，域名去掉多余的 `www.` 前缀与末尾点。
 * 例如 `info@www.client076.test`、`la@www.client031.test` —— 抓官网时把 `www.` 一起拼进了域名，
 * 绝大多数邮件系统收到会直接退信。
 */
export function normalizeEmail(email: string): string {
  const raw = (email || "").trim().toLowerCase();
  const at = raw.lastIndexOf("@");
  if (at <= 0) return raw;
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1).replace(/\.+$/, "").replace(/^www\./, "");
  return `${local}@${domain}`;
}

/** 结构上就不成立的地址（缺 @、域名没有点、local 里有非法字符） */
export function malformedEmail(email: string): boolean {
  const value = normalizeEmail(email);
  const [local, domain] = value.split("@");
  if (!local || !domain) return true;
  if (!/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local)) return true;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return true;
  return false;
}

/**
 * 「地区/业务前缀 + 职能词」合成的信箱：usinfo@、uksales@、contactus@、salesusa@。
 * 2026-11-27 补：`usinfo@client045.test` 被当成个人信箱，模型把 Scott 写进了称呼。
 */
const ROLE_COMPOUND =
  /^[a-z]{2,6}(?:info|sales|contact|customers?|service|services|support|office|admin|enquir\w*|inquir\w*|orders?|export)$/;

export function emailKind(email: string): EmailKind {
  const local = normalizeEmail(email).split("@")[0] || "";
  // sampleuser@gmail.com 这类 plus 标签：标签本身就是用途说明，比 local 主体可靠
  const plus = local.includes("+") ? local.split("+").slice(1).join("") : "";
  if (plus && (GENERIC.test(plus) || DEPARTMENT.test(plus))) return "generic";
  // info.sa、sales-ksa、info2、01manager 这类：取第一个词，去掉首尾编号再判断
  const head = local.split(/[._+-]/)[0]!.replace(/^\d+/, "").replace(/\d+$/, "");
  // 裸 `mail@` 是常见通用信箱写法（2026-11-30 纠正：不能凭前缀断言是占位符）。
  // 模板域名仍由 JUNK_DOMAIN 拦；这里只把它归为 generic，供人工确认用途。
  if (local === "mail") return "generic";
  if (GENERIC.test(local) || GENERIC.test(head)) return "generic";
  if (DEPARTMENT.test(local) || DEPARTMENT.test(head)) return "department";
  /**
   * 0130：`inside.sales@client026.test`、`at.hello@…` 这类「前缀 + 职能词」的复合信箱，
   * 以前只看第一段（inside / at），永远不会命中词表，于是被判成个人信箱，
   * 模型就把背调里的 Bryan 写进称呼发给整个销售组。
   * 第二段起出现职能词，就按职能词归类（`mary.jones@` 这种正常个人信箱不会命中）。
   */
  for (const part of local.split(/[._+-]/).slice(1)) {
    if (GENERIC.test(part)) return "generic";
    if (DEPARTMENT.test(part)) return "department";
  }
  if (ROLE_COMPOUND.test(head)) return "generic";
  if (excludedMailboxReason(email)) return "generic";
  return "personal";
}

/**
 * 抓取/拼接留下的垃圾地址。2026-11-27 补：
 * 退信复盘里 7 封 DSN 有两封是结构垃圾 —— `facebook@client047.test`、
 * `emailhello@client053.test`。它们域名合法、MX 正常，所以发送前检查一路放行；
 * 但这两类地址根本不可能有人在收信：
 *   ① 页面「关注我们」的社媒链接被当成邮箱（facebook/instagram/linkedin…）；
 *   ② 模板/占位符文本被拼进 local（yourname、emailhello、example、user）；
 *   ③ 整串文案或网址被截断（local 太长、带 http/www/.com）；
 *   ④ 域名本身是短链、建站平台或一次性邮箱。
 * 这一层只拦「结构上就不像信箱」的地址，猜错的名字（stephen@）拦不住，那种只能靠验证服务。
 */
const JUNK_LOCAL =
  /^(facebook|fb|instagram|insta|ig|twitter|linkedin|youtube|tiktok|pinterest|snapchat|whatsapp|telegram|messenger|google|googlemaps|yelp|amazon|ebay|etsy|shopify|wix|squarespace|godaddy|mailchimp|hubspot|yourname|youremail|myemail|myname|emailaddress|emailhello|helloemail|emailcontact|contactemail|mailinfo|infomail|someone|somebody|username|user|example|yourdomain|domain|name|email|test|testing|demo|sample|null|none|root|daemon|ftp|uucp|www|www-data|apache|nginx|cron|sysadmin)$/;

/** 两个通用词拼出来的 local：emailhello、infoinfo、salessales、contactmail。 */
const JUNK_COMPOUND = /^(?:(?:email|mail|hello|contact|info|sales|enquiries){2,})$/;

/**
 * 0130：模板里的占位地址。0125 那轮上线前复盘时只在正文里见过，12-05 在客户库和已发信里都抓到了实物：
 * `jdoe@client046.test`（John Doe）、`johndoe@client088.test`、
 * `flast@client043.test`、`first.last@client054.test`。
 * 这些地址域名合法、MX 正常，发送前检查一路放行，退信也只能事后知道——
 * 而且更糟的是系统会把它当成「某个人的个人信箱」，把背调查到的人名安上去写成「Hi Brian」。
 * 所以必须在地址这一层就拦住，跟 yourname@ / example@ 同一档。
 */
const TEMPLATE_LOCAL =
  /^(?:j(?:ohn)?\.?doe|jane\.?doe|first|last|firstname|lastname|surname|surename|fname|lname|fullname|flast|lfirst|name|yourname|youremail)$|^(?:first|last|firstname|lastname|surname|name|fname|lname)[._-](?:first|last|firstname|lastname|surname|name)$|^[a-z][._-](?:last|lastname|surname|first|firstname)$/;

/**
 * 短链/跳转域名。2026-11-27：客户「Al's Pets」的 website 存的是
 * `tinyurl.com/AlsPetsandSupplies`，跟下去是 VigLink 联盟跳转到 Yelp 商家页 ——
 * 补邮箱时抓到的自然是 `hello@tinyurl.com`。短链出现在 website 字段就说明
 * 拿到的不是公司官网，官网这层就该拒收，不能等到发信退信才发现。
 */
export const SHORTENER_DOMAIN =
  /^(tinyurl\.com|bit\.ly|t\.co|goo\.gl|ow\.ly|is\.gd|cutt\.ly|rebrand\.ly|shorturl\.at|linktr\.ee|lnk\.to|s\.id|trib\.al|shorturl\.com|t\.ly|rb\.gy)$/;

const JUNK_DOMAIN =
  /^(wixpress\.com|sentry\.io|example\.com|example\.org|example\.net|domain\.com|yourdomain\.com|email\.com|test\.com|localhost|mailinator\.com|yopmail\.com|guerrillamail\.com|10minutemail\.com|trashmail\.com)$/;

export function junkMailboxReason(email: string): string {
  const value = normalizeEmail(email);
  const at = value.lastIndexOf("@");
  if (at <= 0) return "";
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const bare = local.split("+")[0]!.replace(/[._-]/g, "");
  if (SHORTENER_DOMAIN.test(domain) || JUNK_DOMAIN.test(domain)) return "域名是短链、建站平台或一次性邮箱，不是客户公司自己的域名";
  if (TEMPLATE_LOCAL.test(local)) return "地址是模板里的占位符（first.last / jdoe 这类），不是真实收件人";
  if (JUNK_LOCAL.test(local) || JUNK_LOCAL.test(bare) || JUNK_COMPOUND.test(bare)) {
    return /^(facebook|fb|instagram|insta|ig|twitter|linkedin|youtube|tiktok|pinterest|snapchat|whatsapp|telegram|messenger|google|yelp|amazon|ebay|etsy|shopify|wix|squarespace|godaddy|mailchimp|hubspot)$/.test(bare)
      ? "地址是网站上的社媒或平台账号，不是收件邮箱"
      : "地址是占位符或模板文本，不是真实收件人";
  }
  if (/(https?:|www\.|\.(?:com|net|org|io|us|co)$)/.test(local)) return "地址像是整串网址被截断拼进来的，不是真实信箱";
  if (local.length > 30) return "地址过长，像是从页面文案里截出来的";
  return "";
}

/** 用途与是否能收信分开判断。已验证、人工确认和质量覆盖都不能放行这些地址。 */
export function excludedMailboxReason(email: string): string {
  const junk = junkMailboxReason(email);
  if (junk) return junk + "，不适合发送开发信";
  const local = normalizeEmail(email).split("@")[0] || "";
  const head = local.split(/[._+-]/)[0]!.replace(/\d+$/, "");
  const compact = local.split("+")[0]!.replace(/[._-]/g, "").replace(/\d+$/, "");
  const excluded = /^(privacy(?:policy|office|team|requests?)?|gdpr|dpo|dataprotection|legal|compliance|accounts?|finance|billing|payments?|invoices?|jobs?|careers?|employment|hr|recruit\w*|rewards|loyalty|noreply|donotreply|mailerdaemon|postmaster|hostmaster|webmaster|bounce\w*|spam|abuse|security|unsubscribe|subscribe|notifications?|notify|newsletter|newsroom|pr|press|media|publicity)$/;
  return excluded.test(head) || excluded.test(compact) ? "该邮箱用于隐私、法务、财务、招聘、奖励、媒体或系统事务，不适合发送开发信，请换采购或合作联系邮箱" : "";
}

export type EmailPurpose = "procurement" | "person" | "business" | "general" | "service" | "excluded";
export function emailPurpose(email: string): { purpose: EmailPurpose; label: string; explanation: string; needsReview: boolean; blockedReason: string } {
  const blockedReason = excludedMailboxReason(email);
  if (blockedReason) return { purpose: "excluded", label: "不适合开发", explanation: blockedReason, needsReview: false, blockedReason };
  const head = normalizeEmail(email).split("@")[0]!.split(/[._+-]/)[0]!.replace(/\d+$/, "");
  if (/^(purchas\w*|procure\w*|buying|buyers?|sourcing|vendor\w*|supplier\w*)$/.test(head)) {
    return { purpose: "procurement", label: "采购 / 供应商联系", explanation: "地址名称指向采购或供应商事务，仍需核对来源、所属公司和有效性。", needsReview: false, blockedReason: "" };
  }
  const kind = emailKind(email);
  if (kind === "personal") return { purpose: "person", label: "个人样式，职责待核对", explanation: "地址样式像个人邮箱，不代表此人负责采购，也不代表邮箱已验证。", needsReview: false, blockedReason: "" };
  if (/^(support|help\w*|care|customercare|cs|service\w*|customerservice|consumerservice\w*|consumer\w*|reception|orders?\w*|returns?|refunds?|shipping|tracking)$/.test(head)) {
    return { purpose: "service", label: "客服 / 前台 / 订单", explanation: "主要用于现有客户服务；确认适合转交采购联系后再使用。", needsReview: true, blockedReason: "" };
  }
  return kind === "department"
    ? { purpose: "business", label: "业务部门，用途待核对", explanation: "销售、批发等邮箱可能只服务买家，需核对是否接供应商合作。", needsReview: true, blockedReason: "" }
    : { purpose: "general", label: "公司通用联系", explanation: "可作为公司介绍和请求转交的入口，确认来源与用途后使用。", needsReview: true, blockedReason: "" };
}

/**
 * 本地部分就是公司名（或其前缀）的信箱：`afco@client003.test`、`pfdepot@client077.test`。
 * 这类地址不是某个人的名字，办公室里谁值守谁看 —— 按「一群人共用」处理。
 * 2026-11-27 补：afco@ 被判成个人信箱，模型把 Gary 写进了称呼。
 */
function companyStyledMailbox(email: string): boolean {
  const value = normalizeEmail(email);
  const [localRaw = "", domain = ""] = value.split("@");
  const local = localRaw.replace(/[^a-z0-9]/g, "");
  const host = domain.split(".").slice(0, -1).join("").replace(/[^a-z0-9]/g, "");
  if (local.length < 4 || host.length < 4) return false;
  return local === host || host.startsWith(local);
}

/** 这个信箱是「一群人共用」的（公共或部门）：信里点某个人的名，等于把私信发给了前台 */
export const sharedMailbox = (email: string) => emailKind(email) !== "personal" || companyStyledMailbox(email);

/**
 * 有联系人姓名、但收件箱不是他自己的个人信箱 —— 0106 新增状态。
 * 复盘里 36 封信有 21 封是这种（58%）：找到的是老板/采购的名字，发出去的却是 info@、wholesale@。
 * 待确认页要靠它标出来，发送闸门要靠它把称呼改回公司团队。
 */
export function namedIntoShared(email: string, contactName: string): boolean {
  return Boolean((contactName || "").trim()) && sharedMailbox(email);
}

/**
 * 收件箱那头是谁：个人信箱 = 本人；部门信箱 = 读信的那组同事；公共信箱 = 公司前台。
 * 写信时按这个口径决定称呼与人称，不再一律当成「负责人」。
 */
export function mailboxAudience(email: string): "person" | "team" | "company" {
  if (!sharedMailbox(email)) return "person";
  return emailKind(email) === "department" ? "team" : "company";
}

const RANK: Record<EmailPurpose, number> = { procurement: 0, person: 1, business: 2, general: 3, service: 4, excluded: 99 };

/** 先排除无关用途，再按采购 > 个人样式 > 业务 > 通用 > 客服排序；同级保留原顺序。 */
export function rankEmails(emails: string[]): string[] {
  const seen = new Set<string>();
  const list = emails.map((e) => normalizeEmail(e)).filter((e) => e && !malformedEmail(e) && !excludedMailboxReason(e) && !seen.has(e) && seen.add(e));
  return list.map((e, i) => ({ e, i })).sort((a, b) => RANK[emailPurpose(a.e).purpose] - RANK[emailPurpose(b.e).purpose] || a.i - b.i).map((x) => x.e);
}

/** 新邮箱是不是比现在的更好（更好才换收件邮箱） */
export function betterEmail(candidate: string, current: string) {
  if (!candidate || malformedEmail(candidate) || excludedMailboxReason(candidate)) return false;
  if (!current) return true;
  return RANK[emailPurpose(candidate).purpose] < RANK[emailPurpose(current).purpose];
}

export const EMAIL_KIND_LABEL: Record<EmailKind, string> = { personal: "个人邮箱", department: "部门邮箱", generic: "公共邮箱" };

/** 待确认页/看板的短标签，与 EMAIL_KIND_LABEL 同一口径，只是短一点 */
export const EMAIL_KIND_BADGE: Record<EmailKind, string> = { personal: "个人", department: "部门", generic: "公共" };
