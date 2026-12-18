import { sendGuard } from "./mail-mode";
export { sendGuard } from "./mail-mode";
import { hasDeliveryAttempt } from "./email-queries";
import dns from "node:dns/promises";
import { holdDeliveryProblem, smtpProblemReason } from "./email-resolution";
import { isDeliveryProblem, deliveryProblemPatch } from "./email-workflow";
import { deliveryGapMs } from "./mail-pacing";
import { FOLLOWUP_DISABLED, isAutomaticFollowUp } from "@/lib/followup";
import { checkOutreachSignature, type SignatureImage } from "@/lib/outreach-signature";
import { checkStoredRecipient } from "./recipient-check";
import { mailboxLimit } from "./mail-safety";
import { checkMailboxHealth } from "./autopilot/mailbox-pool";
import { schema } from "@/lib/db";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { scopedEmails, scopedImapAccounts, scopedSmtpAccounts, scopedSuppressed, tenant } from "@/lib/tenancy";
import { applyBounces, detectBounce, type BounceResult } from "@/lib/bounce";
import { markContactedOnSend } from "@/lib/customers";
import { applyReplies, isAutoReply, replySender } from "@/lib/inbox";
import { linkedReplyOutbound, threadMessageIds } from "./reply-attribution";
import { classifyReply, type ReplyIntent } from "@/lib/intent";
import { connectImap, describeImapFailure, imapClientConfig } from "@/lib/imap";
import { resolveUserTimezone, startOfZonedDay } from "@/lib/autopilot/send-time";
import { autoSendBlock, mandatoryStoredBlock } from "@/lib/send-gate";
import { tsParam } from "@/lib/sql-time";
export { tsParam };
import { outboundBody } from "@/lib/write-email";
import { openSecret } from "@/lib/secret-box";
import { parseCompanyIds, resolveCampaignBrand } from "@/lib/company-bind";
import { MAIL_IMAGE_PROMPT, readImages, visionStatus } from "@/lib/vision";

export type SmtpRow = typeof schema.smtpAccounts.$inferSelect;
export type ImapRow = typeof schema.imapAccounts.$inferSelect;

/** 邮箱授权码：优先用页面填写、加密存库的；没有再看旧的环境变量名。 */
export function secretOf(box: { secretEnc?: string | null; secretEnv?: string | null }) {
  const sealed = box.secretEnc ? openSecret(box.secretEnc) : "";
  if (sealed) return sealed;
  const envName = box.secretEnv || "";
  if (!/^[A-Z][A-Z0-9_]{1,79}$/.test(envName)) return "";
  return process.env[envName] || "";
}

/**
 * 本机 DNS 被代理工具接管（fake-ip）时，c-ares 直查会把 smtp 主机解析成 198.18.x.x 这类假地址，
 * 而 nodemailer 10 解析主机名走的是 dns.resolve*，于是每次都在建连阶段 Connection timeout，
 * 一封都发不出去 —— 但用系统解析器 dns.lookup 拿到的是真实 IP。
 *
 * 所以这里先用 dns.lookup 取真实地址，再以 IP 建连、用域名做 SNI 和证书校验。
 * lookup 失败（离线 / 只有代理能出网）就维持原样按主机名连，不改变原有行为。
 */
async function smtpConnectTarget(host: string): Promise<{ host?: string; servername?: string }> {
  if (!host || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return {};
  try {
    const { address } = await dns.lookup(host, { family: 4 });
    if (!address || address === host) return {};
    return { host: address, servername: host };
  } catch {
    return {};
  }
}

export async function smtpTransport(row: SmtpRow) {
  const pass = secretOf(row);
  if (!pass) throw Object.assign(new Error(`邮箱 ${row.email} 缺授权码：请在「公司管理 → 邮箱配置 → 发件（SMTP）账号」里填写`), { status: 400 });
  const { default: nodemailer } = await import("nodemailer");
  const target = await smtpConnectTarget(row.host);
  return nodemailer.createTransport({
    host: target.host ?? row.host,
    port: row.port,
    secure: row.port === 465,
    requireTLS: row.port !== 465,
    ...(target.servername ? { tls: { servername: target.servername } } : {}),
    auth: { user: row.user, pass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

export async function getSmtp(userId: string, id: string) {
  if (!id) return undefined;
  return scopedSmtpAccounts(userId).get(id);
}

export async function isSuppressed(userId: string, email: string) {
  if (!email) return false;
  return (await scopedSuppressed(userId).count(eq(schema.suppressed.email, email.toLowerCase()))) > 0;
}

/** 已发送的按 sendingAt 计，旧数据没有 sendingAt 时退回 createdAt。 */
export function sentAtFrom(dayStart: Date): SQL {
  return sql`coalesce(${schema.emails.sendingAt}, ${schema.emails.createdAt}) >= ${tsParam(dayStart)}`;
}

export function sentAtBetween(start: Date, end: Date): SQL {
  return sql`coalesce(${schema.emails.sendingAt}, ${schema.emails.createdAt}) >= ${tsParam(start)} and coalesce(${schema.emails.sendingAt}, ${schema.emails.createdAt}) < ${tsParam(end)}`;
}

type Outbound = {
  from: string; to: string; subject: string; text: string; messageId: string;
  html?: string;
  attachments?: (SignatureImage & { cid: string })[];
};

function inlineSignature(text: string, image: SignatureImage, id: string) {
  const cid = `signature-${id}@sohogpt`;
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return {
    html: `<div>${escaped.replace(/\r?\n/g, "<br>")}<br><img src="cid:${cid}" alt="Signature" style="max-width:100%;height:auto"></div>`,
    attachments: [{ ...image, cid }],
  };
}
type OpenTransport = { sendMail: (message: Outbound) => Promise<{ accepted?: unknown[]; messageId?: string }>; close: () => void };

export const smtpDelivery = {
  /** 认领前打开连接，授权码缺失时邮件保持原状态。 */
  async open(box: SmtpRow): Promise<OpenTransport> {
    return smtpTransport(box);
  },
};



export async function sendEmailNow(userId: string, emailId: string) {
  const guard = sendGuard();
  const mails = scopedEmails(userId);
  const m = await mails.get(emailId);
  if (!m) throw Object.assign(new Error("邮件不存在"), { status: 404 });
  if (m.deletedAt || isDeliveryProblem(m)) throw Object.assign(new Error("问题邮件请先核对，不能直接发送"), { status: 409 });
  if (!["queued", "draft", "blocked"].includes(m.status)) {
    throw Object.assign(new Error("该邮件状态不可发送"), { status: 400 });
  }
  // 0111：自动跟进仍关闭；人工在「跟进」页签点过排队的跟进信（manualApprovedAt）才继续发送。
  if (isAutomaticFollowUp(m) && !m.manualApprovedAt) {
    await mails.updateWhere(and(eq(schema.emails.id, m.id), inArray(schema.emails.status, ["queued", "draft", "blocked"]))!,
      { status: "draft", scheduledAt: null, error: FOLLOWUP_DISABLED });
    throw Object.assign(new Error(FOLLOWUP_DISABLED), { status: 409 });
  }
  if (guard.mode === "off") {
    await mails.updateWhere(
      and(eq(schema.emails.id, m.id), inArray(schema.emails.status, ["queued", "draft", "blocked"]))!,
      { status: "draft", scheduledAt: null, error: "测试环境已关闭发信（MAIL_SEND_MODE=off）" },
    );
    throw Object.assign(new Error("测试环境已关闭发信"), { status: 403 });
  }
  const box = await getSmtp(userId, m.smtpId);
  if (!box) { await holdDeliveryProblem(userId, m.id, "blocked", "未选择发信邮箱，请选择邮箱后再核对重排"); throw Object.assign(new Error("未选择发信邮箱"), { status: 400 }); }
  if (await isSuppressed(userId, m.to)) { await holdDeliveryProblem(userId, m.id, "blocked", "该地址已加入禁止联系名单"); throw Object.assign(new Error("该地址已加入禁止联系名单"), { status: 400 }); }
  if (m.to.endsWith(".example")) { await holdDeliveryProblem(userId, m.id, "blocked", "演示邮箱不能发送"); throw Object.assign(new Error("演示邮箱不能发送"), { status: 400 }); }
  const t = tenant(userId);
  // Show a structural brand mismatch before any address lookup. The later full send gate still rechecks all conditions.
  const selectedCampaign = m.origin === "autopilot" && m.campaignId && !m.manualApprovedAt ? await t.campaigns.get(m.campaignId) : null;
  const campaignBinding = selectedCampaign ? await resolveCampaignBrand(t, selectedCampaign) : null;
  const wrongBrand = campaignBinding && (!campaignBinding.company ? campaignBinding.reason
    : campaignBinding.company.id !== m.companyId ? "草稿与任务品牌不一致，请重新核对" : null);
  const blocked = box.paused ? "发件邮箱已停用，请人工核对" : wrongBrand ||
    (await checkStoredRecipient(t, m)) || (m.recipientRisk && !m.recipientRiskApproved ? "收件邮箱有风险，请人工确认" : null) ||
    await autoSendBlock(userId, m) || (await checkOutreachSignature(t, m)).error;
  if (blocked) {
    await holdDeliveryProblem(userId, m.id, "blocked", blocked);
    throw Object.assign(new Error(blocked), { status: 422 });
  }

  const me = await tenant(userId).me();
  const zone = resolveUserTimezone(me?.timezone);
  const now = new Date();
  const dayStart = startOfZonedDay(now, zone);
  const sentToday = await mails.count(
    and(
      eq(schema.emails.smtpId, box.id),
      hasDeliveryAttempt(),
      sentAtFrom(dayStart),
    ),
  );
  if (sentToday >= mailboxLimit(box, now, zone).effectiveLimit) {
    throw Object.assign(new Error("该邮箱今日发送上限已达到"), { status: 429 });
  }

  // 先建连接（授权码缺失等错误在认领前抛出，邮件保持原状态，不会卡在 sending）
  let transport: OpenTransport;
  try { transport = await smtpDelivery.open(box); }
  catch (error) {
    const reason = /缺授权码/.test((error as Error).message || "") ? "发件邮箱缺授权码，请在邮箱配置中补全" : "无法打开发件邮箱连接，请检查邮箱配置后处理";
    await holdDeliveryProblem(userId, m.id, "blocked", reason);
    throw Object.assign(new Error(reason), { status: 400 });
  }
  // 锁住发信邮箱后再数当日已占用名额并认领。PGlite 单连接下事务串行，Postgres 下 FOR UPDATE 挡住并发认领。
  const claim = await claimSendingUnderCap(userId, m, box.id, zone);
  if (typeof claim === "object" && "error" in claim) {
    transport.close();
    throw Object.assign(new Error(claim.error), { status: 422 });
  }
  if (typeof claim === "string") {
    transport.close();
    if (claim === "paused") {
      await mails.updateWhere(and(eq(schema.emails.id, m.id), inArray(schema.emails.status, ["draft", "queued", "blocked"]))!,
        { status: "draft", scheduledAt: null, error: "发件邮箱已停用" });
      throw Object.assign(new Error("发件邮箱已停用"), { status: 403 });
    }
    if (claim === "duplicate") {
      await mails.updateWhere(and(eq(schema.emails.id, m.id), inArray(schema.emails.status, ["draft", "queued", "blocked"]))!, { status: "cancelled", error: "该客户已有发送记录，本稿作废以避免重复发信" });
      throw Object.assign(new Error("该客户已发送或发送结果待核对，不再重复发送"), { status: 409 });
    }
    if (claim === "paced") throw Object.assign(new Error("等待同邮箱发送间隔"), { status: 425 });
    if (claim === "capped") throw Object.assign(new Error("该邮箱今日发送上限已达到"), { status: 429 });
    throw Object.assign(new Error("该邮件正在发送或已发送"), { status: 409 });
  }
  try {
    const text = outboundBody(m.text);
    const info = await transport.sendMail({
      from: box.email,
      to: guard.mode === "redirect" ? guard.to : m.to,
      subject: guard.mode === "redirect" ? `[测试 → ${m.to}] ${m.subject}` : m.subject,
      text,
      ...(claim.image ? inlineSignature(text, claim.image, m.id) : {}),
      messageId: `<${m.id}@${box.email.split("@")[1]}>`,
    });
    if (!info.accepted?.length) throw new Error("收件人被拒绝");
    await mails.update(m.id, { status: "sent", messageId: info.messageId || "", error: "" });
    await markContactedOnSend(userId, m.to, {
      emailId: m.id,
      managed: m.origin === "autopilot" || m.origin === "scheduled",
      companyId: (m as { companyId?: string }).companyId || "",
    }).catch(() => []);
    return { ok: true, messageId: info.messageId };
  } catch (e) {
    // 不自动重试，避免重复投递
    await holdDeliveryProblem(userId, m.id, "unknown", smtpProblemReason(e));
    throw Object.assign(new Error(`SMTP 发送失败：${smtpProblemReason(e)}`), { status: 502 });
  } finally {
    transport.close();
  }
}

/**
 * 在同一事务里锁住发信邮箱、重算当日占用、再把这封信改成 sending。
 * 占用已满时不改状态。另一边已经认领时返回 lost。
 */
async function claimSendingUnderCap(userId: string, expected: typeof schema.emails.$inferSelect, smtpId: string, zone: string) {
  return tenant(userId).atomic(async (s, tx): Promise<{ image?: SignatureImage } | { error: string } | "capped" | "lost" | "paused" | "paced" | "duplicate"> => {
    await tx.execute(
      sql`select ${schema.smtpAccounts.id} from ${schema.smtpAccounts} where ${schema.smtpAccounts.id} = ${smtpId} and ${schema.smtpAccounts.userId} = ${userId} for update`,
    );
    const box = await s.smtpAccounts.get(smtpId);
    if (!box || box.paused) return "paused";
    const mail = await s.emails.get(expected.id);
    if (!mail || mail.deletedAt || isDeliveryProblem(mail) || mail.status !== expected.status || mail.smtpId !== expected.smtpId || mail.companyId !== expected.companyId ||
      mail.to !== expected.to || mail.subject !== expected.subject || mail.text !== expected.text ||
      mail.signatureText !== expected.signatureText || mail.signatureImageId !== expected.signatureImageId ||
      mail.manualApprovedAt?.getTime() !== expected.manualApprovedAt?.getTime()) return "lost";
    // 同一客户（同品牌 + 同收件地址）已经有信在发或在途时，这封就别再发：
    // 生成阶段已经拦过一次重复，这里防的是两封信同时走到最后一道检查的竞态。
    // 只对「绑了品牌、且不是跟进信」的首封生效：没有品牌的临时邮件不参与，跟进信本来就是发给同一个人。
    if (mail.companyId && !mail.followUpN && !mail.parentId) {
      // 不同邮箱也共用品牌行锁；防止同客户的两封信同时通过最后一道检查。
      await tx.execute(sql`select id from companies where id=${mail.companyId} and user_id=${userId} for update`);
      const previous = await s.emails.count(and(eq(schema.emails.companyId, mail.companyId), eq(sql`lower(${schema.emails.to})`, mail.to.toLowerCase()), hasDeliveryAttempt(), sql`${schema.emails.id} <> ${mail.id}`));
      if (previous) return "duplicate";
    }
    const now = new Date();
    if (box.nextDeliveryAt && box.nextDeliveryAt > now) return "paced";
    const dayStart = startOfZonedDay(now, zone);
    const limit = mailboxLimit(box, now, zone).effectiveLimit;
    const sentToday = await s.emails.count(
      and(
        eq(schema.emails.smtpId, smtpId),
        hasDeliveryAttempt(),
        sentAtFrom(dayStart),
      ),
    );
    if (sentToday >= limit) return "capped";
    if (mail.companyId) {
      await tx.execute(sql`select id from companies where id=${mail.companyId} and user_id=${userId} for share`);
    }
    const signature = await checkOutreachSignature(s, mail);
    const mandatory = await mandatoryStoredBlock(s, mail);
    if (mandatory) return { error: mandatory };
    const unchanged = and(eq(schema.emails.id, mail.id), eq(schema.emails.status, mail.status),
      eq(schema.emails.text, mail.text), eq(schema.emails.subject, mail.subject), eq(schema.emails.signatureImageId, mail.signatureImageId))!;
    if (signature.error) {
      await s.emails.updateWhere(unchanged, deliveryProblemPatch(mail, "blocked", signature.error));
      return { error: signature.error };
    }
    const claimed = await s.emails.updateWhere(
      unchanged,
      { status: "sending", sendingAt: new Date() },
    );
    // 与排队共用 2–15 分钟间隔；保存到数据库，普通轮询和重启不重抽。
    if (claimed) await s.smtpAccounts.update(smtpId, { nextDeliveryAt: new Date(now.getTime() + deliveryGapMs()) });
    return claimed ? { image: signature.image } : "lost";
  });
}

export type ImapFetched = {
  receivedAt?: Date;
  uid: number;
  from: string;
  subject: string;
  text: string;
  bounce: BounceResult | null;
  auto: boolean;
  replyFrom: string | null;
  threadIds?: string[];
  /**
   * 邮件里值得识别的图片（data URL）。
   *
   * 这里只负责**收集**，真正的视觉调用推迟到 IMAP 断连之后：
   * 一次识别要十几秒，攥着 IMAP 连接等它，服务器多半会先把连接踢掉。
   */
  images?: string[];
};

/** 一封邮件最多识别几张图 / 单张多大 / 一轮总共多大 */
const MAIL_IMAGES_MAX = 3;
const MAIL_IMAGE_MIN_BYTES = 8_000;
const MAIL_IMAGE_MAX_BYTES = 3_000_000;
const MAIL_IMAGES_TOTAL_BYTES = 6_000_000;

/**
 * 从 mailparser 的 attachments 里挑出「客户真的想让你看」的那几张。
 *
 * 排除逻辑比包含逻辑重要：签名档 logo、跟踪像素、社交图标全是 image/*，
 * 送上去不但烧额度，模型还会煞有介事地把 logo 上的字写成「客户提供了品牌信息」。
 * 所以：格式白名单 + 体积下限（小图几乎都是装饰），内嵌（cid）图要求更大才认。
 */
export function pickMailImages(attachments: { filename?: string; contentType?: string; size?: number; content?: Buffer; related?: boolean }[]): string[] {
  const out: string[] = [];
  let total = 0;
  for (const att of Array.isArray(attachments) ? attachments : []) {
    const mime = String(att.contentType ?? "").toLowerCase();
    if (!/^image\/(png|jpe?g|webp)$/.test(mime)) continue;
    const bytes = att.content;
    if (!bytes?.length) continue;
    const min = att.related ? 100_000 : MAIL_IMAGE_MIN_BYTES;
    if (bytes.length < min || bytes.length > MAIL_IMAGE_MAX_BYTES) continue;
    if (total + bytes.length > MAIL_IMAGES_TOTAL_BYTES) break;
    if (out.length >= MAIL_IMAGES_MAX) break;
    total += bytes.length;
    out.push(`data:${mime};base64,${bytes.toString("base64")}`);
  }
  return out;
}

/**
 * 把图片读出来的内容接在正文后面。
 *
 * 失败不抛错、也不丢正文：改动只是「多了一段带来源标注的补充」，
 * 或者「一段说明这次没认出图」—— 让后面的意图分类知道它没看过图，而不是当作没有图。
 */
async function attachImageText(text: string, images: string[]): Promise<string> {
  if (!visionStatus().available) return `${text}\n\n（附件里有 ${images.length} 张图片，视觉模型今日额度已用完，未识别）`;
  const seen = await readImages(images, MAIL_IMAGE_PROMPT, { maxTokens: 1200 });
  if (!seen.ok) return `${text}\n\n（附件里有 ${images.length} 张图片，未识别：${seen.message}）`;
  return `${text}\n\n【附件图片内容（${seen.label} 识别，共 ${images.length} 张）】\n${seen.text}`;
}

/** 测试替换成内存收件。生产为 null，走真实 IMAP。 */
export const imapInbox: {
  read: ((box: ImapRow, pass: string) => Promise<{ messages: ImapFetched[]; maxUid: number }>) | null;
} = { read: null };

function isUniqueViolation(e: unknown) {
  const err = e as { code?: string; cause?: { code?: string }; message?: string };
  const code = err.code || err.cause?.code;
  return code === "23505" || /duplicate key|unique constraint/i.test(err.message || "");
}

export async function syncInbox(userId: string, imapId: string) {
  const box = await scopedImapAccounts(userId).get(imapId);
  const mails = scopedEmails(userId);
  const bounces: BounceResult[] = [];
  if (!box) throw Object.assign(new Error("收信邮箱不存在"), { status: 404 });
  const pass = secretOf(box);
  if (!pass) throw Object.assign(new Error(`收信邮箱 ${box.email} 缺授权码：请在「公司管理 → 邮箱配置 → 收件（IMAP）账号」里填写`), { status: 400 });

  const { ImapFlow } = await import("imapflow");
  const { simpleParser } = await import("mailparser");
  const own = [box.email, box.user];
  const client = new ImapFlow(imapClientConfig({ host: box.host, port: box.port, user: box.user, pass }));
  const replies: { from: string; subject: string; text: string; emailId: string; intent: ReplyIntent; detail: string }[] = [];

  let added = 0;
  let maxUid = box.lastUid ?? 0;
  const pending: ImapFetched[] = [];

  const storeIncoming = async (msg: ImapFetched) => {
    const key = `${box.id}:${msg.uid}`;
    const existing = await mails.find(eq(schema.emails.messageId, key));
    if (existing && (existing.replyProcessedAt || msg.bounce)) return false;
    const intent = msg.bounce
      ? null
      : msg.auto
        ? { intent: "自动回复" as const, detail: "自动回复" }
        : msg.replyFrom
          ? await classifyReply(msg.subject, msg.text)
          : null;
    const id = existing?.id ?? crypto.randomUUID();
    // A previous attempt may have inserted the message but failed before applying its reply.
    if (existing) {
      if (intent && (msg.replyFrom || msg.from)) {
        replies.push({ from: msg.replyFrom || msg.from, subject: msg.subject, text: msg.text, emailId: id, intent: intent.intent, detail: intent.detail });
      }
      return false;
    }
    try {
      await tenant(userId).atomic(async (s, tx) => {
        // Count the received DSN once (IMAP UID), against an identifiable sending mailbox only.
        let bounceBox = "";
        let companyId = "";
        let replyParentId = "";
        if (msg.replyFrom && !msg.bounce && !msg.auto && msg.threadIds?.length) {
          const mailboxes = await s.smtpAccounts.list();
          const inboundAddresses = new Set(own.map((v) => v.trim().toLowerCase()));
          const linked = linkedReplyOutbound({
            sender: msg.replyFrom,
            receivedAt: msg.receivedAt ?? new Date(),
            accountIds: mailboxes.filter((smtp) => inboundAddresses.has(smtp.email.trim().toLowerCase())).map((smtp) => smtp.id),
            companyIds: parseCompanyIds(box.companyIds),
            ids: msg.threadIds,
          }, (await s.emails.list({
            where: and(eq(schema.emails.status, "sent"),
              inArray(schema.emails.messageId, msg.threadIds.flatMap((id) => [id, "<" + id + ">"])))!,
          })).map((outbound) => ({ ...outbound, sentAt: outbound.sendingAt ?? outbound.createdAt })));
          if (linked) {
            companyId = linked.companyId;
            const first = linked.parentId ? await s.emails.get(linked.parentId) : undefined;
            replyParentId = first?.status === "sent" && !first.from && first.companyId === linked.companyId &&
              first.smtpId === linked.smtpId && first.to.trim().toLowerCase() === linked.to.trim().toLowerCase()
              ? first.id : linked.id;
          }
        }
        if (msg.bounce) {
          const sent = await s.emails.list({ where: and(inArray(schema.emails.to, msg.bounce.recipients),
            hasDeliveryAttempt())! });
          const companyIds = [...new Set(sent.map((mail) => mail.companyId).filter(Boolean))];
          if (companyIds.length === 1) companyId = companyIds[0]!;
          const ids = [...new Set(sent.map((m) => m.smtpId).filter(Boolean))];
          const matched = (await s.smtpAccounts.list()).filter((smtp) =>
            ids.includes(smtp.id) && smtp.email.toLowerCase() === box.email.toLowerCase());
          bounceBox = matched.length === 1 ? matched[0]!.id : ids.length === 1 ? ids[0]! : "";
          if (bounceBox) await tx.execute(sql`select id from smtp_accounts where id = ${bounceBox} and user_id = ${userId} for update`);
        }
        if (!companyId && (msg.replyFrom || msg.from)) {
          const address = (msg.replyFrom || msg.from).toLowerCase();
          const sent = await s.emails.list({ where: and(eq(sql`lower(${schema.emails.to})`, address), hasDeliveryAttempt())! });
          const companyIds = [...new Set(sent.map((mail) => mail.companyId).filter(Boolean))];
          if (companyIds.length === 1) companyId = companyIds[0]!;
        }
        if (!companyId) {
          const matchingBoxes = (await s.smtpAccounts.list()).filter((smtp) => smtp.email.toLowerCase() === box.email.toLowerCase());
          const bound = [...new Set([...matchingBoxes.flatMap((smtp) => parseCompanyIds(smtp.companyIds)), ...parseCompanyIds(box.companyIds)])];
          if (bound.length === 1) companyId = bound[0]!;
          else {
            const companies = await s.companies.list();
            if (companies.length === 1) companyId = companies[0]!.id;
          }
        }
        await s.emails.insert({
          id, smtpId: bounceBox, companyId, to: box.email, subject: msg.subject, text: msg.text, status: "received",
          from: msg.from, messageId: key, parentId: replyParentId, createdAt: msg.receivedAt ?? new Date(),
          bouncedAt: bounceBox ? msg.receivedAt ?? new Date() : null,
        });
        if (bounceBox) await checkMailboxHealth(s, bounceBox);
      });
    } catch (e) {
      if (isUniqueViolation(e)) return false;
      throw e;
    }
    if (msg.bounce) bounces.push(msg.bounce);
    if (intent && (msg.replyFrom || msg.from)) {
      replies.push({ from: msg.replyFrom || msg.from, subject: msg.subject, text: msg.text, emailId: id, intent: intent.intent, detail: intent.detail });
    }
    return true;
  };

  try {
    const finish = async () => {
      const applied = bounces.length ? await applyBounces(userId, bounces) : [];
      const replied = replies.length ? await applyReplies(userId, replies) : [];
      // Advance the UID and success timestamp only after applying the received outcomes.
      await scopedImapAccounts(userId).update(box.id, { lastUid: maxUid, lastSyncedAt: new Date() });
      return { added, bounced: applied.map((a) => a.address), replied: replied.map((r) => r.email) };
    };
    if (imapInbox.read) {
      const fetched = await imapInbox.read(box, pass);
      if (fetched.maxUid > maxUid) maxUid = fetched.maxUid;
      for (const msg of fetched.messages) {
        if (await storeIncoming(msg)) added++;
      }
      return await finish();
    }
    await connectImap(client, box.host, box.port);
    const lock = await client.getMailboxLock("INBOX");
    try {
      const total = client.mailbox && typeof client.mailbox === "object" ? client.mailbox.exists : 0;
      if (total > 0) {
        const incremental = (box.lastUid ?? 0) > 0;
        const range = incremental ? `${box.lastUid + 1}:*` : `${Math.max(1, total - 29)}:*`;
        const fetchOpts = incremental ? { uid: true as const } : undefined;
        let cursor;
        try {
          cursor = client.fetch(range, { uid: true, envelope: true, size: true, internalDate: true }, fetchOpts);
        } catch (e) {
          const message = (e as Error).message || "";
          if (!/nothing to fetch|no messages|invalid sequence|does not exist/i.test(message)) throw e;
          cursor = null;
        }
        // imapflow 不允许在 fetch 迭代里再发命令（会报 Connection not available）：先收齐信封，迭代结束后再逐封取正文。
        type Envelope = { subject?: string; inReplyTo?: string; from?: { address?: string; name?: string }[] };
        const listed: { uid: number; size: number; receivedAt?: Date; envelope?: Envelope }[] = [];
        if (cursor) for await (const msg of cursor) {
          if (msg.uid > maxUid) maxUid = msg.uid;
          listed.push({ uid: msg.uid, size: msg.size ?? 0, receivedAt: msg.internalDate ? new Date(msg.internalDate) : undefined, envelope: msg.envelope as Envelope | undefined });
        }
        for (const msg of listed) {
          const key = `${box.id}:${msg.uid}`;
          // 去重键按租户隔离（原实现跨租户查 message_id）
          const existing = await mails.find(eq(schema.emails.messageId, key));
          if (existing && (existing.replyProcessedAt || existing.bouncedAt)) continue;

          let text = "正文超过 1MB，未下载";
          let images: string[] = [];
          let fromAddr = (msg.envelope?.from?.[0]?.address ?? "").toLowerCase();
          const subject = msg.envelope?.subject || "(无主题)";
          const envelopeMail = {
            subject: msg.envelope?.subject || "",
            from: { value: (msg.envelope?.from ?? []).map((a) => ({ address: a.address || "", name: a.name })) },
            text: "",
          };
          let bounce = detectBounce(envelopeMail, own);
          let replyFrom: string | null = null;
          let threadIds = threadMessageIds(msg.envelope?.inReplyTo, undefined);
          let auto = isAutoReply(envelopeMail);
          if (msg.size <= 1000000) {
            const full = await client.fetchOne(String(msg.uid), { source: true }, { uid: true });
            if (full && "source" in full && full.source) {
              const parsed = await simpleParser(full.source, { skipHtmlToText: true });
              text = (parsed.text || "（仅 HTML 正文）").slice(0, 50000);
              images = pickMailImages(parsed.attachments ?? []);
              fromAddr = (parsed.from?.value?.[0]?.address ?? fromAddr).toLowerCase();
              bounce = detectBounce(parsed, own);
              auto = isAutoReply(parsed);
              replyFrom = replySender(parsed, own);
              threadIds = threadMessageIds(parsed.inReplyTo || msg.envelope?.inReplyTo, parsed.references);
            }
          } else {
            replyFrom = replySender(envelopeMail, own);
          }
          pending.push({ uid: msg.uid, receivedAt: msg.receivedAt, from: fromAddr, subject, text, bounce, auto, replyFrom, images, threadIds });
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
    // 断开 IMAP 后再分类回复意图（要调模型，连着服务器等太久会被踢）
    // 图片识别同样放在断连之后：一次十几秒，攥着连接等它多半被服务器先踢掉
    for (const item of pending) {
      if (item.images?.length) item.text = await attachImageText(item.text, item.images);
      if (await storeIncoming(item)) added++;
    }
    return await finish();
  } catch (e) {
    try {
      client.close();
    } catch {
      /* noop */
    }
    const message = describeImapFailure(box.host, box.port, e);
    const code = (e as { code?: string }).code;
    const status = code === "AUTHENTICATIONFAILED" || (e as { authenticationFailed?: boolean }).authenticationFailed ? 400 : 502;
    throw Object.assign(new Error(message), { status });
  }
}
