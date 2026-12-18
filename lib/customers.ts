import { boardAssessments } from "./customer-assessment";
/**
 * 客户实体：事件记录、时间线聚合、重复检测、合并（任务 8）。
 * 全部通过租户仓库访问，合并在一个租户事务里完成（行锁 + 幂等）。
 */
import { hasReplied, parseTouches, recordTouch, rulesOf } from "@/lib/brand-claim";
import { and, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import { schema, type Tx } from "@/lib/db";
import { HttpError, inTenant, tenant, type TenantRepos } from "@/lib/tenancy";
import { channelById } from "@/lib/actors/catalog";

export type Customer = typeof schema.customers.$inferSelect;

export const STAGE_ORDER = ["新线索", "已联系", "跟进中", "报价中", "成交"] as const;

const normEmail = (e: string) => e.trim().toLowerCase();
export function hostOf(url: string) {
  const s = url.trim();
  if (!s) return "";
  try {
    return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}
const parseList = (json: string): string[] => {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** 客户的全部邮箱 / 网站域名（主字段 + 合并进来的） */
export function addressesOf(c: Pick<Customer, "email" | "website" | "altEmails" | "altWebsites">) {
  const emails = [...new Set([c.email, ...parseList(c.altEmails)].map(normEmail).filter(Boolean))];
  const hosts = [...new Set([c.website, ...parseList(c.altWebsites)].map(hostOf).filter(Boolean))];
  return { emails, hosts };
}

export async function recordCustomerEvent(
  s: TenantRepos,
  customerId: string,
  type: string,
  payload: Record<string, unknown> = {},
) {
  await s.customerEvents.insert({
    id: crypto.randomUUID(),
    customerId,
    type,
    payload: JSON.stringify(payload),
    createdAt: new Date(),
  });
}

/** SMTP 真正发出后：新线索 → 已联系。已经在更后阶段的不降级，只记下往来时间。 */
export async function decorateForBoard(userId: string, rows: Customer[], companyId = "") {
  const t = tenant(userId);
  const assessments = await boardAssessments(t, companyId);
  const brandNames = new Map((await t.companies.list()).map((co) => [co.id, co.name]));
  const rules = rulesOf(await t.me());
  const researches = await t.leadResearches.list({ limit: 500 });
  const byCustomer = new Map(researches.map((r) => [r.customerId, r]));
  const ids = rows.map((c) => c.id);
  const sources = ids.length
    ? await t.leadSources.list({ where: inArray(schema.leadSources.customerId, ids), limit: 800 })
    : [];
  const sourcesByCustomer = new Map<string, { channel: string; label: string; fields: string[]; sourceUrl: string }[]>();
  for (const src of sources) {
    const list = sourcesByCustomer.get(src.customerId) ?? [];
    if (list.some((item) => item.channel === src.channel)) {
      sourcesByCustomer.set(src.customerId, list);
      continue;
    }
    let fields: string[] = [];
    try {
      const parsed = JSON.parse(src.fields) as unknown;
      if (Array.isArray(parsed)) fields = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      fields = [];
    }
    list.push({
      channel: src.channel,
      label: channelById(src.channel)?.label || src.channel,
      fields,
      sourceUrl: src.sourceUrl,
    });
    sourcesByCustomer.set(src.customerId, list);
  }
  return rows.map((c) => {
    const assessment = assessments.get(c.id);
    const manual = ["user", "user_reject"].includes(c.qualifiedBy);
    const research = byCustomer.get(c.id);
    let contact = c.contactName;
    let researchFull = "";
    if (research) {
      researchFull = research.business || "";
      if (!contact) {
        try {
          const contacts = JSON.parse(research.contacts) as { name?: string }[];
          contact = contacts.find((x) => x.name)?.name || "";
        } catch {
          contact = "";
        }
      }
    }
    const touches = parseTouches(c.touchedBy || "[]");
    const ownerLast = Math.max(
      c.ownedAt ? new Date(c.ownedAt).getTime() : 0,
      ...touches.filter((x) => x.companyId === c.ownerCompanyId).map((x) => Date.parse(x.at)).filter(Number.isFinite),
      0,
    );
    const cooldownLeft = c.ownerCompanyId && ownerLast ? Math.max(0, Math.ceil((ownerLast + rules.cooldownDays * 86400000 - Date.now()) / 86400000)) : 0;
    return {
      ...c,
      ...(assessment ? { fitScore: assessment.score, qualified: manual ? c.qualified : assessment.qualified, fitReason: manual ? c.fitReason : assessment.reason } : {}),
      assessmentLabel: assessment?.label || (manual ? "人工改判 · 原分上下文未留存" : c.fitScore == null ? "待评估" : "历史参考分 · 上下文未留存"),
      assessmentId: assessment?.assessmentId ?? null, assessmentAt: assessment?.at ?? null,
      brand: c.ownerCompanyId
        ? {
            owner: brandNames.get(c.ownerCompanyId) || "已删除的品牌",
            ownerId: c.ownerCompanyId,
            touched: touches.map((x) => ({ name: brandNames.get(x.companyId) || "已删除的品牌", at: x.at })),
            cooldownLeft,
            locked: rules.lockOnReply && hasReplied(c),
          }
        : null,
      contactName: contact,
      researchSummary: researchFull.slice(0, 80),
      researchFull,
      sources: sourcesByCustomer.get(c.id) ?? [],
    };
  });
}

export async function markContactedOnSend(userId: string, to: string, opts: { emailId?: string; managed?: boolean; companyId?: string; tx?: Tx } = {}) {
  const address = to.trim().toLowerCase();
  if (!address) return [];
  const t = tenant(userId, opts.tx);
  const moved: string[] = [];
  const now = new Date();
  const customers = await t.customers.list();
  for (const c of customers) {
    if (!addressesOf(c).emails.includes(address)) continue;
    if (opts.companyId) await recordTouch(t, c.id, opts.companyId, now).catch(() => undefined);
    await t.atomic(async (s) => {
      const fresh = await s.customers.get(c.id);
      if (!fresh) return;
      const patch: { updatedAt: Date; lastContactAt: Date; stage?: string; managed?: boolean } = {
        updatedAt: now,
        lastContactAt: now,
      };
      if (opts.managed) patch.managed = true;
      if (fresh.stage === "新线索") {
        patch.stage = "已联系";
        await s.customers.update(c.id, patch);
        await recordCustomerEvent(s, c.id, "stage_changed", {
          from: "新线索",
          to: "已联系",
          reason: "sent",
          emailId: opts.emailId || "",
        });
        moved.push(c.id);
        return;
      }
      await s.customers.update(c.id, patch);
    });
  }
  return moved;
}

/* ---------------- 时间线 ---------------- */

export type TimelineItem = {
  id: string;
  at: string;
  kind: "email_out" | "email_in" | "stage" | "note" | "created" | "merged" | "autopilot" | "evidence";
  title: string;
  detail?: string;
  status?: string;
  ref?: string;
};

const STATUS_CN: Record<string, string> = {
  draft: "草稿", queued: "排队中", sending: "发送中", sent: "已发送", unknown: "结果未知",
  blocked: "被拦截", cancelled: "已取消", received: "收件",
};

const AUTOPILOT_CN: Record<string, string> = {
  lead_drafted: "托管：已生成开发信草稿",
  email_queued: "托管：开发信已排队发送",
};

const CONF_CN: Record<string, string> = { high: "高", medium: "中", low: "低" };
const channelLabel = (id: string) => channelById(id)?.label ?? id;

export async function buildTimeline(userId: string, c: Customer): Promise<TimelineItem[]> {
  const t = tenant(userId);
  const { emails } = addressesOf(c);
  const items: TimelineItem[] = [];

  // 1) 往来邮件：发给客户任一邮箱的、或来自客户任一邮箱的收件
  if (emails.length) {
    const mails = await t.emails.list({
      where: or(inArray(schema.emails.to, emails), inArray(schema.emails.from, emails)),
      orderBy: desc(schema.emails.createdAt),
      limit: 200,
    });
    for (const m of mails) {
      const inbound = m.status === "received";
      items.push({
        id: `mail-${m.id}`,
        at: m.createdAt.toISOString(),
        kind: inbound ? "email_in" : "email_out",
        title: `${inbound ? "来信" : "去信"}：${m.subject || "(无主题)"}`,
        detail: m.error || (inbound ? `来自 ${m.from}` : `发往 ${m.to}`),
        status: STATUS_CN[m.status] ?? m.status,
        ref: m.id,
      });
    }
  }

  // 2) 客户事件：创建 / 阶段变更 / 备注 / 合并
  const events = await t.customerEvents.list({
    where: eq(schema.customerEvents.customerId, c.id),
    orderBy: desc(schema.customerEvents.createdAt),
    limit: 200,
  });
  for (const e of events) {
    const p = JSON.parse(e.payload) as Record<string, unknown>;
    const base = { id: `evt-${e.id}`, at: e.createdAt.toISOString() };
    if (e.type === "stage_changed" || e.type === "engine_contacted") {
      const why =
        p.reason === "reply" ? `收到客户回复${p.intent ? `（${String(p.intent)}）` : ""}` :
        p.reason === "bounce" ? "退信" :
        p.reason === "sent" ? "邮件已发出" :
        p.reason === "scheduled_queue" ? "自动任务排队发信" :
        e.type === "engine_contacted" ? "托管自动推进" : undefined;
      items.push({ ...base, kind: "stage", title: `阶段：${String(p.from ?? "?")} → ${String(p.to ?? "?")}`, detail: why });
    } else if (e.type === "reply_intent") {
      items.push({
        ...base,
        kind: "email_in",
        title: `回复意图：${String(p.intent || "其他")}`,
        detail: p.detail ? String(p.detail) : undefined,
      });
    } else if (e.type === "notes_updated") {
      items.push({ ...base, kind: "note", title: "更新了备注" });
    } else if (e.type === "created") {
      items.push({ ...base, kind: "created", title: "创建客户", detail: p.source ? `来源：${String(p.source)}` : undefined });
    } else if (e.type === "merged") {
      const snap = (p.snapshot ?? {}) as Partial<Customer>;
      items.push({ ...base, kind: "merged", title: `合并了重复客户：${snap.companyName ?? String(p.sourceId)}`, detail: [snap.email, snap.website].filter(Boolean).join(" · ") });
    }
  }

  // 3) 托管动作（campaign_events.payload.leadId 指向该客户）
  const auto = await t.campaignEvents.list({
    where: like(schema.campaignEvents.payload, `%"leadId":"${c.id}"%`),
    orderBy: desc(schema.campaignEvents.createdAt),
    limit: 100,
  });
  for (const e of auto) {
    items.push({ id: `auto-${e.id}`, at: e.createdAt.toISOString(), kind: "autopilot", title: AUTOPILOT_CN[e.type] ?? `托管：${e.type}`, ref: e.campaignId || undefined });
  }

  // 4) 采集证据：客户（及被合并客户）的来源采集任务
  const runIds = new Set<string>([c.source]);
  for (const e of events) {
    if (e.type !== "merged") continue;
    const snap = (JSON.parse(e.payload) as { snapshot?: Partial<Customer> }).snapshot;
    if (snap?.source) runIds.add(snap.source);
  }
  // 动态 actor 采集的命中记录（lead_sources → actor_runs）
  const hits = await t.leadSources.list({ where: eq(schema.leadSources.customerId, c.id), limit: 100 });
  for (const h of hits) if (h.runId) runIds.add(h.runId);
  for (const rid of runIds) {
    if (!rid || ["manual", "import", "ai"].includes(rid)) continue;
    const ar = await t.actorRuns.get(rid);
    if (ar) {
      const hit = hits.find((h) => h.runId === ar.id);
      items.push({
        id: `actor-run-${ar.id}`,
        at: ar.createdAt.toISOString(),
        kind: "evidence",
        title: `采集命中（${channelLabel(ar.channel)}）`,
        detail: [hit?.confidence ? `可信度 ${CONF_CN[hit.confidence] ?? hit.confidence}` : "", hit?.sourceUrl ?? ""].filter(Boolean).join(" · ") || undefined,
        status: ar.status,
        ref: ar.id,
      });
      continue;
    }
    const run = await t.runs.get(rid);
    if (!run) continue;
    let input = "";
    try {
      const v = JSON.parse(run.input) as { searchStringsArray?: string[]; locationQuery?: string; startUrls?: { url: string }[] };
      input = [v.searchStringsArray?.join(" / "), v.locationQuery, v.startUrls?.map((u) => u.url).join(" ")].filter(Boolean).join(" · ");
    } catch {
      /* ignore */
    }
    items.push({ id: `run-${run.id}`, at: run.createdAt.toISOString(), kind: "evidence", title: `采集导入（${run.kind}）`, detail: input || `采集任务 ${run.taskId}`, status: run.status, ref: run.id });
  }
  if (c.notes.includes("公开邮箱：")) {
    items.push({ id: `note-evidence-${c.id}`, at: c.updatedAt.toISOString(), kind: "evidence", title: "官网公开联系方式", detail: c.notes.split("\n").find((l) => l.includes("公开邮箱："))?.slice(0, 300) });
  }

  return items.sort((a, b) => b.at.localeCompare(a.at));
}

/* ---------------- 重复检测 ---------------- */

/** 免费邮箱域名：不同公司都会用，不能作为“同一家公司”的依据 */
const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "yandex.com", "yandex.ru", "mail.ru",
  "gmx.com", "gmx.de", "web.de", "qq.com", "foxmail.com", "163.com", "126.com", "yeah.net", "sina.com", "sohu.com", "aliyun.com",
]);
const companyDomains = (emails: string[]) =>
  emails.map((e) => e.split("@")[1] ?? "").map((d) => d.replace(/^www\./, "")).filter((d) => d && !FREE_MAIL.has(d));

export async function findDuplicates(userId: string, c: Customer) {
  const all = await tenant(userId).customers.list();
  const mine = addressesOf(c);
  const myDomains = new Set([...companyDomains(mine.emails), ...mine.hosts]);
  const name = c.companyName.trim().toLowerCase();
  return all
    .filter((x) => x.id !== c.id)
    .map((x) => {
      const a = addressesOf(x);
      const reasons: string[] = [];
      if (a.emails.some((e) => mine.emails.includes(e))) reasons.push("邮箱相同");
      if (a.hosts.some((h) => mine.hosts.includes(h))) reasons.push("网站相同");
      else if ([...companyDomains(a.emails), ...a.hosts].some((d) => myDomains.has(d))) reasons.push("企业域名相同");
      if (name && x.companyName.trim().toLowerCase() === name) reasons.push("公司名相同");
      return { customer: x, reasons };
    })
    .filter((d) => d.reasons.length > 0);
}

/* ---------------- 合并 ---------------- */

const rank = (stage: string) => STAGE_ORDER.indexOf(stage as (typeof STAGE_ORDER)[number]);

/**
 * 把 source 合并进 primary：
 *   - 字段：主客户为空的取副客户；冲突的邮箱/网站进入 alt 列表（按小写邮箱 / 域名去重）；冲突电话写进备注；备注拼接
 *   - 阶段：取更靠后的有效阶段（“失败”不覆盖进行中的阶段）
 *   - 迁移：副客户的客户事件改挂主客户；托管事件里的 leadId 改指主客户；邮件按地址关联（alt 邮箱保证时间线不断）
 *   - 记录 merged 事件（含副客户完整快照）后删除副客户
 * 幂等：副客户已不存在且主客户有对应 merged 事件 → 返回 already=true。
 */
export async function mergeCustomers(userId: string, primaryId: string, sourceId: string) {
  if (primaryId === sourceId) throw new HttpError(400, "不能与自身合并");
  return inTenant(userId, async (tx: Tx) => {
    const s = tenant(userId, tx);
    // 行锁：两个并发合并请求串行执行，第二个会看到副客户已删除
    const locked = await tx
      .select()
      .from(schema.customers)
      .where(and(eq(schema.customers.userId, userId), inArray(schema.customers.id, [primaryId, sourceId])))
      .orderBy(schema.customers.id)
      .for("update");
    const primary = locked.find((r) => r.id === primaryId);
    const source = locked.find((r) => r.id === sourceId);
    if (!primary) throw new HttpError(404, "主客户不存在");
    if (!source) {
      const done = await s.customerEvents.count(
        and(eq(schema.customerEvents.customerId, primaryId), eq(schema.customerEvents.type, "merged"), like(schema.customerEvents.payload, `%"sourceId":"${sourceId}"%`)),
      );
      if (done) return { ok: true as const, already: true, customer: primary };
      throw new HttpError(404, "被合并的客户不存在");
    }

    const p = addressesOf(primary);
    const q = addressesOf(source);
    const email = primary.email || source.email;
    const website = primary.website || source.website;
    const altEmails = [...new Set([...p.emails, ...q.emails])].filter((e) => e !== normEmail(email));
    const altWebsitesRaw = [...new Set([...parseList(primary.altWebsites), ...parseList(source.altWebsites), primary.website, source.website].filter(Boolean))];
    const keepHost = hostOf(website);
    const seenHosts = new Set<string>([keepHost]);
    const altWebsites = altWebsitesRaw.filter((w) => {
      const h = hostOf(w);
      if (!h || seenHosts.has(h)) return false;
      seenHosts.add(h);
      return true;
    });

    const noteLines: string[] = [];
    if (source.phone && primary.phone && source.phone !== primary.phone) noteLines.push(`电话：${source.phone}`);
    if (source.country && primary.country && source.country !== primary.country) noteLines.push(`国家：${source.country}`);
    if (source.notes.trim()) noteLines.push(source.notes.trim());
    const stamp = new Date().toISOString().slice(0, 10);
    const notes = noteLines.length
      ? `${primary.notes.trim()}${primary.notes.trim() ? "\n\n" : ""}[${stamp} 合并自 ${source.companyName}]\n${noteLines.join("\n")}`
      : primary.notes;

    const ra = rank(primary.stage);
    const rb = rank(source.stage);
    const stage = ra < 0 && rb >= 0 ? source.stage : rb > ra ? source.stage : primary.stage;

    const companyName = primary.companyName && primary.companyName !== primary.website && primary.companyName !== primary.email
      ? primary.companyName
      : source.companyName || primary.companyName;

    await s.customers.update(primary.id, {
      companyName,
      email,
      website,
      phone: primary.phone || source.phone,
      country: primary.country || source.country,
      stage,
      notes,
      altEmails: JSON.stringify(altEmails),
      altWebsites: JSON.stringify(altWebsites),
      updatedAt: new Date(),
    });

    await s.leadAssessments.updateWhere(eq(schema.leadAssessments.customerId, source.id), { customerId: primary.id });
    // 迁移关联数据
    await s.customerEvents.updateWhere(eq(schema.customerEvents.customerId, source.id), { customerId: primary.id });
    await tx
      .update(schema.campaignEvents)
      .set({ payload: sql`replace(${schema.campaignEvents.payload}, ${`"leadId":"${source.id}"`}, ${`"leadId":"${primary.id}"`})` })
      .where(and(eq(schema.campaignEvents.userId, userId), like(schema.campaignEvents.payload, `%"leadId":"${source.id}"%`)));

    // 来源证据跟着走；同一次运行 + 同一来源地址的重复证据只留一条（唯一索引）
    const mine = await s.leadSources.list({ where: eq(schema.leadSources.customerId, primary.id) });
    for (const ls of await s.leadSources.list({ where: eq(schema.leadSources.customerId, source.id) })) {
      if (mine.some((m) => m.runId === ls.runId && m.sourceUrl === ls.sourceUrl)) await s.leadSources.remove(ls.id);
      else await s.leadSources.update(ls.id, { customerId: primary.id });
    }
    const RANKC: Record<string, number> = { high: 3, medium: 2, low: 1 };
    if ((RANKC[source.confidence] ?? 0) > (RANKC[primary.confidence] ?? 0)) {
      await s.customers.update(primary.id, { confidence: source.confidence, channel: source.channel, sourceUrl: source.sourceUrl });
    }
    const tagSet = new Set([...parseList(primary.tags), ...parseList(source.tags)]);
    if (tagSet.size) await s.customers.update(primary.id, { tags: JSON.stringify([...tagSet]), fitScore: Math.max(primary.fitScore ?? 0, source.fitScore ?? 0) || null });

    await recordCustomerEvent(s, primary.id, "merged", { sourceId: source.id, snapshot: source, stageBefore: primary.stage, stageAfter: stage });
    await s.customers.remove(source.id);

    const merged = await s.customers.get(primary.id);
    return { ok: true as const, already: false, customer: merged };
  });
}

/**
 * 彻底删除一个客户：客户行 + 挂在它下面的所有记录。
 *
 * 以前只清了事件和采集证据，`lead_researches`、`campaign_jobs` 留成孤儿 ——
 * 后果是同一家公司再被采集进来时会命中旧的背调缓存，任务详情里还会挂着一条
 * 指向已删客户的线索。这里一并清掉。
 *
 * 邮件（`emails`）按地址独立存在，**不删**：发出去的信是发送记录，删客户不该抹掉它；
 * `lead_assessments` / `customer_company_links` 有外键 cascade，删客户行时数据库自己清。
 */
/**
 * 在**调用方的事务**里删掉一条客户及其级联关系。
 * `deleteCustomer` 自己会开 atomic；离线维护要在同一个事务里删多条、dry-run 后回滚，
 * 不能再让每条的 atomic 各开一个事务（那样 dry-run 的部分删除已经提交，回滚不了）。
 */
export async function deleteCustomerInTx(s: TenantRepos, id: string) {
  if (!(await s.customers.remove(id))) return false;
  await s.customerEvents.removeWhere(eq(schema.customerEvents.customerId, id));
  await s.leadSources.removeWhere(eq(schema.leadSources.customerId, id));
  await s.leadResearches.removeWhere(eq(schema.leadResearches.customerId, id));
  await s.leadAssessments.removeWhere(eq(schema.leadAssessments.customerId, id));
  await s.customerCompanyLinks.removeWhere(eq(schema.customerCompanyLinks.customerId, id));
  await s.campaignJobs.removeWhere(eq(schema.campaignJobs.customerId, id));
  return true;
}

export async function deleteCustomer(userId: string, id: string) {
  return tenant(userId).atomic((s) => deleteCustomerInTx(s, id));
}
