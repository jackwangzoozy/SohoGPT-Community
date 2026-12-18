import { enqueueEmail } from "@/lib/mail-queue";
import { checkRecipient } from "@/lib/recipient-check";
import { mailboxLimit } from "./mail-safety";
import { resolveCampaignBrand } from "@/lib/company-bind";
import { poolIds } from "@/lib/autopilot/mailbox-pool";
/**
 * 定时模板走确定性管线，不调用自由文本 agent。
 * 同一时间槽的幂等由 scheduler 的 (task_id, slot) 保证。
 */
import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import { secretOf, sentAtBetween, syncInbox } from "@/lib/mail";
import { addressTaken, draftPersonalized } from "@/lib/autopilot/pipeline";
import { countryMatches, jsonStringList, normalizePace, resolveAutonomy } from "@/lib/autopilot/budget";
import { clampThreshold } from "@/lib/lead-score";
import { lookupTimezone, resolveUserTimezone, startOfZonedDay } from "@/lib/autopilot/send-time";
import { collectUnit } from "@/lib/autopilot/collect";
import { crawlMemory } from "@/lib/autopilot/prospect";
import { sameCountry } from "@/lib/markets";
import { providerConfigured } from "@/lib/actors/provider";
import { spendCredits } from "@/lib/billing";
import { greetingName } from "@/lib/greeting";
import { classifyReply, needsReply, type ReplyIntent } from "@/lib/intent";
import { mailboxUsedToday, outreachQueueBlock, plannedSendAt } from "@/lib/send-gate";
import { tenant } from "@/lib/tenancy";

type TaskRow = typeof schema.scheduledTasks.$inferSelect;

const DETERMINISTIC = new Set(["auto-outreach", "daily-inbox", "daily-briefing"]);
/** 每个到期国家一轮最多处理这么多新线索，避免一个国家占满名额。 */
const PER_COUNTRY_CAP = 5;

export const NO_TARGET_COUNTRY_SUMMARY =
  "自动客户开发：还没有目标国家。请在托管任务里选择国家，或先添加带国家的新线索。本次没有按固定钟点执行。";

function sameMarket(a: string, b: string) {
  if (countryMatches(a, b)) return true;
  const za = lookupTimezone(a);
  const zb = lookupTimezone(b);
  return Boolean(za && zb && za === zb);
}

function dedupeCountries(list: string[]) {
  const out: string[] = [];
  for (const raw of list) {
    const name = raw.trim();
    if (!name) continue;
    if (out.some((x) => sameMarket(x, name))) continue;
    out.push(name);
  }
  return out;
}

/**
 * 目标国家：运行中的托管任务，否则最近一次托管任务。
 * 名单为空时，退回带邮箱的新线索上出现过的国家。
 */
export async function listOutreachCountries(userId: string): Promise<string[]> {
  const t = tenant(userId);
  const running = await t.campaigns.list({
    where: eq(schema.campaigns.status, "running"),
    orderBy: desc(schema.campaigns.createdAt),
    limit: 1,
  });
  const fromCampaign = dedupeCountries(jsonStringList(running[0]?.countries));
  if (fromCampaign.length) return fromCampaign;
  const found: string[] = [];
  const pageSize = 200;
  for (let offset = 0; offset < 2000; offset += pageSize) {
    const leads = await t.customers.list({
      where: and(eq(schema.customers.stage, "新线索"), sql`${schema.customers.email} <> ''`),
      limit: pageSize,
      offset,
    });
    found.push(...leads.map((c) => c.country));
    if (leads.length < pageSize) break;
  }
  return dedupeCountries(found);
}

export function isDeterministicPreset(preset: string) {
  return DETERMINISTIC.has(preset);
}

function replySubject(subject: string) {
  const cleaned = subject.trim().replace(/^re:\s*/i, "");
  return cleaned ? `Re: ${cleaned}` : "Re: your note";
}

function suggestReply(intent: ReplyIntent, person: string, subject: string, signature = "") {
  const who = greetingName(person);
  const re = replySubject(subject);
  const sign = signature.trim();
  const close = sign ? `\n\n${sign}` : "";
  if (intent === "询价") {
    return {
      subject: re,
      body: `Hi ${who},\n\nThanks for asking about price. Please confirm the quantity and destination port, and I will reply with a quotation from the specification you sent.${close}`,
    };
  }
  if (intent === "要样品") {
    return {
      subject: re,
      body: `Hi ${who},\n\nHappy to arrange a sample. Please tell me the item, quantity, and the address it should go to.${close}`,
    };
  }
  if (intent === "要目录") {
    return {
      subject: re,
      body: `Hi ${who},\n\nI can send the catalog. Tell me which product line you want highlighted.${close}`,
    };
  }
  return {
    subject: re,
    body: `Hi ${who},\n\nThanks for the reply. I can pick this up from the point you raised.${close}`,
  };
}

async function levelOf(userId: string) {
  const t = tenant(userId);
  const running = (await t.campaigns.list({ where: eq(schema.campaigns.status, "running"), orderBy: desc(schema.campaigns.createdAt), limit: 1 }))[0];
  return {
    campaign: running,
    autonomy: running ? resolveAutonomy(running) : ("draft" as const),
    smtpId: running?.smtpId || "",
    pace: normalizePace(running?.pace),
  };
}

async function pendingLeads(userId: string, country: string | undefined, threshold: number) {
  const t = tenant(userId);
  const pending = [];
  const pageSize = 200;
  for (let offset = 0; offset < 5000; offset += pageSize) {
    const page = await t.customers.list({
      where: and(
        eq(schema.customers.stage, "新线索"),
        sql`${schema.customers.email} <> ''`,
        or(
          isNull(schema.customers.qualified),
          eq(schema.customers.qualified, true),
          and(eq(schema.customers.qualified, false), gte(schema.customers.fitScore, threshold)),
        ),
      ),
      orderBy: asc(schema.customers.updatedAt),
      limit: pageSize,
      offset,
    });
    const market = country ? page.filter((c) => sameMarket(c.country, country)) : page;
    for (const lead of market) {
      if (await addressTaken(userId, lead.email)) continue;
      pending.push(lead);
    }
    if (page.length < pageSize) break;
  }
  return pending;
}

async function collectOutreachLeads(
  userId: string,
  campaign: { id: string; status: string; keywords: string; channels?: string } | undefined,
  country: string,
  buyerTypes: string[],
  launched: Set<string>,
) {
  if (!country.trim()) return "";
  if (!providerConfigured()) return "未配置 APIFY_TOKEN / APIFY_API_TOKEN，没有发起新采集。";
  if (!campaign || campaign.status !== "running") return "没有运行中的托管任务，没有发起新采集。";
  const types = (buyerTypes.length ? buyerTypes : ["importer"]).slice(0, 1);
  const keywords = jsonStringList(campaign.keywords);
  const t = tenant(userId);
  const pool = await t.customers.list({ limit: 200 });
  const notes: string[] = [];
  for (const buyerType of types) {
    const sites = pool
      .filter((lead) => lead.website && sameMarket(lead.country, country))
      .map((lead) => ({ website: lead.website, email: lead.email }));
    const phones = pool
      .filter((lead) => lead.phone && sameCountry(lead.country, country))
      .map((lead) => lead.phone)
      .slice(0, 20);
    const crawled = await t.leadSources.list({
      where: inArray(schema.leadSources.channel, ["contacts", "content"]),
      orderBy: desc(schema.leadSources.createdAt),
      limit: 300,
    });
    const result = await collectUnit({
      userId,
      campaignId: campaign.id,
      unit: { country, buyerType },
      keywords,
      channels: campaign.channels,
      limit: PER_COUNTRY_CAP,
      launched,
      sites,
      recentCrawls: crawlMemory(crawled),
      phones,
    });
    notes.push(...result.notes);
  }
  return notes.join("；");
}

export async function runAutoOutreach(task: TaskRow, opts: { country?: string } = {}): Promise<{ summary: string }> {
  const t = tenant(task.userId);
  const level = await levelOf(task.userId);
  const running = level.campaign;
  if (running) {
    const binding = await resolveCampaignBrand(t, running);
    if (!binding.company) return { summary: binding.reason };
  }
  const buyerTypes = jsonStringList(running?.buyerTypes);
  const threshold = clampThreshold(task.scoreThreshold);
  let leads = await pendingLeads(task.userId, opts.country, threshold);
  const collectNotes: string[] = [];
  const launched = new Set<string>();
  const pushNote = (note: string) => {
    if (note && !collectNotes.includes(note)) collectNotes.push(note);
  };
  const collectOnce = async () => {
    if (!providerConfigured()) {
      pushNote("未配置 APIFY_TOKEN / APIFY_API_TOKEN，没有发起新采集。");
      return;
    }
    if (!running || running.status !== "running") {
      pushNote("没有运行中的托管任务，没有发起新采集。");
      return;
    }
    const countries = opts.country ? [opts.country] : await listOutreachCountries(task.userId);
    for (const country of countries) pushNote(await collectOutreachLeads(task.userId, running, country, buyerTypes, launched));
  };
  if (leads.length < PER_COUNTRY_CAP) {
    await collectOnce();
    const again = await pendingLeads(task.userId, opts.country, threshold);
    if (again.length) leads = again;
  }
  let drafted = 0;
  let queued = 0;
  let held = 0;
  let low = 0;
  let credits = 0;
  let produced = 0;
  const now = new Date();
  const me = await t.me();
  const userZone = resolveUserTimezone(me?.timezone || task.timezone);
  for (const lead of leads) {
    if (produced >= PER_COUNTRY_CAP) break;
    const draft = await draftPersonalized(task.userId, lead.id, running?.id || "", "scheduled", undefined, {
      threshold,
      buyerTypes,
    });
    if (!draft || draft.skipped) {
      if (draft?.low || draft?.qualified === false) low++;
      else if (draft?.qualified == null && draft?.reason) pushNote(draft.reason);
      continue;
    }
    if (draft.degraded) { held++; continue; }
    produced++;
    drafted++;
    if (draft.id) await t.emails.update(draft.id, { campaignId: running?.id || "", scheduledTaskId: task.id });
    if (!(await spendCredits(task.userId, 1, "定时客户开发"))) {
      held++;
      break;
    }
    credits++;
    const below = draft.score != null && draft.score < threshold;
    const live = running?.id ? await t.campaigns.get(running.id) : undefined;
    const autonomy = live && live.status === "running" ? resolveAutonomy(live) : "draft";
    if (draft.held || draft.degraded || draft.qualified !== true || draft.low || below || autonomy !== "send" || !live) {
      held++;
      continue;
    }
    const smtpId = poolIds(live)[0];
    const binding = await resolveCampaignBrand(t, live);
    if (!smtpId) {
      held++;
      continue;
    }
    const row = await t.emails.get(draft.id);
    if (!row) continue;
    const block = binding.company?.id === row.companyId
      ? await outreachQueueBlock(task.userId, row)
      : binding.reason || "草稿与任务品牌不一致";
    if (block) {
      await t.emails.update(draft.id, { error: block.slice(0, 200) });
      held++;
      continue;
    }
    const at = await plannedSendAt(task.userId, smtpId, draft.country || lead.country, lead.timezone, now, level.pace, { preferMorning: true });
    const box = await t.smtpAccounts.get(smtpId);
    if (!box || box.paused) { held++; continue; }
    const caps = [live.dailyCap, mailboxLimit(box, at, userZone).effectiveLimit].filter((n) => n > 0);
    const cap = caps.length ? Math.min(...caps) : Number.POSITIVE_INFINITY;
    if ((await mailboxUsedToday(task.userId, smtpId, at, userZone)) >= cap) {
      held++;
      continue;
    }
    await enqueueEmail(task.userId, row, smtpId, draft.country || lead.country, lead.timezone, now, level.pace,
      { manualApprovedAt: null, origin: "scheduled", campaignId: live.id, scheduledTaskId: task.id });
    queued++;
  }
  if ((await pendingLeads(task.userId, opts.country, threshold)).length < PER_COUNTRY_CAP) await collectOnce();
  const collectNote = collectNotes.join("");
  const where = opts.country ? `（${opts.country}）` : "";
  const queueLine =
    queued > 0
      ? "托管等级为全托管，合格且无占位的信已按对方当地时间排队。"
      : level.autonomy === "send"
        ? "托管等级为全托管，本轮没有可排队的信。"
        : "托管等级不是全托管，只保存草稿，没有自动发送。";
  const summary = [
    `自动客户开发${where}：未处理线索 ${leads.length}，写信 ${drafted}，排队 ${queued}，留草稿 ${held}，低分或不合格跳过 ${low}，合格线 ${threshold}，积分 ${credits}。`,
    queueLine,
    collectNote,
    drafted === 0 ? "没有可写的新线索，或地址已有开发信。" : "",
  ]
    .filter(Boolean)
    .join("");
  return { summary };
}

async function replyPerson(t: ReturnType<typeof tenant>, customer: { id: string; contactName: string } | undefined) {
  if (!customer) return "";
  if (customer.contactName.trim()) return customer.contactName;
  const research = await t.leadResearches.find(eq(schema.leadResearches.customerId, customer.id));
  if (!research?.contacts) return "";
  try {
    const contacts = JSON.parse(research.contacts) as { name?: string }[];
    return contacts.find((c) => c.name?.trim())?.name?.trim() || "";
  } catch {
    return "";
  }
}

export async function runDailyInbox(task: TaskRow): Promise<{ summary: string }> {
  const t = tenant(task.userId);
  const boxes = await t.imapAccounts.list();
  const notes: string[] = [];
  let synced = 0;
  for (const box of boxes) {
    if (!secretOf(box)) {
      notes.push(`${box.email} 未配置 IMAP 授权码，已跳过`);
      continue;
    }
    try {
      const result = await syncInbox(task.userId, box.id);
      synced += result.added;
      notes.push(`${box.email} 新增 ${result.added} 封`);
    } catch (e) {
      notes.push(`${box.email} 同步失败：${(e as Error).message.slice(0, 80)}`);
    }
  }
  if (!boxes.length) notes.push("没有配置收信邮箱");

  const received = [];
  for (let offset = 0; offset < 2000; offset += 200) {
    const page = await t.emails.list({
      where: eq(schema.emails.status, "received"),
      orderBy: desc(schema.emails.createdAt),
      limit: 200,
      offset,
    });
    received.push(...page);
    if (page.length < 200) break;
  }
  const customers = await t.customers.list();
  const signature = (await t.companies.list({ limit: 1 }))[0]?.signature || "";
  let drafts = 0;
  const todo: string[] = [];
  for (const mail of received) {
    if (!mail.from) continue;
    let intent = mail.replyIntent as ReplyIntent | "";
    let detail = mail.replyIntentDetail;
    if (!intent) {
      const classified = await classifyReply(mail.subject, mail.text);
      intent = classified.intent;
      detail = classified.detail;
      await t.emails.update(mail.id, { replyIntent: intent, replyIntentDetail: detail });
    }
    if (!needsReply(intent as ReplyIntent)) continue;
    const customer = customers.find((c) => c.email.toLowerCase() === mail.from.toLowerCase());
    const label = customer?.companyName || mail.from;
    todo.push(`${label}（${intent}）`);
    const key = `reply:${mail.id}`;
    const exists = await t.emails.count(eq(schema.emails.idempotencyKey, key));
    if (exists) continue;
    const recipient = await checkRecipient(t, mail.from);
    if (recipient.reason) continue;
    const suggestion = suggestReply((intent || "其他") as ReplyIntent, await replyPerson(t, customer), mail.subject, signature);
    try {
      await t.emails.insert({
        id: crypto.randomUUID(),
        smtpId: "",
        to: mail.from.toLowerCase(),
        recipientCheckedAddress: recipient.address,
        recipientRisk: recipient.risk,
        subject: suggestion.subject,
        text: suggestion.body,
        personalization: `建议回复草稿，需人工确认后才会发送。原信意图：${intent}${detail ? `，${detail}` : ""}`,
        status: "draft",
        createdAt: new Date(),
        idempotencyKey: key,
        origin: "scheduled",
        degraded: false,
      });
      drafts++;
    } catch {
      /* 同一封回复只生成一次草稿 */
    }
  }
  const summary = [
    `每日收信：同步新增 ${synced} 封。`,
    notes.join("；"),
    todo.length ? `需要回复 ${todo.length} 位：${todo.slice(0, 8).join("、")}。` : "没有需要回复的客户。",
    `已保存建议回复草稿 ${drafts} 封，均未发送。`,
  ]
    .filter(Boolean)
    .join("");
  return { summary: summary.slice(0, 4000) };
}

export async function runDailyBriefing(task: TaskRow, now = new Date()): Promise<{ summary: string }> {
  const t = tenant(task.userId);
  const me = await t.me();
  const zone = resolveUserTimezone(me?.timezone || task.timezone);
  const startToday = startOfZonedDay(now, zone);
  const startYesterday = startOfZonedDay(new Date(startToday.getTime() - 1), zone);
  const events = await t.customerEvents.count(
    and(eq(schema.customerEvents.type, "created"), gte(schema.customerEvents.createdAt, startYesterday), lt(schema.customerEvents.createdAt, startToday)),
  );
  const sent = await t.emails.count(and(eq(schema.emails.status, "sent"), sentAtBetween(startYesterday, startToday)));
  const realReplies = await t.emails.count(
    and(
      eq(schema.emails.status, "received"),
      gte(schema.emails.createdAt, startYesterday),
      lt(schema.emails.createdAt, startToday),
      sql`${schema.emails.replyIntent} <> '自动回复'`,
    ),
  );
  const txs = await t.transactions.list({
    where: and(eq(schema.transactions.kind, "spend"), gte(schema.transactions.createdAt, startYesterday), lt(schema.transactions.createdAt, startToday)),
    limit: 500,
  });
  const credits = txs.reduce((n, row) => n + Math.abs(row.delta), 0);
  const summary = `每日简报（${zone}，昨日）：新线索 ${events}，已发信 ${sent}，客户回复 ${realReplies}，消耗积分 ${credits}。`;
  return { summary };
}

export async function runDeterministicPreset(task: TaskRow): Promise<{ summary: string } | null> {
  if (task.preset === "auto-outreach") return runAutoOutreach(task);
  if (task.preset === "daily-inbox") return runDailyInbox(task);
  if (task.preset === "daily-briefing") return runDailyBriefing(task);
  return null;
}
