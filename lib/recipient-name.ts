/**
 * 0130：这个人名和这个收件箱，是不是同一个人。
 *
 * 称呼核对示例：待确认草稿里 `tmeadow@client014.test` 写成「Hi Ashley」，
 * 客户档案 contactName 是 Ashley Cloud；`jdoe@client046.test` 写成「Hi Brian」，档案是 Brian Frost。
 * 两条客户的采集证据都显示，姓名和邮箱来自**两个互不相干的来源**：
 *   - 领英（people_lookup）给了「这家公司的老板/采购」——只证明这个人属于这家公司，没给任何邮箱；
 *   - 官网/名录（content / ai_research）给了「这家公司的一个邮箱」——完全不说明主人是谁。
 *
 * 0109 的规则写得很清楚：「写信使用的联系人姓名只保留当前地址对应的姓名……
 * 公司背调里的其他姓名不自动配给新个人邮箱；没有对应姓名时统一用团队称呼」。
 * 但实现里没有任何一处比对过「姓名 ↔ 信箱本地部分」——
 * `write-email.ts` 直接取 `research.contacts` 里第一个有名字的人，
 * `people.ts` 直接取 `lead.contactName`，于是 ① 的名字被贴在 ② 的信箱上。
 *
 * 这里只做一件很窄的事：信箱本地部分（去 +标签、去数字、按 . _ - 拆词）里能不能找到
 * 姓、名，或者「名首字母 + 姓」。找不到就判 mismatch，调用方退回团队称呼。
 * 判断不了的情况（没有姓名、公共/部门信箱、非拉丁字母）返回 unknown，保持原行为，不误伤。
 *
 * 发错人名的代价远大于少叫一个名：收到「Hi Ashley」的 T. Meadow 一眼就知道是群发错人。
 */

import { sharedMailbox } from "./email-kind";

export type NameMailboxVerdict = "match" | "mismatch" | "unknown";

/** 称谓与后缀，不算名字成分 */
const TITLE = /^(?:mr|mrs|ms|miss|dr|prof|sir|madam|mx|jr|sr|ii|iii|iv)$/;
/** 阿拉伯/荷兰语等的父名、介词成分，greeting.ts 里同样不当成名 */
const PARTICLE = /^(?:al|el|bin|ibn|bint|abu|abd|abdul|abdoul|van|von|der|den|de|del|della|da|di|du|la|le|dos|das|san|st)$/;

/**
 * 姓名里出现这些词，说明它其实是公司名或部门名，不是人。
 * 示例：`sampleuser@gmail.com` 的 contactName 是「SUMMIT ANIMAL HOSPITAL」，
 * `sampleuser@gmail.com` 的是「Purchasing Department」——
 * 这两条也算「不是这个信箱的主人」，只是错得更明显。
 */
const COMPANY_WORD =
  /\b(?:pets?|suppl(?:y|ies|ier)|stores?|shops?|shoppe|feeds?|farms?|markets?|mart|hospitals?|clinics?|vets?|veterinary|grooming|kennels?|ranch|academy|outlets?|boutique|salon|spa|inc|llc|ltd|co|corp|corporation|company|group|holdings?|enterprises?|distributors?|distribution|wholesale|imports?|exports?|trading|traders?|industries|products?|brands?|centres?|centers?|services?|solutions?|international|department|departments|purchasing|procurement|buying|sourcing|management|team|office)\b/i;

/** 说明这个 contactName 根本不是人名（公司名 / 部门名 / 职位）。 */
export function companyishName(name: string): boolean {
  const value = String(name ?? "").trim();
  if (!value) return false;
  return COMPANY_WORD.test(value);
}

function nameParts(name: string): string[] {
  return String(name ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // 去掉重音，José → jose
    .toLowerCase()
    .replace(/[^a-z\s.'-]/g, " ")
    .split(/[\s.'-]+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2 && !TITLE.test(p) && !PARTICLE.test(p));
}

/** 编辑距离，只用于「差一个字母」的容错（nick / nicholas） */
function distance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length || !b.length) return Math.max(a.length, b.length);
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** 这一段（拆出来的词，或整个合并串）是不是某个名字成分。 */
function segmentHits(segment: string, token: string): boolean {
  if (segment.length < 3 || token.length < 3) return false;
  if (segment.includes(token)) return true;
  if (segment.startsWith(token) || token.startsWith(segment)) return true;
  const size = Math.min(segment.length, token.length);
  return size >= 3 && distance(segment.slice(0, size), token.slice(0, size)) <= 1;
}

/**
 * `jdoe@client046.test` + 「Brian Frost」 → mismatch
 * `tmeadow@client014.test` + 「Ashley Cloud」 → mismatch
 * `debbie@client102.test` + 「Debbie」 → match
 * `bfielder@client014.test` + 「Brian Fielder」 → match
 */
export function nameMailboxVerdict(email: string, name: string): NameMailboxVerdict {
  const who = String(name ?? "").trim();
  if (!who) return "unknown";
  const address = String(email ?? "").trim().toLowerCase();
  const at = address.lastIndexOf("@");
  const local = (at > 0 ? address.slice(0, at) : address).split("+")[0]!;
  // 本地部分不是拉丁字母（很少见）：判断不了，保持原行为
  if (!/[a-z]/.test(local)) return "unknown";
  // 公共/部门信箱本来就不该点名，交给 sharedMailbox 那条既有规则，这里不插话
  if (sharedMailbox(address)) return "unknown";

  const tokens = nameParts(who);
  if (!tokens.length) return "unknown";

  const segments = local.split(/[._-]+/).filter(Boolean);
  const compact = local.replace(/[^a-z]/g, "");
  const probes = new Set<string>([compact, ...segments, ...segments.map((s) => s.replace(/\d+/g, "")).filter(Boolean)]);

  // 整个信箱名 = 姓名全串（brianfrost@）或倒过来（frostbrian@）
  const joined = tokens.join("");
  if (compact.length >= 6 && (compact === joined || compact === [...tokens].reverse().join(""))) return "match";

  for (const token of tokens) {
    for (const probe of probes) if (probe && segmentHits(probe, token)) return "match";
  }

  // 「名首字母 + 姓」：bfielder@、tmeadow@、flast@
  const first = tokens[0]!;
  const last = tokens.length > 1 ? tokens[tokens.length - 1]! : "";
  if (last.length >= 3) {
    for (const probe of probes) {
      if (probe.length < 2 || probe[0] !== first[0]) continue;
      const rest = probe.slice(1);
      if (rest === last || last.startsWith(rest) || distance(rest, last) <= 1) return "match";
    }
  }

  return "mismatch";
}

/** 能安全写进称呼的姓名；对不上就返回空串（调用方退回团队称呼）。 */
export function greetingNameFor(email: string, name: string): string {
  const who = String(name ?? "").trim();
  if (!who || companyishName(who)) return "";
  return nameMailboxVerdict(email, who) === "match" ? who : "";
}

/**
 * 从背调联系人里挑一个**能和这个信箱对上**的姓名。
 * 以前是 `contacts.find(c => c.name)` —— 随手拿第一个有名字的人，跟他是不是收件人无关。
 */
export function recipientNameFor(email: string, contacts: readonly { name?: string }[]): string {
  for (const contact of contacts) {
    const name = greetingNameFor(email, contact.name ?? "");
    if (name) return name;
  }
  return "";
}

/**
 * 待确认页用：这封信用的人名，跟这个收件箱对不上吗。
 *
 * 两个条件同时成立才标，宁可漏、不可扰：
 *   ① 客户档案里的完整姓名对不上这个地址（本地部分常只含姓，`mdrake@` + Monica Drake 是对得上的）；
 *   ② 信里写的名，首字母在本地部分的任何一段开头都找不到
 *      （`tmeadow@` 写 Ashley → 标；`shannon@` 写 Shannon → 不标，它本来就是 shannon 的信箱，
 *       只是档案把联系人记成了别的同事）。
 * 公共/部门信箱由 namedIntoShared 那条单独标。
 */
export function nameMismatchesMailbox(email: string, greeted: string, contactName = ""): boolean {
  const who = String(contactName ?? "").trim();
  const seen = String(greeted ?? "").trim();
  if (!who || !seen) return false;
  if (nameMailboxVerdict(email, who) !== "mismatch") return false;
  const initial = seen.replace(/[^\p{L}]/gu, "")[0]?.toLowerCase() ?? "";
  if (!initial) return false;
  const local = String(email ?? "").toLowerCase().split("@")[0] ?? "";
  const heads = [local, ...local.split(/[._-]+/)].filter(Boolean);
  return !heads.some((part) => part.startsWith(initial));
}
