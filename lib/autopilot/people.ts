/**
 * 找负责人 —— 严格按 12 步链路（2026-11-29 复核后只剩三步）：
 *   1. LinkedIn 员工搜索（第 7 步，memo23/linkedin-company-employees-scraper）→ 拿到人和个人主页；
 *   2. **按人补邮箱**（第 8 步，bluesky 的 `profileUrls` 模式，$0.008/个）→ 用第 1 步抓到的主页换邮箱；
 *   3. Google 搜 LinkedIn 个人主页（第 9 步，"名字 - 职位 - 公司 | LinkedIn"）→ 补出主页后回到第 2 步。
 *
 * 1129 复核删掉了两步**不在 12 步表里**的旧阶段：
 *   - `identify`（旧第 14 步，neuralverge 按邮箱反查身份，$0.01/次）；
 *   - `exec`（旧第 15 步，bluesky 按域名批量找决策人，其 companies 模式实测 0 产出）。
 * 删它们不只是「多余」：每家公司只有 $1 的预占，而每阶段最低预占 $0.5 ——
 * 这两步排在前面正好把 $1 吃干净，于是第 7、8 步（老板点名要保留的 memo23 与 profileUrls）
 * 永远拿不到预算。删掉之后顺序变成 linkedin(0.5) → profile(0.5)，正好用满。
 *
 * 找到就写信并称呼名字；全自动发信的任务等找完再写（每步最多 6 分钟）；
 * 只生成草稿的任务先写信，找到名字后把待确认草稿的称呼改成 Hi 名（0068）。
 * 三步都查不到 → 按公司团队称呼写信，正常进入下一环节，不卡流程。
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { addressByName, neutralizeGreeting, splitPersonalization, withPersonalization } from "@/lib/write-email";
import { sharedMailbox } from "@/lib/email-kind";
import { buyerContactReview } from "@/lib/buyer-contact-candidates";
import { effectiveProduct } from "@/lib/product-lines";
import { isDemoFeedBrand, demofeedBuyerResearch, demofeedResearchAllowsPaidContact } from "@/lib/demofeed-v7";
import { persistedOfficialBuyerEvidence } from "@/lib/research";
import { greetingNameFor } from "@/lib/recipient-name";
import { needsRecipientEnrichment, paidContactUpgrade, contactLookupKey, CONTACT_CHAIN_VERSION, CONTACT_RETRY_MS, CONTACT_MAX_ATTEMPTS } from "./contact-enrichment";
import { claimContactUpgrade } from "./contact-upgrade-budget";
import { clampCallBudget } from "@/lib/actors/budget";
import { readContactAttempts } from "./contact-search-state";
import { schema } from "@/lib/db";
import { tenant } from "@/lib/tenancy";
import { tavilyOnlyIds } from "@/lib/tavily-mode-guard";
import { providerConfigured } from "@/lib/actors/provider";
import { addEvent } from "./events";
import { log } from "@/lib/logger";
import { defaultLaunch, type Launcher } from "./collect";
import { decisionMakerCall, peopleSearchCall, profileEmailLookupCall, type ProspectCall } from "./prospect";
import { linkedinProfileUrl } from "@/lib/actors/email-finder";
import { PEOPLE_COMPANIES_PER_RUN } from "@/lib/actors/catalog";

/** 每一步最多等多久（LinkedIn 员工搜索一般 1–3 分钟出结果）。0068：15 分钟太长，改 6 分钟 */
export const PERSON_STAGE_WAIT_MS = 6 * 60_000;
/** “先写信、后补称呼”只看最近这么久写的草稿 */
const BATCH = 10;
/**
 * LinkedIn 员工搜索单独分批：`memo23/linkedin-company-employees-scraper` 的免费档
 * **一次只处理前 3 家公司**，多传的会被静默截断（只在运行日志里写一句，status 照样 SUCCEEDED）。
 * 所以这里按 3 家一批切片——宁可多付几次 $0.003 的启动费，也不要整批只跑出三分之一的人。
 * 升级到付费计划后把 catalog 里的 PEOPLE_COMPANIES_PER_RUN 改成 10，这里会自动跟着变。
 */
const LINKEDIN_BATCH = PEOPLE_COMPANIES_PER_RUN;
/**
 * 「按人补邮箱」一次最多起几个 run。
 * 一个 run 只服务一家（profileUrls 模式按人查），家数不封顶的话一个 tick 会一次压上百个 run
 * 上去，把 Apify 的并发额度占满（免费版 5），采集那边的任务就排队等死了。
 */
const PROFILE_PER_TICK = 3;
/**
 * 每个 tick 最多把多少家公司推进「按域名找人 / 领英员工搜索 / Google 补主页」。
 *
 * 1129「找人优先」之前，这三段只处理「已经有邮箱、想把 info@ 升级成人名」的线索，量很小；
 * 现在没邮箱的合格线索也走这条路，某个任务一口气积压两百条时会一次压上六七十个 Apify run，
 * 把两个账户合计 10 的并发占满，地图和正文采集只能排队。所以给每段加同一个闸门。
 * 要放量改环境变量 PEOPLE_COMPANIES_PER_TICK，别直接改这里。
 */
const PEOPLE_COMPANIES_PER_TICK = (() => {
  const n = Number(process.env.PEOPLE_COMPANIES_PER_TICK);
  return Number.isInteger(n) && n > 0 ? n : 10;
})();

type Stage = "linkedin" | "profile" | "search";

/**
 * 步骤顺序 = 12 步表里的第 7、8、9 步，一步不多：
 * LinkedIn 员工搜索（拿到人和主页）→ **按人补邮箱** → Google 搜个人主页。
 *
 * profile 这一步是为「知道人、但没有邮箱」准备的：blueskyscraper 的 `profileUrls` 模式实测能
 * 直接换到 verified 邮箱（$0.008/个），而它的 `companies` 域名模式实测 0 产出。
 * 顺序必须在 linkedin 之后 —— 主页 URL 是那一步产出的。
 *
 * 旧的 `identify`（按邮箱反查身份）与 `exec`（按域名批量找决策人）已删除：
 * 两者都不在 12 步表里，而且每阶段最低预占 $0.5、每家公司只有 $1 ——
 * 它们排在最前面正好把预算吃干净，第 7、8 步永远轮不到。
 */
export const PERSON_STAGES: readonly Stage[] = ["linkedin", "profile", "search"];

/** 草稿已写、负责人也找完了（找到或没找到）：记一条 done，不再重复找 */
type Lookup = { stage: Stage; runId: string; ok: boolean; at: number };

export function lookupsOf(rows: { evidence: string; createdAt: Date }[]): Lookup[] {
  return rows.flatMap((r) => {
    try {
      const e = JSON.parse(r.evidence) as Partial<Lookup>;
      if (!e.stage || !PERSON_STAGES.includes(e.stage as Stage)) return [];
      return [{ stage: e.stage as Stage, runId: String(e.runId || ""), ok: e.ok === true, at: new Date(r.createdAt).getTime() }];
    } catch {
      return [];
    }
  });
}

/**
 * 下一步做什么：按 PERSON_STAGES 的顺序找第一个「还没试过的」，试过的等结果，全试完就写信。
 * `skip` 是这条线索做不了的阶段（没有可信邮箱就反查不了身份；没有官网就按域名批量找不了人），
 * 必须显式跳过而不是「留空」——留空会被当成「还没试过」，每个 tick 重复发起同一步。
 */
export function nextPersonStep(input: { knownName: string; email?: string; lookups: Lookup[]; finishedRuns: Set<string>; now: number; skip?: readonly Stage[] }): "write" | "wait" | Stage {
  if (input.knownName.trim() && (input.email === undefined || !needsRecipientEnrichment(input.email))) return "write";
  const done = (l: Lookup) => !l.ok || !l.runId || input.finishedRuns.has(l.runId) || input.now - l.at >= PERSON_STAGE_WAIT_MS;
  for (const stage of PERSON_STAGES) {
    if (input.skip?.includes(stage)) continue;
    const hit = input.lookups.filter((l) => l.stage === stage).sort((a, b) => b.at - a.at)[0];
    if (!hit) return stage;
    if (!done(hit)) return "wait";
  }
  // 先走完兜底，再给平台故障有限重试；成功查无结果不重复收费。
  for (const stage of PERSON_STAGES) {
    if (input.skip?.includes(stage)) continue;
    const attempts = input.lookups.filter((l) => l.stage === stage).sort((a, b) => b.at - a.at);
    if (attempts.length < CONTACT_MAX_ATTEMPTS && attempts[0]?.ok === false && input.now - attempts[0].at >= CONTACT_RETRY_MS) return stage;
  }
  return "write";
}

export async function personRound(userId: string, campaignId: string, opts: { launch?: Launcher; now?: number } = {}) {
  const t = tenant(userId);
  const now = opts.now ?? Date.now();
  const campaign = await t.campaigns.get(campaignId);
  // 两类：need_person = 全自动发信的任务，等找完再写；drafted = 只生成草稿的任务，信先写了，找到名字再改称呼（0068）
  const waiting = await t.campaignJobs.list({ where: and(eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.status, "need_person"))!, limit: 100 });
  const drafted = (
    await t.campaignJobs.list({
      where: and(eq(schema.campaignJobs.campaignId, campaignId), eq(schema.campaignJobs.status, "drafted"), eq(schema.campaignJobs.qualified, true))!,
      limit: 200,
    })
  ).filter((j) => j.emailId);
  const allIds = [...waiting, ...drafted].map((j) => j.customerId);
  if (!allIds.length) return { started: 0, resumed: 0, upgraded: 0, harvested: 0 };
  const sources = await t.leadSources.list({ where: inArray(schema.leadSources.customerId, allIds), limit: 2000 });
  const upgrades = drafted;
  const companyId = campaign?.companyId || "";
  const memberIds = companyId
    ? await tavilyOnlyIds(t as never, [...waiting, ...upgrades].map((j) => j.customerId), companyId)
    : new Set<string>();
  const jobs = [...waiting, ...upgrades].filter((j) => !memberIds.has(j.customerId));
  if (!jobs.length) return { started: 0, resumed: 0, upgraded: 0, harvested: 0 };
  const ids = jobs.map((j) => j.customerId);
  const leads = await t.customers.list({ where: inArray(schema.customers.id, ids), limit: 300 });
  // Paid profile lookup sees only ranked current buyer-role/company candidates, not URLs from unstructured snippets.
  const profilesByLead = new Map<string, string[]>();
  for (const lead of leads) {
    const mine = sources.filter((source) => source.customerId === lead.id);
    const profiles = buyerContactReview(lead, mine).candidates
      .map((candidate) => linkedinProfileUrl(candidate.source)).filter((url): url is string => Boolean(url));
    profilesByLead.set(lead.id, [...new Set(profiles)].slice(0, 3));
  }
  const contactAttempts = await readContactAttempts(t, campaignId, ids);
  const brand = companyId ? await t.companies.get(companyId) : undefined;
  const sourceReady = new Set<string>();
  if (brand && isDemoFeedBrand(brand)) {
    const scope = effectiveProduct(campaign?.product || "", brand.product);
    const companyEvidence = await t.leadSources.list({
      where: and(eq(schema.leadSources.channel, "content"), inArray(schema.leadSources.customerId, ids))!,
      orderBy: desc(schema.leadSources.createdAt), limit: Math.min(ids.length * 12, 3500),
    });
    for (const lead of leads) {
      const evidence = companyEvidence.filter((row) => row.customerId === lead.id).slice(0, 12)
        .flatMap((row) => persistedOfficialBuyerEvidence(row) || []);
      if (demofeedResearchAllowsPaidContact(demofeedBuyerResearch(scope, lead.website, evidence))) sourceReady.add(lead.id);
    }
  }

  /**
   * 1129：Hunter 兜底整体下线（第 14/15 步的 combined/find 与 domain-search）。
   *
   * 原来的「兜底」在默认 hybrid 模式下其实每轮都在跑：主路没结果就先花 0.2 credit 反查身份、
   * 再花 1 credit 按域名找决策人。现在找人只用 Apify 的三个 actor（memo23 员工搜索、
   * bluesky 按域名批量、profileUrls 按主页换邮箱），Hunter 一个接口都不再调用，
   * 这个计数保留在返回结构里只为兼容调用方（恒为 0）。
   */
  const harvested = 0;

  const mails = upgrades.length ? await t.emails.list({ where: inArray(schema.emails.id, upgrades.map((j) => j.emailId)), limit: 300 }) : [];
  const runIds = sources.filter((s) => s.channel === "people_lookup").flatMap((s) => lookupsOf([s]).map((l) => l.runId)).filter(Boolean);
  const runs = runIds.length ? await t.actorRuns.list({ where: inArray(schema.actorRuns.id, runIds), limit: 200 }) : [];
  const finishedRuns = new Set(runs.filter((r) => r.finishedAt).map((r) => r.id));
  const failedRuns = new Set(runs.filter((r) => r.finishedAt && r.status !== "SUCCEEDED").map((r) => r.id));
  const configured = providerConfigured() || Boolean(opts.launch);

  const queue: Record<Stage, typeof leads> = { linkedin: [], profile: [], search: [] };
  let resumed = 0;
  let upgraded = 0;
  for (const job of jobs) {
    // 每条线索各自兜底：某一条的记账出错（唯一键、并发写）不能把整条「找人」车道带走，
    // 否则这一个客户会让后面所有线索永远轮不到（2026-11-21 事故）。
    try {
    const lead = leads.find((l) => l.id === job.customerId);
    const mine = sources.filter((s) => s.customerId === job.customerId);
    const lookups = lookupsOf(mine.filter((s) => s.channel === "people_lookup")).map((l) => ({ ...l, ok: l.ok && !failedRuns.has(l.runId) }));
    // 已确认或排期的信在任何网络查询前退出；旧草稿可继续补，不再受三天窗口限制。
    if (job.status === "drafted") {
      const mail = mails.find((m) => m.id === job.emailId);
      if (!lead || !mail || mail.deletedAt || mail.deliveryIssue || mail.status !== "draft" || mail.manualApprovedAt || mail.scheduledAt) continue;
      const done = mine.find((s) => s.runId === DONE_RUN_ID);
      if (done) {
        try {
          const state = JSON.parse(done.evidence);
          if (state.version === CONTACT_CHAIN_VERSION && state.key === contactLookupKey(lead) && (!state.retryAt || now < state.retryAt)) continue;
        } catch { /* 旧完成记录重新按当前规则核查一次 */ }
      }
    }
    // 这条线索做不了哪一步：没有已知的个人主页就没法「按人补邮箱」。
    // 必须显式跳过，否则 nextPersonStep 会把它当成「还没试过」，每个 tick 重复发起同一步。
    const skip: Stage[] = [];
    if (!lead || !(profilesByLead.get(lead.id)?.length)) skip.push("profile");
    let step: "write" | "wait" | Stage = !lead || !configured ? "write" : nextPersonStep({ knownName: lead.contactName, email: lead.email, lookups, finishedRuns, now, skip });
    if (lead && needsRecipientEnrichment(lead.email) && !paidContactUpgrade(job.qualified, job.score, campaign?.scoreThreshold ?? 70)) step = "write";
    if (lead && brand && isDemoFeedBrand(brand) && (step === "linkedin" || step === "profile" || step === "search") &&
      !sourceReady.has(lead.id)) continue; // Keep review open, do not pay to find a contact before matching buyer evidence.
    /**
     * 1129「找人优先」：这条守卫原本是「先等补邮箱跑完，别两边同时花钱」——它只在**已经有邮箱**、
     * 想把公共信箱升级成个人信箱时才成立。没邮箱的线索现在也在找人车道上，而补邮箱那边
     * （contactRound 取 need_contact、upgrades 要求 ne(email,'')）根本不会处理它，
     * 守卫会让它每轮判 wait、永远推不动。所以只在「有邮箱」时保留这条等待规则。
     */
    if (lead && lead.email.trim() && configured && lead.website && needsRecipientEnrichment(lead.email) && step !== "write") {
      const previous = (contactAttempts.get(lead.id) || []).filter((a) => a.key === contactLookupKey(lead)).sort((a, b) => b.at - a.at);
      if (!previous.length || (previous[0]!.pending && now - previous[0]!.at < CONTACT_RETRY_MS)) step = "wait";
    }

    /**
     * 1129：两段 Hunter 兜底（combined/find 反查身份、domain-search 按域名找决策人）已整体删除。
     * 找人只剩 Apify 的三个 actor；没有「兜底再问一次」这一步，找不到就按公司团队称呼写信。
     */

    if (job.status === "drafted") {
      const mail = mails.find((m) => m.id === job.emailId);
      // 信已经确认/发出了就不改，也不再花钱找
      if (!lead || !mail || mail.deletedAt || mail.deliveryIssue || mail.status !== "draft") {
        if (lead) await markDone(t, lead.id, now, lookups);
        continue;
      }
      if (step === "wait") continue;
      if (step === "write") {
        await markDone(t, lead.id, now, lookups);
        if (lead.contactName) {
          const { body, note } = splitPersonalization(mail.text);
          /**
           * 0106：只有收件箱是**这个人的个人信箱**时才改称呼。
           * 以前这里不看收件箱 —— 于是一条只有 info@ 的线索，后台查到老板叫 Monica，
           * 就把已经写好的「Dear X team」改成「Hi Monica」发给 info@，正是复盘里那 21 封信的做法。
           *
           * 0130：个人样式信箱也要证明姓名属于这个地址。`tmanning@client014.test` 的
           * contactName 是领英查到的 Ashley Cline（地址主人是 T. Manning），这封信就被叫成
           * 「Hi Ashley」。姓名来自公司背调，只能证明这个人属于这家公司，
           * 不能证明他是这个信箱的主人，所以对不上就退回团队称呼（0109 的规则）。
           */
          const usable = sharedMailbox(mail.to) ? "" : greetingNameFor(mail.to, lead.contactName);
          const named = usable ? addressByName(body, usable) : neutralizeGreeting(body, lead.companyName, mail.language);
          if (named !== body) {
            await t.emails.updateWhere(and(eq(schema.emails.id, mail.id), eq(schema.emails.status, "draft"), eq(schema.emails.to, mail.to), eq(schema.emails.text, mail.text),
              sql`${schema.emails.manualApprovedAt} is null`, sql`${schema.emails.scheduledAt} is null`)!, { text: withPersonalization(named, note), qualityScore: null, qualityReport: "", salesStrategy: {} });
            upgraded++;
          }
          if (lookups.length || named !== body) {
            await addEvent(userId, campaignId, "person_found", { leadId: lead.id, company: lead.companyName, name: lead.contactName, emailId: mail.id, upgraded: named !== body });
          }
        } else if (lookups.length) {
          await addEvent(userId, campaignId, "person_not_found", { leadId: lead.id, company: lead.companyName, reason: "LinkedIn 和搜索都没找到负责人，信保持按公司团队称呼" });
        }
        continue;
      }
      queue[step].push(lead);
      continue;
    }
    if (step === "write") {
      // 找到了或不等了：交回写信（下一轮按“合格有邮箱没信”捡回来写）
      if (lead) await markDone(t, lead.id, now, lookups);
      /**
       * 1129「找人优先」：找人整条链走完还是没拿到邮箱时，**不能**再交给写信——没有收件人写不出来，
       * 只会白跑一轮并留下 write_failed。直接落回 need_contact，让补邮箱（官网公开邮箱 → Tavily）接手。
       */
      const noRecipient = Boolean(lead) && !lead!.email.trim();
      await t.campaignJobs.update(job.id, { status: noRecipient ? "need_contact" : "writing" });
      resumed++;
      if (lead && campaignId) {
        await addEvent(userId, campaignId, noRecipient ? "need_contact" : lead.contactName ? "person_found" : "person_not_found", {
          leadId: lead.id,
          company: lead.companyName,
          ...(noRecipient
            ? { score: job.score ?? null, phone: lead.phone || "", reason: "找人走完仍没有邮箱，回落补联系方式" }
            : lead.contactName
              ? { name: lead.contactName }
              : { reason: "LinkedIn 和搜索都没找到负责人，按公司团队称呼" }),
        });
      }
      continue;
    }
    if (step === "wait") continue;
    queue[step].push(lead!);
    } catch (e) {
      log.warn("[people] 单条线索处理失败，跳过继续", {
        customerId: job.customerId,
        message: String((e as Error)?.message ?? e).slice(0, 160),
      });
    }
  }

  const launch = opts.launch ?? defaultLaunch;
  /**
   * 把三个阶段摊平成「一次启动 = 一条 call」的清单（顺序即花钱顺序）：
   * 「按人补邮箱」一家一条（一次最多 PROFILE_PER_TICK 条，为了不占满 Apify 并发）；
   * LinkedIn 员工搜索按 3 家一批（actor 免费档上限）、Google 搜主页按 10 个一批。
   *
   * 为什么 profile 排在 linkedin 前面：能进 profile 队列的线索**已经有个人主页**，
   * 一次 $0.008/人就能换到 verified 邮箱，是三条路里最便宜、命中率最高的一条；
   * 名额有限时先花在它身上。一条线索同一时刻只会进一个队列（`nextPersonStep` 取第一个未做的阶段），
   * 所以这个顺序只影响不同线索之间谁先花钱，不会让同一条线索跳步。
   */
  const groupByCountry = (list: typeof leads) => {
    const map = new Map<string, typeof leads>();
    for (const lead of list) map.set(lead.country, [...(map.get(lead.country) ?? []), lead]);
    return map;
  };
  /** LinkedIn 员工搜索优先用公司主页地址，没有才用公司名；Google 搜主页只用公司名 */
  const namesFor = (stage: "linkedin" | "search", batch: typeof leads) =>
    batch.map((lead) => {
      if (stage === "search") return lead.companyName;
      const page = sources.find((s) => s.customerId === lead.id && /linkedin\.com\/company\//i.test(s.sourceUrl))?.sourceUrl;
      return page || lead.companyName;
    });
  /**
   * 「怎么建这条 call」只写一处：名额被别的家占掉之后要按剩下的家数重建，
   * 两处各写一遍必然漂移（旧代码重建时用 `l.companyName`，把公司主页地址那条规则丢了）。
   */
  const callFor = (stage: Stage, batch: typeof leads, country: string): ProspectCall | null =>
    stage === "profile"
      ? profileEmailLookupCall(profilesByLead.get(batch[0]?.id ?? "") ?? [])
      : stage === "linkedin"
        ? decisionMakerCall(namesFor("linkedin", batch), country)
        : peopleSearchCall(namesFor("search", batch), country);

  const planned: { stage: Stage; leadIds: string[]; call: ProspectCall | null }[] = [];
  // 按人补邮箱：一个 run 只服务一家（一次最多 2 个主页），启动记录里只有一个 customerId，
  // 结果回来时 applyExecContacts 靠这条记录把这批人认回客户，不需要域名。
  for (const lead of queue.profile.slice(0, PROFILE_PER_TICK)) {
    planned.push({ stage: "profile", leadIds: [lead.id], call: callFor("profile", [lead], lead.country) });
  }
  for (const stage of ["linkedin", "search"] as const) {
    // LinkedIn 员工搜索按 3 家一批（actor 免费档的上限），Google 搜主页仍按 10 个一批
    const batchSize = stage === "linkedin" ? LINKEDIN_BATCH : BATCH;
    for (const [country, group] of groupByCountry(queue[stage].slice(0, PEOPLE_COMPANIES_PER_TICK))) {
      for (let i = 0; i < group.length; i += batchSize) {
        const batch = group.slice(i, i + batchSize);
        planned.push({ stage, leadIds: batch.map((l) => l.id), call: callFor(stage, batch, country) });
      }
    }
  }

  /**
   * 1129：付费找人名额。判定必须在**事务里**完成（`claimContactUpgrade` 先锁任务行、再数今天的家数、
   * 再落库），不再「锁外读一遍 + 内存 `dayLeft -= 1`」——同一个任务并发跑两轮时会各读各的旧家数，
   * 一起放行、一起超上限。
   *
   * 两种拒绝必须分开处理，这是「把忙记成查不到」最贵的那个版本：
   *   - `daily_cap`：今天名额用完了，**明天还能做**。所以既不写记录也不收尾，线索原地留在待办里。
   *     一旦写成 `people_lookup` 的失败记录，`nextPersonStep` 会当成「这一步查过了、没结果」，
   *     随后 `markDone` 收尾，明天也不再试。
   *   - `company_cap` / `mail_locked` / `no_job`：这家的钱花完了、信已确认，今天明天都一样。
   *     记一条带原因码的跳过记录让链路正常往下走（否则线索会被永远钉死在这一步），
   *     原因码用英文字面量，不要拼中文句子 —— 那是给机器读的，也避免被当成「查不到」的文案。
   */
  let started = 0;
  for (const plan of planned) {
        const { stage } = plan;
        const leadIds: string[] = [];
        for (const id of plan.leadIds) {
          const lead = leads.find((l) => l.id === id)!;
          // 已经拿到个人邮箱的线索不用买预算，跟着队走
          if (!plan.call || !needsRecipientEnrichment(lead.email)) { leadIds.push(id); continue; }
          const usd = clampCallBudget(plan.call.budgetUsd).budgetUsd;
          const claim = await claimContactUpgrade(userId, campaignId, id, usd, { now });
          if (claim.ok) { leadIds.push(id); continue; }
          if (claim.reason === "daily_cap") continue;
          await t.leadSources.insert({ id: crypto.randomUUID(), customerId: id, runId: `budget-skip-${crypto.randomUUID()}`, actorId: plan.call.actorId,
            channel: "people_lookup", sourceUrl: "", evidence: JSON.stringify({ stage, runId: "", ok: false, error: claim.reason }), fields: "[]", confidence: "high", createdAt: new Date(now) });
        }
        if (!leadIds.length) continue;
        let call = plan.call;
        if (leadIds.length !== plan.leadIds.length) {
          const group = leads.filter((l) => leadIds.includes(l.id));
          call = callFor(stage, group, group[0]!.country);
        }
        const result = call ? await launch(userId, call) : { ok: false as const, error: "没有可查的目标（缺域名/邮箱/公司名）" };
        // run_id 是 (user, customer, run_id, source_url) 唯一键的一部分，**不能留空**：
        // 留空时这条「启动记录」会和后面 markDone 写的「已完成」记录抢同一个键，
        // 于是每个 tick 都撞唯一索引、personRound 整体抛错，整条找人车道瘫痪
        // （2026-11-21 实测：一次 Apify 402 让一条线索把车道撞死 196 次）。
        const launchRunId = result.ok ? result.runId || `launch-${crypto.randomUUID()}` : `fail-${crypto.randomUUID()}`;
        for (const customerId of leadIds) {
          await t.leadSources.insert({
            id: crypto.randomUUID(),
            customerId,
            runId: launchRunId,
            actorId: call?.actorId || "",
            channel: "people_lookup",
            sourceUrl: "",
            evidence: JSON.stringify({ stage, runId: result.ok ? result.runId || "" : "", ok: result.ok, error: result.ok ? "" : String(result.error || "").slice(0, 200) }),
            fields: "[]",
            confidence: "low",
            createdAt: new Date(now),
          });
        }
        await addEvent(userId, campaignId, result.ok ? "person_lookup_started" : "person_lookup_failed", {
          stage,
          channel: call?.channel || stage,
          leadIds,
          count: leadIds.length,
          ...(call ? { actorId: call.actorId } : {}),
          ...(result.ok ? { runId: result.runId || "" } : { reason: String(result.error || "未启动").slice(0, 200) }),
        });
        if (result.ok) started++;
  }
  return { started, resumed, upgraded, harvested };
}

/** 「这条线索的找人流程已经收尾」的固定 run_id —— 幂等键，不用空串（空串会和启动记录抢唯一键） */
const DONE_RUN_ID = "people-done";

async function markDone(t: ReturnType<typeof tenant>, customerId: string, now: number, lookups: Lookup[] = []) {
  const existing = await t.leadSources
    .find(and(eq(schema.leadSources.customerId, customerId), eq(schema.leadSources.runId, DONE_RUN_ID))!)
    .catch(() => null);
  const lead = await t.customers.get(customerId);
  if (!lead) return;
  const retryable = PERSON_STAGES.flatMap((stage) => {
    const attempts = lookups.filter((l) => l.stage === stage).sort((a, b) => b.at - a.at);
    return attempts.length < CONTACT_MAX_ATTEMPTS && attempts[0]?.ok === false ? [attempts[0].at + CONTACT_RETRY_MS] : [];
  });
  const evidence = JSON.stringify({ stage: "done", version: CONTACT_CHAIN_VERSION, key: contactLookupKey(lead),
    outcome: retryable.length ? "error" : needsRecipientEnrichment(lead.email) ? "no_person_email" : "contact_found",
    retryAt: retryable.length ? Math.min(...retryable) : null });
  if (existing) { await t.leadSources.update(existing.id, { evidence, createdAt: new Date(now) }); return; }
  try {
    await t.leadSources.insert({
      id: crypto.randomUUID(),
      customerId,
      runId: DONE_RUN_ID,
      actorId: "",
      channel: "people_lookup",
      sourceUrl: "",
      evidence,
      fields: "[]",
      confidence: "low",
      createdAt: new Date(now),
    });
  } catch (e) {
    // 两个 tick 同时判定「该收尾」时会撞唯一键。撞上就等于已经记过了，不能让它把整条车道带崩。
    log.warn("[people] 收尾记录已存在，跳过", { customerId, message: String((e as Error)?.message ?? e).slice(0, 120) });
  }
}
