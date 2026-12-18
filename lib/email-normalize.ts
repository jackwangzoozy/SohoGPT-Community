import { junkMailboxReason } from "./email-kind";

/**
 * 采集来的邮箱统一过这一道。
 *
 * 线上真实见过的脏数据（2026-11-24）：`%20support@client066.test`。
 * 页面正文 / 平台 JSON 里带着 URL 编码，抽取正则把 `%20support` 当成了用户名收进来；
 * 而校验只要求「没有空格、有一个 @ 和一个点」，于是它一路进了客户库、被排进发信队列。
 * 这类地址照发几乎必退，一封硬退就可能把预热期的发件邮箱逼停（7 天退信率 >3% 自动停用）。
 * 所以脏地址必须在**入口**洗掉，不能指望发信前再兜。
 *
 * 只做「还原 + 去噪」，不改结构：不猜缺失的 @、不补域名、不改用户名。
 * 返回空字符串表示这条不能用。
 */
const SHAPE = /^[^\s@]+@[^\s@]+\.[a-z]{2,24}$/;

export function normalizeEmail(raw: unknown): string {
  let text = typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : "";
  // mailto 链接后面常带 ?subject= / #fragment，邮箱本身不会含这两个字符，直接截掉
  text = text.trim().replace(/^mailto:/i, "");
  text = text.split(/[?#]/)[0]!.trim();
  if (!text) return "";
  // mailto 链接、平台 JSON 里常见 %20 / %40；%2520 这类双编码再解一次就够
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(text); i++) {
    try {
      text = decodeURIComponent(text);
    } catch {
      break;
    }
  }
  text = text
    .replace(/[\u200b-\u200d\ufeff]/g, "") // 零宽字符：从网页复制过来会带
    .replace(/\s+/g, "") // 邮箱里不可能有空白，解码出来的空格直接去掉（"%20support@" → "support@"）
    .replace(/^[<("'\[]+/, "") // 常见包裹符号：<a@boxdemo.test>、"a@boxdemo.test"、(a@boxdemo.test)
    .replace(/[>)"'\].;:,]+$/, "")
    .toLowerCase();
  if (text.length > 254) return "";
  // 解完还留着 % 说明编码本身是坏的，不猜它原本是什么
  if (text.includes("%")) return "";
  return SHAPE.test(text) ? text : "";
}

/** 一批邮箱去噪去重（保持出现顺序，最多 10 条）。 */
export function normalizeEmails(list: unknown[], cap = 10): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const email = normalizeEmail(raw);
    // 结构垃圾（社媒账号名、占位符、短链域名）在入口就丢掉，别让它进候选列表
    if (email && !junkMailboxReason(email)) out.add(email);
    if (out.size >= cap) break;
  }
  return [...out];
}
