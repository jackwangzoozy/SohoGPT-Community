/**
 * 免费邮箱判定（gmail / outlook.sa / qq.com …）。
 *
 * 单独一个文件是为了让 lib/search 能用它又不把 db 拉进来：
 * 搜索层是纯 HTTP，一旦 import lib/actors/leads 就会连带加载 PGlite。
 */

const FREE_MAIL_LIST = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "yandex.com", "yandex.ru", "mail.ru",
  "gmx.com", "gmx.de", "web.de", "qq.com", "foxmail.com", "163.com", "126.com", "yeah.net", "sina.com", "sohu.com", "aliyun.com",
]);

/** 各国后缀的免费邮箱：outlook.sa、hotmail.co.uk、yahoo.com.sa 这类（沙特公司常用 outlook.sa） */
const FREE_FAMILY = /^(gmail|googlemail|outlook|hotmail|live|msn|windowslive|yahoo|ymail|rocketmail|icloud|aol|gmx|zoho|zohomail|protonmail|proton|yandex)\.[a-z]{2,3}(\.[a-z]{2})?$/;

export const isFreeMail = (domain: string) => FREE_MAIL_LIST.has(domain) || FREE_FAMILY.test(domain);

export const FREE_MAIL = { has: isFreeMail };
