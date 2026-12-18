import { deliveryProblemPatch } from "./email-workflow";
import { hasDeliveryAttempt } from "./email-queries";
/**
 * 退信识别（任务 7）。原则：宁可漏判，不要误伤。
 *
 * 判定信号（按可信度）：
 *   1. DSN 报告（multipart/report; message/delivery-status）里 Action: failed 且 Status: 5.x.x → 永久失败
 *   2. 邮件头 X-Failed-Recipients（只有 MTA 会加），且同时具备退信特征（系统发件人或退信标题）
 *   3. 正文兜底：发件人是 MAILER-DAEMON/postmaster 且标题是退信，且正文含“永久失败”特征（550/5.1.1/user unknown…）
 * 一律排除：延迟/将重试/4.x.x 临时失败。
 *
 * 落地时（applyBounces）再加一道闸：只处理“我们确实给它发过信”的地址，且不会抑制自己的邮箱。
 */
import { and, eq, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import { addressesOf, recordCustomerEvent } from "@/lib/customers";
import { tenant } from "@/lib/tenancy";

/** mailparser ParsedMail 的子集，便于测试构造 */
export type BounceInput = {
  subject?: string;
  text?: string;
  from?: { value?: { address?: string; name?: string }[] };
  headers?: Map<string, unknown>;
  attachments?: { contentType?: string; content?: Buffer | string }[];
};

export type BounceSignal = "dsn" | "x-failed-recipients" | "body";
export type BounceResult = { recipients: string[]; reason: string; signal: BounceSignal };

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const DAEMON_ADDR = /^(mailer-daemon|mail-daemon|mailerdaemon|postmaster|mdaemon|bounce[s]?)@/i;
const DAEMON_NAME = /mail delivery (system|subsystem)|mailer-daemon|postmaster|系统退信/i;
const BOUNCE_SUBJECT =
  /undeliver|returned to sender|delivery status notification \(failure\)|mail delivery failed|delivery failure|failure notice|returned mail|message not delivered|address not found|退信|投递失败|无法投递|未能送达|发送失败/i;
const TRANSIENT = /delay|will (be )?retr|temporar|deferred|延迟|稍后重试|warning: message/i;
const HARD_BODY =
  /\b55[0-4]\b|\b5\.\d{1,3}\.\d{1,3}\b|user unknown|unknown user|no such user|does not exist|address not found|mailbox (is )?unavailable|recipient address rejected|invalid recipient|account (has been )?disabled|用户不存在|账户不存在|地址不存在|邮箱不存在/i;

const norm = (a: string) => a.trim().replace(/^<|>$/g, "").toLowerCase();

function headerValue(h: Map<string, unknown> | undefined, name: string): string {
  const v = h?.get(name);
  if (!v) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(String).join(",");
  if (typeof v === "object" && v && "text" in v) return String((v as { text: unknown }).text);
  return String(v);
}

/** 解析 message/delivery-status：返回永久失败的收件人及原因 */
export function parseDsn(raw: string): { recipients: string[]; reason: string } {
  const recipients: string[] = [];
  let reason = "";
  // 每个收件人一个字段块，块之间空行分隔；字段可能折行（续行以空白开头）
  const blocks = raw.replace(/\r\n/g, "\n").replace(/\n[ \t]+/g, " ").split(/\n\s*\n/);
  for (const block of blocks) {
    const fields = new Map<string, string>();
    for (const line of block.split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) fields.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
    }
    const action = (fields.get("action") ?? "").toLowerCase();
    const status = fields.get("status") ?? "";
    const rcpt = fields.get("final-recipient") ?? fields.get("original-recipient") ?? "";
    if (action !== "failed" || !/^5\./.test(status) || !rcpt) continue;
    const addr = rcpt.split(";").pop() ?? "";
    const m = addr.match(EMAIL_RE);
    if (m?.[0]) recipients.push(norm(m[0]));
    reason ||= `${status} ${fields.get("diagnostic-code") ?? ""}`.trim();
  }
  return { recipients: [...new Set(recipients)], reason };
}

/**
 * 判断一封收件是否为“永久失败”的退信；不是或拿不准时返回 null。
 * ownAddresses：自己的发件/收件邮箱，永远不会被当成失败收件人。
 */
export function detectBounce(mail: BounceInput, ownAddresses: string[] = []): BounceResult | null {
  const own = new Set(ownAddresses.map(norm));
  const sender = mail.from?.value?.[0];
  const senderAddr = norm(sender?.address ?? "");
  const subject = mail.subject ?? "";
  const text = mail.text ?? "";
  const fromDaemon = DAEMON_ADDR.test(senderAddr) || DAEMON_NAME.test(sender?.name ?? "");
  const bounceSubject = BOUNCE_SUBJECT.test(subject);
  const clean = (list: string[]) =>
    [...new Set(list.map(norm))].filter((a) => a && !own.has(a) && !DAEMON_ADDR.test(a) && a !== senderAddr);

  // 1) DSN：mailparser 有时把 message/delivery-status 当附件，有时并进正文 text；两处都看。
  //    并进正文的情况要求整封信是 multipart/report 或具备退信特征，防止普通邮件正文伪造 DSN 字段。
  const dsnPart = (mail.attachments ?? []).find((a) => /message\/(global-)?delivery-status/i.test(a.contentType ?? ""));
  const ctype = mail.headers?.get("content-type");
  const isReport =
    typeof ctype === "object" && ctype !== null && "value" in ctype && /multipart\/report/i.test(String((ctype as { value: unknown }).value));
  const dsnInText = /^Final-Recipient:/im.test(text) && /^Action:/im.test(text) && (isReport || fromDaemon || bounceSubject);
  const dsnRaw = dsnPart?.content
    ? typeof dsnPart.content === "string"
      ? dsnPart.content
      : dsnPart.content.toString("utf8")
    : dsnInText
      ? text
      : "";
  if (dsnRaw) {
    const dsn = parseDsn(dsnRaw);
    const recipients = clean(dsn.recipients);
    if (recipients.length) return { recipients, reason: dsn.reason || "DSN: delivery failed", signal: "dsn" };
    // 有 DSN 但没有永久失败（例如只是 delayed）→ 明确不是硬退信
    return null;
  }

  // 临时失败一律放过
  if (TRANSIENT.test(subject)) return null;

  // 2) X-Failed-Recipients（需同时具备退信特征，防止普通邮件伪造该头来让我们误抑制）
  const xfr = headerValue(mail.headers, "x-failed-recipients");
  if (xfr && (fromDaemon || bounceSubject)) {
    const recipients = clean(xfr.match(EMAIL_RE) ?? []);
    const line = text.split("\n").find((l) => HARD_BODY.test(l))?.trim() ?? "";
    if (recipients.length) return { recipients, reason: line.slice(0, 200) || "X-Failed-Recipients", signal: "x-failed-recipients" };
  }

  // 3) 正文兜底：系统发件人 + 退信标题 + 永久失败特征，三者都要有
  if (fromDaemon && bounceSubject && HARD_BODY.test(text) && !TRANSIENT.test(text.slice(0, 2000))) {
    // 只从“含失败特征的行”及其相邻行里取地址，避免把正文里引用的其他地址抓进来
    const lines = text.split("\n");
    const picked: string[] = [];
    let reason = "";
    lines.forEach((l, i) => {
      if (!HARD_BODY.test(l) && !/^\s*<[^>]+@[^>]+>:?\s*$/.test(l)) return;
      reason ||= l.trim();
      for (const near of [lines[i - 1] ?? "", l, lines[i + 1] ?? ""]) picked.push(...(near.match(EMAIL_RE) ?? []));
    });
    const recipients = clean(picked);
    if (recipients.length) return { recipients, reason: reason.slice(0, 200), signal: "body" };
  }
  return null;
}

/**
 * 把识别出的退信落地：
 *   - 只处理我们确实发过信（sent/sending/unknown/queued）的地址
 *   - 加入禁止联系名单
 *   - 该地址 queued/sending 的邮件 → blocked（写退信原因）；sent/unknown 的邮件只补记 error，便于在发件箱看到
 */
export async function applyBounces(userId: string, results: BounceResult[]) {
  const t = tenant(userId);
  const applied: { address: string; reason: string; blocked: number }[] = [];
  const byAddr = new Map<string, string>();
  for (const r of results) for (const a of r.recipients) if (!byAddr.has(a)) byAddr.set(a, r.reason);

  for (const [address, reason] of byAddr) {
    const sentBefore = await t.emails.count(
      and(eq(schema.emails.to, address), sql`(${hasDeliveryAttempt()} or ${schema.emails.status} = 'queued')`),
    );
    if (!sentBefore) continue;
    const note = `退信：${reason || "收件地址无效"}`.slice(0, 200);
    await t.atomic(async (s) => {
      if (!(await s.suppressed.count(eq(schema.suppressed.email, address)))) {
        await s.suppressed.insert({ id: crypto.randomUUID(), email: address, createdAt: new Date() });
      }
      const affected = await s.emails.list({where:and(eq(schema.emails.to,address), sql`(${hasDeliveryAttempt()} or ${schema.emails.status} = 'queued')`)});
      let blocked = 0;
      for (const mail of affected) {
        if (mail.deletedAt) continue;
        await s.emails.update(mail.id, deliveryProblemPatch(mail, "failed", note));
        blocked++;
      }
      const customers = await s.customers.list();
      for (const c of customers) {
        if (!addressesOf(c).emails.includes(address)) continue;
        if (c.stage === "失败" || c.stage === "成交" || c.stage === "报价中") continue;
        await s.customers.update(c.id, { stage: "失败", updatedAt: new Date() });
        await recordCustomerEvent(s, c.id, "stage_changed", { from: c.stage, to: "失败", reason: "bounce", detail: note });
      }
      applied.push({ address, reason: note, blocked });
    });

  }
  return applied;
}
