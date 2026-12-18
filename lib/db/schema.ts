import { sql } from "drizzle-orm";
import type { DeliveryAudit } from "../email-workflow";
import { jsonb, pgTable, text, integer, boolean, timestamp, doublePrecision, index, uniqueIndex, check, foreignKey } from "drizzle-orm/pg-core";
import type { CommercialPolicy } from "../commercial-policy";
import type { ProductFact } from "../product-catalog";
import type { OutreachStrategy } from "../outreach-strategy";

const id = () => text("id").primaryKey();
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" }).notNull();
const tsNullable = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
/** 所有租户表统一的归属列；RLS 策略也按它判断 */
const owner = () => text("user_id").notNull();

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  name: text("name").default("").notNull(),
  company: text("company").default("").notNull(),
  position: text("position").default("").notNull(),
  credits: integer("credits").default(1000).notNull(),
  tokensUsed: integer("tokens_used").default(0).notNull(),
  /** 日额度与每邮箱日计数按这个时区的零点切天，默认上海 */
  timezone: text("timezone").default("Asia/Shanghai").notNull(),
  /** 多品牌规则：同一客户最多被几个品牌接触、两个品牌之间至少隔几天、对方回复后是否锁给回复的品牌。 */
  maxBrandsPerCustomer: integer("max_brands_per_customer").default(2).notNull(),
  brandCooldownDays: integer("brand_cooldown_days").default(30).notNull(),
  lockOnReply: boolean("lock_on_reply").default(true).notNull(),
  createdAt: ts("created_at"),
});

export const companies = pgTable(
  "companies",
  {
    id: id(),
    userId: owner(),
    name: text("name").notNull(),
    product: text("product").default("").notNull(),
    description: text("description").default("").notNull(),
    advantage: text("advantage").default("").notNull(),
    website: text("website").default("").notNull(),
    signature: text("signature").default("").notNull(),
    /**
     * 签名图片：存 files 表里的文件 id（跟 sohogpt 一样只提交资源 id，字节留在资源库）。
     * 发信时排在签名文字后面；空串表示只有文字签名。
     */
    signatureImageId: text("signature_image_id").default("").notNull(),
    /**
     * 品牌的写信口吻（如「克制的工程师口吻，不用形容词」/「口语一点，短句直给」）。
     *
     * 只影响措辞、称呼和句子的正式程度，**不改正文结构**：先讲哪条卖点由 `focusAdvantage`
     * （advantage 拆条后按封轮换）、结尾用哪种问句由 `cta`（CTA_STYLES 按封轮换）决定，
     * 托管模式下这两项与 tone 无关 —— 见 docs/EMAIL-STANDARD.md 第 3 节。
     * 多品牌时让各家的信读起来不同；不在事实语料白名单里，写进 tone 的词不能当认证或数据。
     */
    tone: text("tone").default("").notNull(),
    whatsapp: text("whatsapp").default("").notNull(),
    /** 写作标准 v2（0055）：开发信第②句要写“成立年份 + 2–3 个主打品类”。没填就不写年限，不能编。 */
    foundedYear: integer("founded_year"),
    /** 主打品类，2–3 个，用逗号分隔，例如 hotel bed linen, towels, pillows */
    mainCategories: text("main_categories").default("").notNull(),
    /** v2 签名：名字 / 职位 / 公司 / 官网 / 邮箱 / 电话（电话用 whatsapp 字段，和 WhatsApp 同号） */
    senderName: text("sender_name").default("").notNull(),
    senderTitle: text("sender_title").default("").notNull(),
    senderEmail: text("sender_email").default("").notNull(),
    /*
     * 0038：对齐 sohogpt 的公司档案字段（公司档案页按它的顺序和分组排）。
     *
     * 这些只影响「AI 知道多少业务语境」，不参与写作标准 v2 的硬规则；
     * 写信仍然读 product / advantage / mainCategories / foundedYear / signature 那几列。
     * 数组类字段统一存 JSON 字符串（跟 smtp_accounts.company_ids 一样的做法），
     * 页面里是「每行一个」的文本框。
     */
    /** 所属行业，例如「宠物用品」 */
    industry: text("industry").default("").notNull(),
    /** 目标市场，JSON 字符串数组，例如 ["美国","英国"] */
    markets: text("markets").default("[]").notNull(),
    /** 资质认证，例如「ISO9001、CE」 */
    certifications: text("certifications").default("").notNull(),
    /** 信息来源 / 优势证据：官网页面或资料名称，用来核实档案内容 */
    profileSource: text("profile_source").default("").notNull(),
    /** 理想客户画像，JSON 字符串数组，每行一种客户类型 */
    buyerPersonas: text("buyer_personas").default("[]").notNull(),
    /** 产品应用场景，JSON 字符串数组 */
    applications: text("applications").default("[]").notNull(),
    /** 差异化卖点：只填可核实、可用于客户沟通的差异点 */
    differentiators: text("differentiators").default("").notNull(),
    /** 品牌定位：面向谁，解决什么问题 */
    brandPositioning: text("brand_positioning").default("").notNull(),
    /** 交付能力：仅填已核实的产能、MOQ 或交期 */
    deliveryCapabilities: text("delivery_capabilities").default("").notNull(),
    /** 禁止使用 / 待核实表述：AI 写信时不能声称的内容 */
    contentExclusions: text("content_exclusions").default("").notNull(),
    commercialPolicy: jsonb("commercial_policy").$type<Partial<CommercialPolicy>>().default({}).notNull(),
    productCatalog: jsonb("product_catalog").$type<ProductFact[]>().default([]).notNull(),
    /** 逐字段证据，JSON 字符串数组，每行「字段｜网页或文件｜原文摘录」 */
    profileEvidence: text("profile_evidence").default("[]").notNull(),
    /** AI 按公司资料推荐的客户类型 JSON [{type, reason}]；buyerSuggestionsKey 是生成时资料的指纹，资料变了才重新推荐。 */
    buyerSuggestions: text("buyer_suggestions").default("").notNull(),
    buyerSuggestionsKey: text("buyer_suggestions_key").default("").notNull(),
    /**
     * 对话式「配置公司档案」的进度（对齐 sohogpt 的 onboarding_sessions）：
     * step 是 ask / review / done 三态里的一个，data 存草案 JSON。
     * 按公司一条，刷新页面不丢进度；空串表示还没进过这个流程。
     */
    onboardingStep: text("onboarding_step").default("").notNull(),
    onboardingData: text("onboarding_data").default("").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_companies_user").on(t.userId), uniqueIndex("uq_assessment_company_owner").on(t.userId, t.id),
    check("companies_commercial_policy_object", sql`jsonb_typeof(${t.commercialPolicy}) = 'object'`),
    check("companies_product_catalog_array", sql`jsonb_typeof(${t.productCatalog}) = 'array' and jsonb_array_length(${t.productCatalog}) <= 500`),
    check("companies_product_catalog_required", sql`not jsonb_path_exists(${t.productCatalog}, '$[*] ? (!exists(@.sku) || @.sku == "" || !exists(@.name) || @.name == "" || !exists(@.productLine) || @.productLine == "" || !exists(@.sourceDocument) || @.sourceDocument == "" || !exists(@.sourcePage) || @.sourcePage < 1 || !exists(@.sourceQuote) || @.sourceQuote == "" || !exists(@.status) || (@.status != "verified" && @.status != "needs_review"))')`),
    check("companies_commercial_policy_values", sql`
      coalesce(${t.commercialPolicy}->>'freeSamples', 'unspecified') in ('unspecified', 'forbid') and
      coalesce(${t.commercialPolicy}->>'freeShipping', 'unspecified') in ('unspecified', 'forbid') and
      coalesce(${t.commercialPolicy}->>'sampleCredit', 'unspecified') in ('unspecified', 'forbid') and
      coalesce(${t.commercialPolicy}->>'discounts', 'unspecified') in ('unspecified', 'forbid') and
      coalesce(${t.commercialPolicy}->>'exclusivity', 'unspecified') in ('unspecified', 'forbid') and
      coalesce(${t.commercialPolicy}->>'sellerRole', 'unspecified') in ('unspecified', 'platform', 'trading_company', 'manufacturer')`)],
);

export const smtpAccounts = pgTable(
  "smtp_accounts",
  {
    id: id(),
    userId: owner(),
    name: text("name").default("").notNull(),
    email: text("email").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    user: text("user").notNull(),
    /** 旧方式：授权码放在服务器环境变量里，这里存变量名。新建邮箱一般为空。 */
    secretEnv: text("secret_env").default("").notNull(),
    /** 用户在页面填写的授权码，AES-256-GCM 加密后存库（lib/secret-box.ts），接口永不返回。 */
    secretEnc: text("secret_enc").default("").notNull(),
    companyIds: text("company_ids").default("[]").notNull(),
    boundAt: tsNullable("bound_at").defaultNow(),
    dailyLimit: integer("daily_limit").default(50).notNull(),
    skipWarmup: boolean("skip_warmup").default(false).notNull(),
    overrideDailyLimit: integer("override_daily_limit").default(10).notNull(),
    nextDeliveryAt: tsNullable("next_delivery_at"),
    /** 邮箱池健康：退信/失败过多时自动停用，不再分配新信；人工可恢复。 */
    paused: boolean("paused").default(false).notNull(),
    pauseReason: text("pause_reason").default("").notNull(),
  },
  (t) => [index("idx_smtp_user").on(t.userId)],
);

export const imapAccounts = pgTable(
  "imap_accounts",
  {
    id: id(),
    userId: owner(),
    name: text("name").default("").notNull(),
    email: text("email").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    user: text("user").notNull(),
    secretEnv: text("secret_env").default("").notNull(),
    secretEnc: text("secret_enc").default("").notNull(),
    /** 绑定公司（JSON 字符串数组，同 smtp_accounts.company_ids）：收到信时决定归哪家 */
    companyIds: text("company_ids").default("[]").notNull(),
    /** 上次成功或尝试同步的时间；引擎按 10–15 分钟增量收信 */
    lastSyncedAt: tsNullable("last_synced_at"),
    /** 已拉取的最大 UID；0 表示还没做过增量 */
    lastUid: integer("last_uid").default(0).notNull(),
  },
  (t) => [index("idx_imap_user").on(t.userId)],
);

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    userId: owner(),
    companyId: text("company_id").default("").notNull(),
    skill: text("skill").default("").notNull(),
    title: text("title").default("新对话").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_conversations_user").on(t.userId)],
);

/** user_id 为冗余列（SQLite 版没有），让 RLS 不必 join conversations */
export const chatRuns = pgTable("chat_runs", {
  id: id(),
  userId: owner().references(() => users.id, { onDelete: "cascade" }),
  conversationId: text("conversation_id")
    .notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("running"),
  detail: text("detail").notNull().default(""),
  stopRequested: boolean("stop_requested").notNull().default(false),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export const chatCallProgress = pgTable("chat_call_progress", {
  id: id(),
  userId: owner().references(() => users.id, { onDelete: "cascade" }),
  runId: text("run_id")
    .notNull()
    .references(() => chatRuns.id, { onDelete: "cascade" }),
  snapshot: jsonb("snapshot").$type<import("../chat-progress").Card>().notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
});

export const messages = pgTable(
  "messages",
  {
    id: id(),
    userId: owner(),
    conversationId: text("conversation_id").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    meta: text("meta").default("{}").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_messages_conv").on(t.conversationId), index("idx_messages_user").on(t.userId)],
);

export const files = pgTable(
  "files",
  {
    id: id(),
    userId: owner(),
    /** 资源所属公司；旧的未归属资源暂留空，新上传必须由接口校验公司。 */
    companyId: text("company_id").default("").notNull(),
    name: text("name").notNull(),
    size: integer("size").notNull(),
    mime: text("mime").default("").notNull(),
    storageKey: text("storage_key").notNull(),
    textExcerpt: text("text_excerpt").default("").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_files_user").on(t.userId), index("idx_files_user_company").on(t.userId, t.companyId)],
);

/** 6 阶段：新线索 / 已联系 / 跟进中 / 报价中 / 成交 / 失败 */
export const customers = pgTable(
  "customers",
  {
    id: id(),
    userId: owner(),
    companyName: text("company_name").notNull(),
    website: text("website").default("").notNull(),
    email: text("email").default("").notNull(),
    /**
     * 这个邮箱的可信度：verified / accept_all / public_found / inferred / unverified（空 = 手工录入未评估）。
     * 只有 verified 允许直接进自动发信队列；public_found（Tavily 网页搜到的）必须人工确认。
     */
    emailConfidence: text("email_confidence").default("").notNull(),
    /**
     * 人工确认邮箱可用的时间（0028）。Hunter 额度用完时走 Tavily，拿到的是 public_found，
     * 系统不自动发；用户在页面上确认过之后记下时间，之后的信就不用再逐封拦。
     */
    emailConfirmedAt: tsNullable("email_confirmed_at"),
    /**
     * 这个邮箱是哪家给的（0050）：hunter / tavily / website / ""。
     * email_confidence 只说“可不可信”，说不清“谁给的”；待确认页要写清「本次由 Tavily 网页兜底」就靠它。
     */
    emailProvider: text("email_provider").default("").notNull(),
    phone: text("phone").default("").notNull(),
    /** "user" = 用户自己改判为合格（0064）：以后重新背调也不会被系统判回不合格 */
    qualifiedBy: text("qualified_by").default("").notNull(),
    /** 公开的 WhatsApp 号码（官网 wa.me 链接、页面上写明的 WhatsApp，或核验过的电话）。0061 */
    whatsapp: text("whatsapp").default("").notNull(),
    country: text("country").default("").notNull(),
    /**
     * 沟通语言（0032）：en/es/de/fr/it/zh。
     * 空 = 按 country 推断（默认）；非空 = 用户为这条线索指定的语言。
     * 真实场景：客户在马德里但一直用英文谈，按国家推断会写西语，必须能覆盖。
     */
    language: text("language").default("").notNull(),
    stage: text("stage").default("新线索").notNull(),
    source: text("source").default("").notNull(),
    notes: text("notes").default("").notNull(),
    updatedAt: ts("updated_at"),
    /** 合并进来的其他邮箱 / 网站（JSON 数组）：合并不丢联系方式，时间线也按这些地址关联邮件（任务 8） */
    emailIssue: text("email_issue").notNull().default(""),
    issueAddress: text("issue_address").notNull().default(""),
    altEmails: text("alt_emails").default("[]").notNull(),
    altWebsites: text("alt_websites").default("[]").notNull(),
    /* ---- 线索来源与可信度（任务包 #5）：只记录“最强证据”的摘要，完整证据在 lead_sources ---- */
    /** 渠道 id（maps / contacts / linkedin …）；空 = 手工或旧采集器 */
    channel: text("channel").default("").notNull(),
    /** 最强证据的原始页面地址（地图条目、官网页、社媒主页…） */
    sourceUrl: text("source_url").default("").notNull(),
    /** high | medium | low；空 = 未评估（手工录入） */
    confidence: text("confidence").default("").notNull(),
    /** JSON 字符串数组，例如 ["海关线索","多渠道命中"] */
    tags: text("tags").default("[]").notNull(),
    /** ICP 匹配度 0–100（背调后的门槛分）；null = 未评分 */
    fitScore: integer("fit_score"),
    /** 分数拆解，中文短句 */
    fitReason: text("fit_reason").default("").notNull(),
    /** 最近一次门槛结果。null = 还没评分 */
    qualified: boolean("qualified"),
    /** 最近一次被采集命中的时间：用于数据新鲜度 / 过期重采 */
    lastSeenAt: tsNullable("last_seen_at"),
    /** 客户自己的 IANA 时区；空则按国家推断 */
    timezone: text("timezone").default("").notNull(),
    contactName: text("contact_name").default("").notNull(),
    /** 最近一封客户回复的意图 */
    replyIntent: text("reply_intent").default("").notNull(),
    lastContactAt: tsNullable("last_contact_at"),
    /** 全局去重：当前归哪个品牌（companies.id）跟进、何时归属；touchedBy 记录接触过的品牌 [{companyId, at}]。 */
    ownerCompanyId: text("owner_company_id").default("").notNull(),
    ownedAt: tsNullable("owned_at"),
    touchedBy: text("touched_by").default("[]").notNull(),
    /** 托管或定时任务写过信 */
    managed: boolean("managed").default(false).notNull(),
  },
  (t) => [index("idx_customers_user").on(t.userId), uniqueIndex("uq_assessment_customer_owner").on(t.userId, t.id)],
);

/** 正式评分历史只追加；原文证据和上下文完整保留，历史任务不跟着后来的评分变化。 */
export const leadAssessments = pgTable("lead_assessments", {
  id: id(), userId: owner(),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  companyId: text("company_id").notNull().references(() => companies.id, { onDelete: "restrict" }),
  campaignId: text("campaign_id").default("").notNull(),
  product: text("product").notNull(), buyerTypes: text("buyer_types").notNull(),
  threshold: integer("threshold").notNull(), score: integer("score").notNull(), qualified: boolean("qualified").notNull(),
  reason: text("reason").notNull(), manual: boolean("manual").default(false).notNull(),
  source: text("source").notNull(), ruleVersion: text("rule_version").notNull(),
  evidenceVersion: text("evidence_version").notNull(), evidence: text("evidence").notNull(), researchSnapshot: text("research_snapshot").notNull(), createdAt: ts("created_at"),
}, t => [foreignKey({ columns: [t.userId, t.customerId], foreignColumns: [customers.userId, customers.id], name: "assessment_customer_owner" }).onDelete("cascade"),
  foreignKey({ columns: [t.userId, t.companyId], foreignColumns: [companies.userId, companies.id], name: "assessment_company_owner" }).onDelete("restrict"),
  index("idx_assessment_context").on(t.userId, t.customerId, t.companyId, t.createdAt),
  check("assessment_score_range", sql`${t.score} between 0 and 100 and ${t.threshold} between 0 and 100`),
  check("assessment_context_required", sql`length(trim(${t.product})) > 0 and jsonb_array_length(${t.buyerTypes}::jsonb) > 0`)]);

/** 同一个客户可服务多个我方公司；看板按这张关系表隔离，不复用会变化的 ownerCompanyId。 */
export const customerCompanyLinks = pgTable(
  "customer_company_links",
  {
    id: id(),
    userId: owner(),
    companyId: text("company_id").notNull().references(() => companies.id, { onDelete: "restrict" }),
    customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
    createdAt: ts("created_at"),
  },
  (t) => [
    uniqueIndex("uq_customer_company_link").on(t.userId, t.companyId, t.customerId),
    index("idx_customer_company_links_company").on(t.userId, t.companyId),
  ],
);

/**
 * 客户事件（任务 8）：创建、阶段变更、备注修改、合并。时间线的“阶段变更”来自这里。
 * 合并时把副客户的事件改挂到主客户，并写一条 merged（payload 含副客户完整快照，保证不丢数据）。
 */
export const customerEvents = pgTable(
  "customer_events",
  {
    id: id(),
    userId: owner(),
    customerId: text("customer_id").notNull(),
    /** created | stage_changed | notes_updated | merged | engine_contacted */
    type: text("type").notNull(),
    payload: text("payload").default("{}").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_customer_events_customer").on(t.userId, t.customerId, t.createdAt)],
);

export const campaigns = pgTable(
  "campaigns",
  {
    id: id(),
    userId: owner(),
    status: text("status").default("draft").notNull(),
    countries: text("countries").default("[]").notNull(),
    buyerTypes: text("buyer_types").default("[]").notNull(),
    keywords: text("keywords").default("").notNull(),
    excluded: text("excluded").default("").notNull(),
    /**
     * 这个任务只推公司哪一条产品线（0044）。
     *
     * 空串 = 沿用公司档案里的全部产品线 —— 老任务是空串，行为跟加这一列之前完全一致。
     * 只有一条产品线时不做国家 × 客户类型 × 品类的乘法，避免 48 个单元上限被瞬间打满、预算翻倍。
     * 取值口径见 `lib/product-lines.ts` 的 `effectiveProduct()`，不要在别处再写一遍回退。
     */
    product: text("product").default("").notNull(),
    budgetMode: text("budget_mode").default("fixed_credits").notNull(),
    budgetValue: integer("budget_value").default(100).notNull(),
    pace: text("pace").default("balanced").notNull(),
    automation: text("automation").default("full").notNull(),
    smtpId: text("smtp_id").default("").notNull(),
    /** 邮箱池（JSON 数组）。为空时退回 smtpId 单邮箱。 */
    smtpIds: text("smtp_ids").default("[]").notNull(),
    dailyCap: integer("daily_cap").default(20).notNull(),
    createdAt: ts("created_at"),
    /** 以下为托管规格字段（0009）。旧列保留兼容，读的时候做归一化。 */
    companyId: text("company_id").default("").notNull(),
    companyName: text("company_name").default("").notNull(),
    productSummary: text("product_summary").default("").notNull(),
    reserveCredits: integer("reserve_credits"),
    capCredits: integer("cap_credits"),
    goalQualifiedLeads: integer("goal_qualified_leads"),
    dailyCapCredits: integer("daily_cap_credits"),
    excludeDomains: text("exclude_domains").default("[]").notNull(),
    /** research | draft | send；空则从 automation 推断 */
    autonomy: text("autonomy").default("").notNull(),
    eventSeq: integer("event_seq").default(0).notNull(),
    creditsSpent: integer("credits_spent").default(0).notNull(),
    qualifiedCount: integer("qualified_count").default(0).notNull(),
    /** 达标后只收尾；分数变化或重启都不能重新找新客户。 */
    finishOnly: boolean("finish_only").default(false).notNull(),
    failureStreak: integer("failure_streak").default(0).notNull(),
    pauseReason: text("pause_reason").default("").notNull(),
    /** 第一次启动的时间，用于运行时长 */
    startedAt: tsNullable("started_at"),
    /** 背调合格线。低于此分不写信、不发送。默认 80。 */
    scoreThreshold: integer("score_threshold").default(80).notNull(),
    /** 本任务启用的采集渠道 JSON 数组。空数组表示用默认组合。 */
    channels: text("channels").default("[]").notNull(),
    /** 市场单元首轮保留已启用的地图采集，即使搜索层已补足线索。 */
    firstRoundMaps: boolean("first_round_maps").default(false).notNull(),
    /**
     * 每个市场国这一轮要翻哪些城市，JSON：{ "US": ["New Jersey", ...], "DE": [...] }。
     * 空对象表示还没生成 —— 那时退回 lib/markets 的静态表。
     * 生成后允许用户在界面上改（改完写这里，轮次跟着新城市数量算）。
     */
    cityPlan: text("city_plan").default("{}").notNull(),
    /**
     * 补邮箱降级状态（0050）。Hunter 额度耗尽、改由网页兜底（Tavily）时写入原因码，
     * 空串 = 没降级。任务照常跑，但这一期间补到的邮箱都是 public_found，必须人工确认才能发。
     * 放在任务上而不是只写日志：用户打开任务页就该看见「现在是什么状态、为什么要我去点确认」。
     */
    emailDegradeReason: text("email_degrade_reason").default("").notNull(),
    emailDegradedAt: tsNullable("email_degraded_at"),
  },
  (t) => [index("idx_campaigns_user").on(t.userId), index("idx_campaigns_status").on(t.status)],
);

/** user_id 为冗余列（SQLite 版没有），让 RLS 不必 join campaigns */
export const campaignEvents = pgTable(
  "campaign_events",
  {
    id: id(),
    userId: owner(),
    campaignId: text("campaign_id").notNull(),
    type: text("type").notNull(),
    payload: text("payload").default("{}").notNull(),
    /** 每个 campaign 内单调递增，供 events?after= 补读 */
    seq: integer("seq").default(0).notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_events_campaign").on(t.campaignId, t.createdAt), index("idx_events_campaign_seq").on(t.campaignId, t.seq)],
);

/** 结构化背调：只用采集证据里真实出现的字段，供写信，不在这里编造 */
export const leadResearches = pgTable(
  "lead_researches",
  {
    id: id(),
    userId: owner(),
    customerId: text("customer_id").notNull(),
    business: text("business").default("").notNull(),
    fitScore: integer("fit_score"),
    fitReasons: text("fit_reasons").default("[]").notNull(),
    contacts: text("contacts").default("[]").notNull(),
    evidence: text("evidence").default("[]").notNull(),
    social: text("social").default("[]").notNull(),
    gaps: text("gaps").default("[]").notNull(),
    /** ready | partial */
    status: text("status").default("partial").notNull(),
    createdAt: ts("created_at"),
    updatedAt: ts("updated_at"),
  },
  (t) => [uniqueIndex("idx_lead_researches_customer").on(t.userId, t.customerId)],
);

/** 国家 × 买家类型。status: pending | skipped | done */
export const campaignUnits = pgTable(
  "campaign_units",
  {
    id: id(),
    userId: owner(),
    campaignId: text("campaign_id").notNull(),
    country: text("country").notNull(),
    buyerType: text("buyer_type").notNull(),
    status: text("status").default("pending").notNull(),
    lastProspectedAt: tsNullable("last_prospected_at"),
    /** 点格子加量：下一轮多处理这么多条，用完递减 */
    boost: integer("boost").default(0).notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [uniqueIndex("idx_campaign_units_key").on(t.userId, t.campaignId, t.country, t.buyerType)],
);

/** 每个 campaign 对每个客户只处理一次，避免重复写信/重复投递 */
export const campaignJobs = pgTable(
  "campaign_jobs",
  {
    id: id(),
    userId: owner(),
    campaignId: text("campaign_id").notNull(),
    customerId: text("customer_id").notNull(),
    assessmentId: text("assessment_id").references(() => leadAssessments.id, { onDelete: "set null" }),
    unitId: text("unit_id").default("").notNull(),
    /** researched | drafted | queued | duplicate | degraded | failed */
    status: text("status").notNull(),
    emailId: text("email_id").default("").notNull(),
    error: text("error").default("").notNull(),
    /** 单封重写的租约和版本，防并发点击及进程中断后永久卡住。 */
    writeToken: text("write_token").default("").notNull(),
    writeStartedAt: tsNullable("write_started_at"),
    writeRevision: integer("write_revision").default(0).notNull(),
    /** 背调资格：true 合格 / false 不合格 / null 还在背调 */
    qualified: boolean("qualified"),
    websiteContactAttempts: integer("website_contact_attempts").default(0).notNull(),
    websiteContactNextAt: tsNullable("website_contact_next_at"),
    score: integer("score"),
    reason: text("reason").default("").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [uniqueIndex("idx_campaign_jobs_lead").on(t.userId, t.campaignId, t.customerId),
    check("campaign_write_revision_nonnegative", sql`${t.writeRevision} >= 0`),
    check("campaign_write_lease_pair", sql`(${t.writeToken} = '' AND ${t.writeStartedAt} IS NULL) OR (${t.writeToken} <> '' AND ${t.writeStartedAt} IS NOT NULL)`)],
);

/** 托管每一轮实际做了事才记一行：线索、写信、排队、积分、结果 */
export const campaignRounds = pgTable(
  "campaign_rounds",
  {
    id: id(),
    userId: owner(),
    campaignId: text("campaign_id").notNull(),
    startedAt: ts("started_at"),
    finishedAt: tsNullable("finished_at"),
    leads: integer("leads").default(0).notNull(),
    researched: integer("researched").default(0).notNull(),
    drafted: integer("drafted").default(0).notNull(),
    queued: integer("queued").default(0).notNull(),
    credits: integer("credits").default(0).notNull(),
    outcome: text("outcome").default("").notNull(),
    summary: text("summary").default("").notNull(),
  },
  (t) => [index("idx_campaign_rounds").on(t.userId, t.campaignId, t.startedAt)],
);

export const scheduledTasks = pgTable(
  "scheduled_tasks",
  {
    id: id(),
    userId: owner(),
    /** 预设 id；自定义任务为空 */
    preset: text("preset").default("").notNull(),
    title: text("title").notNull(),
    description: text("description").default("").notNull(),
    /** 给 AI agent 的自由文本任务指令 */
    prompt: text("prompt").default("").notNull(),
    /** 每天 | 工作日 | 每周 | 每周一…每周日 | 一次 | 按对方工作时间 */
    scheduleLabel: text("schedule_label").default("每天").notNull(),
    /** 当地时间 HH:mm。按对方工作时间时为空，不代表 16:00。 */
    scheduledTime: text("scheduled_time").default("09:00").notNull(),
    /** 下一次触发。按对方工作时间时是下一次按国家扫描，不是某个固定钟点。 */
    runAt: ts("run_at"),
    timezone: text("timezone").default("Asia/Shanghai").notNull(),
    status: text("status").default("active").notNull(),
    createdAt: ts("created_at"),
    /** 自动客户开发的合格线。低于此分不写信。 */
    scoreThreshold: integer("score_threshold").default(80).notNull(),
  },
  (t) => [index("idx_tasks_user").on(t.userId), index("idx_tasks_due").on(t.status, t.runAt)],
);

/**
 * 定时任务的一次时间槽。 (task_id, slot) 唯一：同一槽只跑一次，
 * 多实例同时认领或进程重启都不会再插入第二行。
 */
export const scheduledTaskRuns = pgTable(
  "scheduled_task_runs",
  {
    id: id(),
    userId: owner(),
    taskId: text("task_id").notNull(),
    slot: text("slot").notNull(),
    /** running | retrying | succeeded | failed */
    status: text("status").default("running").notNull(),
    attempt: integer("attempt").default(1).notNull(),
    startedAt: ts("started_at"),
    finishedAt: tsNullable("finished_at"),
    /** 失败后下次允许重试的时间；成功或放弃后为空 */
    nextAttemptAt: tsNullable("next_attempt_at"),
    error: text("error").default("").notNull(),
    summary: text("summary").default("").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [
    uniqueIndex("idx_task_runs_slot").on(t.taskId, t.slot),
    index("idx_task_runs_user").on(t.userId, t.createdAt),
  ],
);

export const emails = pgTable(
  "emails",
  {
    id: id(),
    userId: owner(),
    smtpId: text("smtp_id").default("").notNull(),
    to: text("to_addr").notNull(),
    subject: text("subject").default("").notNull(),
    text: text("body").default("").notNull(),
    status: text("status").default("draft").notNull(),
    scheduledAt: tsNullable("scheduled_at"),
    /** 进入 sending 的时间：超过 10 分钟仍是 sending 视为卡住，worker 标回 unknown（任务 7） */
    sendingAt: tsNullable("sending_at"),
    /** 收件的发件人地址（syncInbox 写入；客户时间线按它关联来信） */
    from: text("from_addr").default("").notNull(),
    messageId: text("message_id").default("").notNull(),
    error: text("error").default("").notNull(),
    createdAt: ts("created_at"),
    /** 同一收件人只保留一封进行中的开发信，空字符串不参与唯一约束 */
    deliveryIssue: text("delivery_issue").default("").notNull(),
    deliveryRevision: integer("delivery_revision").default(0).notNull(),
    deliveryHistory: jsonb("delivery_history").$type<DeliveryAudit[]>().default([]).notNull(),
    deletedAt: tsNullable("deleted_at"),
    idempotencyKey: text("idempotency_key").default("").notNull(),
    /** chat | manual | autopilot | scheduled。只有后两者允许自动排队 */
    origin: text("origin").default("").notNull(),
    /** 已主动确认发送的时间，与草稿的来源分开。内容编辑和签名更新会清除确认。 */
    manualApprovedAt: tsNullable("manual_approved_at"),
    /** 已附在这封信上的签名，用来核对档案变更和预览实际投递内容。 */
    signatureText: text("signature_text").default("").notNull(),
    signatureImageId: text("signature_image_id").default("").notNull(),
    personalization: text("personalization").default("").notNull(),
    researchId: text("research_id").default("").notNull(),
    researchSnapshot: text("research_snapshot").default("").notNull(),
    subjects: text("subjects").default("[]").notNull(),
    /**
     * 三个标题里实际发出去的是第几个（0112）。
     * 老信没有这个概念，默认 0 = 当时固定发的第一个，所以历史数据不会被误解释成「轮换过」。
     */
    subjectVariant: integer("subject_variant").default(0).notNull(),
    /** 模型不可用或输出不合格时为 true，禁止自动发送 */
    degraded: boolean("degraded").default(false).notNull(),
    /** 收件意图：感兴趣/询价/要样品/要目录/暂不需要/拒绝/退订/自动回复/其他 */
    replyIntent: text("reply_intent").default("").notNull(),
    replyIntentDetail: text("reply_intent_detail").default("").notNull(),
    /** 跟进序号：0 首封，1/2 自动跟进 */
    recipientRiskApproved: boolean("recipient_risk_approved").notNull().default(false),
    recipientCheckedAddress: text("recipient_checked_address").default("").notNull(),
    recipientRisk: text("recipient_risk").default("").notNull(),
    bouncedAt: tsNullable("bounced_at"),
    followUpN: integer("follow_up_n").default(0).notNull(),
    parentId: text("parent_id").default("").notNull(),
    /** 确认前的质量分。编造为一票否决，低于 80 不能确认。 */
    qualityScore: integer("quality_score"),
    qualityReport: text("quality_report").default("").notNull(),
    /** 写出这封信的托管任务。暂停或停止时按它收回排队信。 */
    campaignId: text("campaign_id").default("").notNull(),
    /** 以哪个品牌（companies.id）名义写的。跨品牌去重和防撞信用。 */
    companyId: text("company_id").default("").notNull(),
    /** 写出这封信的定时任务。暂停定时任务时按它收回排队信。 */
    scheduledTaskId: text("scheduled_task_id").default("").notNull(),
    /** 回信意图已经推进过客户阶段。入库时不写 replyIntent，避免被当成已处理。 */
    replyProcessedAt: tsNullable("reply_processed_at"),
    /** 按哪一版写作标准写的（v1 = 0055 之前，v2 = 写作标准 v2）。11 月复盘按版本分开统计回复率。 */
    styleVersion: text("style_version").default("v1").notNull(),
    salesStrategy: jsonb("sales_strategy").$type<Partial<OutreachStrategy>>().default({}).notNull(),
    /** 正文语言（en/es/de/fr/it/zh）：按客户国家自动选。发送闸门与质量线按它换口径。 */
    language: text("language").default("en").notNull(),
    /** 同一次调用产出的两封跟进信正文（不自动发，等人工决定）。 */
    follow1: text("follow1").default("").notNull(),
    follow2: text("follow2").default("").notNull(),
    /** 跟进计划 JSON：{follow1:{afterDays,adds}, follow2:{afterDays,adds}} */
    followPlan: text("follow_plan").default("").notNull(),
    /**
     * 这两封跟进「已经人工发过」的时间（0032）。
     * 跟进信不自动发，用户是复制到邮箱里发的；没有这个标记就会重复发同一封。
     * null = 还没发。
     */
    follow1SentAt: tsNullable("follow1_sent_at"),
    follow2SentAt: tsNullable("follow2_sent_at"),
  },
  (t) => [
    index("idx_emails_user").on(t.userId, t.createdAt),
    index("idx_emails_queue").on(t.status, t.scheduledAt),
    index("idx_emails_message_id").on(t.userId, t.messageId),
    index("idx_emails_to").on(t.userId, t.to),
    index("idx_emails_campaign").on(t.userId, t.campaignId, t.status),
    uniqueIndex("idx_emails_idempotency").on(t.userId, t.idempotencyKey).where(sql`${t.idempotencyKey} <> ''`),
    uniqueIndex("idx_emails_message_unique").on(t.userId, t.messageId).where(sql`${t.messageId} <> ''`),
    check("ck_email_delivery_issue", sql`${t.deliveryIssue} in ('', 'blocked', 'unknown', 'failed')`),
    check("ck_email_delivery_revision", sql`${t.deliveryRevision} >= 0`),
    check("ck_email_delivery_history", sql`jsonb_typeof(${t.deliveryHistory}) = 'array'`),
    check("emails_sales_strategy_object", sql`jsonb_typeof(${t.salesStrategy}) = 'object'`),
    check("emails_style_version_known", sql`${t.styleVersion} in ('v1', 'v2', 'v3', 'v4', 'v5')`),
    check("emails_subject_variant_range", sql`${t.subjectVariant} between 0 and 2`),
  ],
);

export const collectors = pgTable(
  "collectors",
  {
    id: id(),
    userId: owner(),
    name: text("name").notNull(),
    kind: text("kind").notNull(), // maps | contacts | content
    actor: text("actor").notNull(),
    taskId: text("task_id").default("").notNull(),
    ready: boolean("ready").default(false).notNull(),
    keywords: text("keywords").default("").notNull(),
    location: text("location").default("").notNull(),
    urls: text("urls").default("").notNull(),
    limit: integer("limit").default(5).notNull(),
    /** 美元预算，允许 0.1 这样的小数（SQLite 动态类型下 integer 列也能存小数，Postgres 不行） */
    budget: doublePrecision("budget").default(1).notNull(),
  },
  (t) => [index("idx_collectors_user").on(t.userId)],
);

export const runs = pgTable(
  "runs",
  {
    id: id(),
    userId: owner(),
    collectorId: text("collector_id").default("").notNull(),
    taskId: text("task_id").notNull(),
    kind: text("kind").default("maps").notNull(),
    status: text("status").default("RUNNING").notNull(),
    datasetId: text("dataset_id").default("").notNull(),
    budget: doublePrecision("budget").default(1).notNull(),
    input: text("input").default("{}").notNull(),
    imported: boolean("imported").default(false).notNull(),
    importedCount: integer("imported_count").default(0).notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_runs_user").on(t.userId)],
);

export const suppressed = pgTable(
  "suppressed",
  {
    id: id(),
    userId: owner(),
    email: text("email").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [uniqueIndex("idx_suppressed_user_email").on(t.userId, t.email)],
);

export const creditPackages = pgTable("credit_packages", {
  id: id(),
  name: text("name").notNull(),
  credits: integer("credits").notNull(),
  priceCents: integer("price_cents").notNull(),
  active: boolean("active").default(true).notNull(),
});

export const orders = pgTable(
  "orders",
  {
    id: id(),
    userId: owner(),
    packageId: text("package_id").notNull(),
    credits: integer("credits").notNull(),
    priceCents: integer("price_cents").notNull(),
    method: text("method").default("wechat").notNull(),
    /** 状态机：pending → paid；金额不符等异常进入 review，人工处理 */
    status: text("status").default("pending").notNull(),
    createdAt: ts("created_at"),
    paidAt: tsNullable("paid_at"),
    /** 支付平台交易号（微信 transaction_id / 支付宝 trade_no） */
    providerTradeNo: text("provider_trade_no").default("").notNull(),
    /** 平台回调里实际支付的金额（分），用于对账 */
    paidAmountCents: integer("paid_amount_cents"),
    /** 微信 Native 下单返回的二维码链接 */
    codeUrl: text("code_url").default("").notNull(),
  },
  (t) => [
    index("idx_orders_user").on(t.userId),
    uniqueIndex("idx_orders_provider_trade").on(t.method, t.providerTradeNo).where(sql`${t.providerTradeNo} <> ''`),
  ],
);

/**
 * 支付回调流水（系统表，不属于任何租户）：
 * - (provider, event_id) 唯一：同一条通知重复推送只处理一次
 * - 记录每次回调的处理结果，便于对账和排查
 */
export const paymentNotifications = pgTable(
  "payment_notifications",
  {
    id: id(),
    provider: text("provider").notNull(),
    eventId: text("event_id").notNull(),
    orderId: text("order_id").default("").notNull(),
    providerTradeNo: text("provider_trade_no").default("").notNull(),
    amountCents: integer("amount_cents"),
    tradeState: text("trade_state").default("").notNull(),
    /** accepted | duplicate | ignored | review */
    result: text("result").notNull(),
    reason: text("reason").default("").notNull(),
    bodySha256: text("body_sha256").default("").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [uniqueIndex("idx_payment_notifications_event").on(t.provider, t.eventId)],
);

export const transactions = pgTable(
  "transactions",
  {
    id: id(),
    userId: owner(),
    kind: text("kind").notNull(), // recharge | redeem | spend
    delta: integer("delta").notNull(),
    balanceAfter: integer("balance_after").notNull(),
    note: text("note").default("").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_transactions_user").on(t.userId, t.createdAt)],
);

export const redeemCodes = pgTable("redeem_codes", {
  id: id(),
  code: text("code").notNull().unique(),
  credits: integer("credits").notNull(),
  usedBy: text("used_by").default("").notNull(),
  usedAt: tsNullable("used_at"),
  createdAt: ts("created_at"),
});

/** 后台 worker 租约：保证多副本/误启动时同一时刻只有一个 worker 在跑 tick */
export const workerLeases = pgTable("worker_leases", {
  name: text("name").primaryKey(),
  holder: text("holder").notNull(),
  expiresAt: ts("expires_at"),
});

/**
 * AI 工具调用的人机确认（任务 6）。write/paid 级别的工具执行前写一条 pending，
 * 前端回传 approved/rejected；60s 未响应由聊天流把它置为 expired（视为拒绝）。
 * 放在数据库而不是进程内存：确认请求即使落到另一个 app 实例也能生效。
 */
export const toolConfirmations = pgTable(
  "tool_confirmations",
  {
    id: id(),
    userId: owner(),
    conversationId: text("conversation_id").notNull(),
    callId: text("call_id").notNull(),
    tool: text("tool").notNull(),
    args: text("args").default("{}").notNull(),
    risk: text("risk").notNull(),
    /** pending | approved | rejected | expired | aborted */
    status: text("status").default("pending").notNull(),
    createdAt: ts("created_at"),
    expiresAt: ts("expires_at"),
    decidedAt: tsNullable("decided_at"),
  },
  (t) => [uniqueIndex("idx_tool_confirm_call").on(t.userId, t.callId)],
);

/**
 * 公告（任务 11）：全局表，运营手工插入；租户角色只读。
 *   level: info | warning | critical
 */
export const announcements = pgTable(
  "announcements",
  {
    id: id(),
    title: text("title").notNull(),
    body: text("body").default("").notNull(),
    level: text("level").default("info").notNull(),
    active: boolean("active").default(true).notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_announcements_active").on(t.active, t.createdAt)],
);

/** 用户关闭公告的记录（租户表，RLS）；(announcement_id, user_id) 唯一，重复关闭幂等 */
export const announcementDismissals = pgTable(
  "announcement_dismissals",
  {
    id: id(),
    announcementId: text("announcement_id").notNull(),
    userId: owner(),
    createdAt: ts("created_at"),
  },
  (t) => [uniqueIndex("idx_dismissals_unique").on(t.announcementId, t.userId)],
);

/* ---------------- 动态 actor 工具集（任务包 #5） ---------------- */

/**
 * 每次 call_actor 一行：参数、预算、预估/实际花费、原始数据集快照、导入结果。
 * status：STARTING（已预留预算，尚未拿到平台 run id）| READY | RUNNING | SUCCEEDED | FAILED | ABORTED | TIMED-OUT
 *        | START_FAILED（平台拒绝启动，不计费）
 * 线索通过 lead_sources.run_id 指回这里，做到“哪次运行、哪个 actor、什么参数”可追溯。
 */
export const actorRuns = pgTable(
  "actor_runs",
  {
    id: id(),
    userId: owner(),
    /** 平台侧的 run id（启动成功后才有） */
    providerRunId: text("provider_run_id").default("").notNull(),
    actorId: text("actor_id").notNull(),
    channel: text("channel").default("").notNull(),
    /** 发起方：chat（AI 工具，需确认）| manual（页面按钮，需确认） */
    origin: text("origin").default("chat").notNull(),
    conversationId: text("conversation_id").default("").notNull(),
    callId: text("call_id").default("").notNull(),
    status: text("status").default("STARTING").notNull(),
    /** 校验之后真正提交给 actor 的输入（JSON） */
    input: text("input").default("{}").notNull(),
    /** 渠道级参数（run_channel 用；降级换备用 actor 时据此重建输入） */
    params: text("params").default("{}").notNull(),
    budgetUsd: doublePrecision("budget_usd").default(0).notNull(),
    estimatedUsd: doublePrecision("estimated_usd").default(0).notNull(),
    /** 平台回报的实际花费；运行中为 null */
    actualUsd: doublePrecision("actual_usd"),
    datasetId: text("dataset_id").default("").notNull(),
    itemCount: integer("item_count").default(0).notNull(),
    /** 原始数据集快照（截断到前 N 条 / N 字节），用于复现与审计 */
    rawSample: text("raw_sample").default("[]").notNull(),
    rawTruncated: boolean("raw_truncated").default(false).notNull(),
    importedAdded: integer("imported_added").default(0).notNull(),
    importedUpdated: integer("imported_updated").default(0).notNull(),
    imported: boolean("imported").default(false).notNull(),
    error: text("error").default("").notNull(),
    /** 降级：本次运行是哪次失败运行的备用重试 */
    fallbackOf: text("fallback_of").default("").notNull(),
    /** 这次 run 用的是哪个 API 账户（api_provider_accounts.id）：账户级并发与费用按它核对 */
    apiAccountId: text("api_account_id").default("").notNull(),
    /**
     * 排队开始时刻（0060）。并发满、真的进过等待循环才有值，排队时长 = created_at - queued_at。
     * 为空 = 没排队（新数据）或当时没记录（历史数据，统计时算「未知」，不拿响应耗时顶替）。
     */
    queuedAt: tsNullable("queued_at"),
    createdAt: ts("created_at"),
    finishedAt: tsNullable("finished_at"),
  },
  (t) => [
    index("idx_actor_runs_user").on(t.userId, t.createdAt),
    index("idx_actor_runs_status").on(t.status),
    index("idx_actor_runs_api_account").on(t.apiAccountId, t.status),
  ],
);

/**
 * 官网抓取结果缓存（按租户 + 域名）。托管每轮都会遇到同一批官网，
 * 没有缓存就等于每轮把同样的站重抓一遍。默认 24 小时。
 *
 * `kind` 把两类缓存放进同一张表：
 *  - `crawl`：官网正文（domain = 注册域，去 www）；
 *  - `robots`：该主机的 robots.txt 原文（domain = 主机名，含 www）。
 * 分开存是因为 robots 判的是「这个主机让不让抓」，www 与裸域可能是两套规则。
 */
export const crawlCache = pgTable(
  "crawl_cache",
  {
    id: id(),
    userId: owner(),
    /** crawl = 官网抓取结果；robots = robots.txt 规则 */
    kind: text("kind").default("crawl").notNull(),
    /** kind=crawl 时是注册域（去 www）；kind=robots 时是主机名 */
    domain: text("domain").notNull(),
    /** 抓到的页面数组（与 actor runs 的 items 同形状）；失败缓存时为空数组 */
    items: text("items").default("[]").notNull(),
    pageCount: integer("page_count").default(0).notNull(),
    chars: integer("chars").default(0).notNull(),
    /** 成功时为空串；失败时是 CrawlCode（dead / non_html / too_short …），命中就直接不再抓 */
    code: text("code").default("").notNull(),
    /** kind=robots 时存 robots.txt 原文（空串 = 明确没有这个文件）；解析放在读取时做 */
    body: text("body").default("").notNull(),
    fetchedAt: ts("fetched_at"),
    expiresAt: ts("expires_at"),
  },
  (t) => [uniqueIndex("idx_crawl_cache_kind_domain").on(t.userId, t.kind, t.domain), index("idx_crawl_cache_expiry").on(t.expiresAt)],
);

/**
 * 线索证据：一家公司每被一个渠道命中一次就有一行。customers 上只保留最强一条的摘要。
 * evidence 是原始字段快照（截断），fields 记录这条证据贡献了哪些字段。
 */
export const leadSources = pgTable(
  "lead_sources",
  {
    id: id(),
    userId: owner(),
    customerId: text("customer_id").notNull(),
    /** actor_runs.id（新工具集）或 runs.id（旧采集器） */
    runId: text("run_id").default("").notNull(),
    actorId: text("actor_id").default("").notNull(),
    channel: text("channel").notNull(),
    sourceUrl: text("source_url").default("").notNull(),
    evidence: text("evidence").default("{}").notNull(),
    fields: text("fields").default("[]").notNull(),
    confidence: text("confidence").default("low").notNull(),
    tags: text("tags").default("[]").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [
    index("idx_lead_sources_customer").on(t.userId, t.customerId),
    uniqueIndex("idx_lead_sources_unique").on(t.userId, t.customerId, t.runId, t.sourceUrl),
  ],
);

/** 用户自己加入目录的 actor（填 actor id 即可） */
export const userActors = pgTable(
  "user_actors",
  {
    id: id(),
    userId: owner(),
    actorId: text("actor_id").notNull(),
    channel: text("channel").default("custom").notNull(),
    label: text("label").default("").notNull(),
    note: text("note").default("").notNull(),
    /** 输入模板（JSON），call_actor 时作为默认值与模型参数合并 */
    inputTemplate: text("input_template").default("{}").notNull(),
    /** 预估单价（美元/条），未知为 0 */
    unitUsd: doublePrecision("unit_usd").default(0).notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [uniqueIndex("idx_user_actors_unique").on(t.userId, t.actorId)],
);

/** 注册邮箱验证码（全局表，不属于任何租户）。只存哈希，验证成功或过期后作废。 */
export const emailCodes = pgTable(
  "email_codes",
  {
    id: id(),
    email: text("email").notNull(),
    purpose: text("purpose").default("register").notNull(),
    codeHash: text("code_hash").notNull(),
    ip: text("ip").default("").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    expiresAt: ts("expires_at"),
    createdAt: ts("created_at"),
  },
  (t) => [index("idx_email_codes_email").on(t.email, t.createdAt), index("idx_email_codes_ip").on(t.ip, t.createdAt)],
);

export const rewriteBatches = pgTable("rewrite_batches", {
  companyId: text("company_id").notNull().references(() => companies.id),
  id: id(), userId: owner().references(() => users.id), campaignId: text("campaign_id").notNull().references(() => campaigns.id),
  customerIds: text("customer_ids").notNull(), requested: integer("requested").notNull(),
  processed: integer("processed").default(0).notNull(), created: integer("created").default(0).notNull(),
  status: text("status").default("pending").notNull(), error: text("error").default("").notNull(),
  updatedAt: ts("updated_at"),
});

/* ---------------- API管理中心（0051） ----------------
 *
 * 这些是平台级配置表：管理员维护，不带 user_id、不走 RLS。
 * 租户私有账户用 owner_scope='tenant' + tenant_id 隔离，调度时按租户过滤。
 * 详情见 docs/API-CENTER.md 与 lib/api-center/*。
 */

export const apiProviders = pgTable("api_providers", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  /** search | actor | llm | image | crawler */
  kind: text("kind").default("search").notNull(),
  /** credit | usd | request | token | neuron */
  unit: text("unit").default("request").notNull(),
  unitPriceUsd: doublePrecision("unit_price_usd").default(0).notNull(),
  /** 单价是否已按官方账单核实；false 时界面上金额只作参考 */
  priceVerified: boolean("price_verified").default(false).notNull(),
  quotaPeriod: text("quota_period").default("month").notNull(),
  capabilities: text("capabilities").default("[]").notNull(),
  schedulingPolicy: text("scheduling_policy").default("priority").notNull(),
  enabled: boolean("enabled").default(true).notNull(),
  note: text("note").default("").notNull(),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
});

export const apiProviderAccounts = pgTable("api_provider_accounts", {
  id: id(),
  providerId: text("provider_id").notNull().references(() => apiProviders.id, { onDelete: "restrict" }),
  /** platform = 平台共享账户；tenant = 租户私有账户 */
  ownerScope: text("owner_scope").default("platform").notNull(),
  tenantId: text("tenant_id").default("").notNull(),
  name: text("name").notNull(),
  externalAccountId: text("external_account_id").default("").notNull(),
  /** 同一真实余额的不同 Key 填相同组；空串按官方 externalAccountId 或本账户归组。 */
  quotaGroup: text("quota_group").default("").notNull(),
  /** 同供应商每计费单位的已核实美元成本；null = 未知，0 = 免费。 */
  unitCostUsd: doublePrecision("unit_cost_usd"),
  /** JSON 接口名白名单；[] = 不额外限制。 */
  allowedOperations: text("allowed_operations").default("[]").notNull(),
  /** 密钥指纹（sha256 前 16 位）：同一供应商下同指纹视为同一账户，拒绝重复添加 */
  accountFingerprint: text("account_fingerprint").default("").notNull(),
  priority: integer("priority").default(100).notNull(),
  /** active | paused | quota_exhausted | insufficient_balance | auth_failed | cooldown | unverified */
  status: text("status").default("active").notNull(),
  /** healthy | degraded | down */
  health: text("health").default("healthy").notNull(),
  plan: text("plan").default("").notNull(),
  monthlyBudgetUsd: doublePrecision("monthly_budget_usd"),
  dailyBudgetUsd: doublePrecision("daily_budget_usd"),
  quotaTotal: doublePrecision("quota_total"),
  quotaUsed: doublePrecision("quota_used").default(0).notNull(),
  quotaUnit: text("quota_unit").default("").notNull(),
  /** official | ledger | manual | unknown */
  quotaSource: text("quota_source").default("manual").notNull(),
  quotaPeriodStart: tsNullable("quota_period_start"),
  quotaResetAt: tsNullable("quota_reset_at"),
  quotaSyncedAt: tsNullable("quota_synced_at"),
  monthKey: text("month_key").default("").notNull(),
  monthUsedUsd: doublePrecision("month_used_usd").default(0).notNull(),
  dayKey: text("day_key").default("").notNull(),
  dayUsedUsd: doublePrecision("day_used_usd").default(0).notNull(),
  /** 0 = 不限（按供应商默认值处理） */
  maxConcurrency: integer("max_concurrency").default(0).notNull(),
  memoryMb: integer("memory_mb").default(0).notNull(),
  lastSuccessAt: tsNullable("last_success_at"),
  lastFailureAt: tsNullable("last_failure_at"),
  lastError: text("last_error").default("").notNull(),
  cooldownUntil: tsNullable("cooldown_until"),
  notes: text("notes").default("").notNull(),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
}, (t) => [
  check("api_account_cost_nonnegative", sql`${t.unitCostUsd} is null or (${t.unitCostUsd} >= 0 and ${t.unitCostUsd} < 'Infinity'::float8)`),
  check("api_account_operations_array", sql`jsonb_typeof(${t.allowedOperations}::jsonb) = 'array'`),
  uniqueIndex("uq_api_account_fingerprint").on(t.providerId, t.accountFingerprint).where(sql`${t.accountFingerprint} <> ''`),
  index("idx_api_accounts_provider").on(t.providerId, t.status, t.priority),
  index("idx_api_accounts_tenant").on(t.tenantId),
]);

/** 一个账户只对应一个当前有效密钥；删除账户时凭据级联删除，账本与历史保留 */
export const apiCredentials = pgTable("api_credentials", {
  id: id(),
  accountId: text("account_id").notNull().unique().references(() => apiProviderAccounts.id, { onDelete: "cascade" }),
  cipher: text("cipher").notNull(),
  /** 末四位提示，前端只显示这个，永不返回原文 */
  hint: text("hint").default("").notNull(),
  createdAt: ts("created_at"),
  rotatedAt: tsNullable("rotated_at"),
});

/** 官方额度同步历史：显示"官方确认 / 本地估算 / 人工设置 / 无法确认"时读最近一条 */
export const apiAccountLeases = pgTable("api_account_leases", {
  id: id(),
  providerId: text("provider_id").notNull().references(() => apiProviders.id, { onDelete: "restrict" }),
  accountId: text("account_id").notNull().references(() => apiProviderAccounts.id, { onDelete: "cascade" }),
  groupKey: text("group_key").notNull(),
  operation: text("operation").notNull(),
  resourceId: text("resource_id").default("").notNull(),
  state: text("state").default("reserved").notNull(),
  expiresAt: ts("expires_at"),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
}, (t) => [
  check("api_lease_state", sql`${t.state} in ('reserved','settled','released','unknown')`),
  check("api_lease_operation", sql`length(trim(${t.operation})) > 0`),
  index("idx_api_leases_group").on(t.providerId, t.groupKey, t.state),
  index("idx_api_leases_resource").on(t.providerId, t.resourceId),
]);

export const apiAccountBlocks = pgTable("api_account_blocks", {
  id: id(),
  accountId: text("account_id").notNull().references(() => apiProviderAccounts.id, { onDelete: "cascade" }),
  operation: text("operation").notNull(),
  reason: text("reason").notNull(),
  until: tsNullable("until"),
  createdAt: ts("created_at"),
}, (t) => [uniqueIndex("uq_api_account_block").on(t.accountId, t.operation)]);

export const apiQuotaSnapshots = pgTable("api_quota_snapshots", {
  id: id(),
  accountId: text("account_id").notNull().references(() => apiProviderAccounts.id, { onDelete: "cascade" }),
  source: text("source").default("unknown").notNull(),
  quotaTotal: doublePrecision("quota_total"),
  quotaUsed: doublePrecision("quota_used").default(0).notNull(),
  quotaUnit: text("quota_unit").default("").notNull(),
  resetAt: tsNullable("reset_at"),
  createdAt: ts("created_at"),
}, (t) => [index("idx_api_snapshots_account").on(t.accountId, t.createdAt)]);

/** 额度账本：reserve 预留 → consume 结算 / refund 冲正。金额只追加，不物理删除 */
export const apiUsageLedger = pgTable("api_usage_ledger", {
  id: id(),
  accountId: text("account_id").default("").notNull(),
  providerId: text("provider_id").notNull(),
  tenantId: text("tenant_id").default("").notNull(),
  campaignId: text("campaign_id").default("").notNull(),
  stepId: text("step_id").default("").notNull(),
  requestId: text("request_id").default("").notNull(),
  kind: text("kind").notNull(),
  unit: text("unit").default("credit").notNull(),
  amount: doublePrecision("amount").default(0).notNull(),
  usd: doublePrecision("usd").default(0).notNull(),
  note: text("note").default("").notNull(),
  createdAt: ts("created_at"),
}, (t) => [
  index("idx_api_ledger_budget").on(t.providerId, t.createdAt),
  index("idx_api_ledger_campaign").on(t.campaignId, t.createdAt),
  index("idx_api_ledger_request").on(t.requestId),
]);

/** 每次外部请求一行：把「没结果 / 额度用完 / 服务故障」分开记，重试不重复记账 */
export const apiRequestAttempts = pgTable("api_request_attempts", {
  id: id(),
  idempotencyKey: text("idempotency_key").default("").notNull(),
  providerId: text("provider_id").notNull(),
  accountId: text("account_id").default("").notNull(),
  tenantId: text("tenant_id").default("").notNull(),
  campaignId: text("campaign_id").default("").notNull(),
  stepId: text("step_id").default("").notNull(),
  status: text("status").notNull(),
  errorKind: text("error_kind").default("").notNull(),
  httpStatus: integer("http_status").default(0).notNull(),
  units: doublePrecision("units").default(0).notNull(),
  costUsd: doublePrecision("cost_usd").default(0).notNull(),
  resultCount: integer("result_count").default(0).notNull(),
  ms: integer("ms").default(0).notNull(),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
}, (t) => [
  uniqueIndex("uq_api_attempt_idem").on(t.idempotencyKey).where(sql`${t.idempotencyKey} <> ''`),
  index("idx_api_attempts_recent").on(t.createdAt),
]);

export const apiRoutingPolicies = pgTable("api_routing_policies", {
  id: id(),
  /** provider = 该供应商的账户调度策略；step = 某个业务步骤的主/备供应商 */
  scope: text("scope").notNull(),
  scopeKey: text("scope_key").notNull(),
  primaryProvider: text("primary_provider").default("").notNull(),
  fallbackProvider: text("fallback_provider").default("").notNull(),
  policy: text("policy").default("priority").notNull(),
  note: text("note").default("").notNull(),
  updatedAt: ts("updated_at"),
}, (t) => [uniqueIndex("uq_api_policy_scope").on(t.scope, t.scopeKey)]);

/** 告警：dedupe_key 唯一，同一问题反复出现只累加次数，不刷屏 */
export const apiAlerts = pgTable("api_alerts", {
  id: id(),
  dedupeKey: text("dedupe_key").notNull().unique(),
  providerId: text("provider_id").default("").notNull(),
  accountId: text("account_id").default("").notNull(),
  level: integer("level").notNull(),
  code: text("code").notNull(),
  title: text("title").notNull(),
  detail: text("detail").default("").notNull(),
  campaignId: text("campaign_id").default("").notNull(),
  status: text("status").default("open").notNull(),
  occurrences: integer("occurrences").default(1).notNull(),
  firstSeenAt: ts("first_seen_at"),
  lastSeenAt: ts("last_seen_at"),
  resolvedAt: tsNullable("resolved_at"),
}, (t) => [index("idx_api_alerts_open").on(t.status, t.level, t.lastSeenAt)]);

/** 获客成本归因：一次请求的费用只进账本一次，这里只按结果分摊到具体客户/邮箱/决策人 */
export const apiCostAttributions = pgTable("api_cost_attributions", {
  id: id(),
  tenantId: text("tenant_id").default("").notNull(),
  campaignId: text("campaign_id").default("").notNull(),
  stepId: text("step_id").default("").notNull(),
  providerId: text("provider_id").notNull(),
  accountId: text("account_id").default("").notNull(),
  requestId: text("request_id").default("").notNull(),
  kind: text("kind").notNull(),
  entityId: text("entity_id").default("").notNull(),
  country: text("country").default("").notNull(),
  costUsd: doublePrecision("cost_usd").default(0).notNull(),
  createdAt: ts("created_at"),
}, (t) => [
  index("idx_api_cost_window").on(t.createdAt),
  index("idx_api_cost_campaign").on(t.campaignId, t.createdAt),
  uniqueIndex("uq_api_cost_entity").on(t.kind, t.entityId, t.requestId).where(sql`${t.entityId} <> '' AND ${t.requestId} <> ''`),
]);

/**
 * 批量起草服务端队列（0119，见 drizzle/0057_batch_draft_queue.sql）。
 *
 * 浏览器只负责建任务、看进度、点停止；真正的推进交给 lib/engine.ts 的 tick。
 * 这样关掉页面任务也不会停，也不再有「前端等 16 秒就放弃、用户手动反复点」的问题。
 */
export const batchDraftJobs = pgTable(
  "batch_draft_jobs",
  {
    id: id(),
    userId: owner(),
    companyId: text("company_id").notNull(),
    /** auto | website_apify | directory */
    researchMode: text("research_mode").default("auto").notNull(),
    /** running | stopped | done */
    status: text("status").default("running").notNull(),
    /** 本批次允许花在平台补查上的美元上限；用完后剩余客户自动降级为名录模式 */
    budgetCapUsd: doublePrecision("budget_cap_usd").default(0).notNull(),
    createdAt: ts("created_at"),
    updatedAt: ts("updated_at"),
  },
  (t) => [index("idx_batch_jobs_user").on(t.userId, t.status)],
);

export const batchDraftItems = pgTable(
  "batch_draft_items",
  {
    id: id(),
    userId: owner(),
    jobId: text("job_id").notNull(),
    customerId: text("customer_id").notNull(),
    /** pending | drafted | skipped | failed */
    status: text("status").default("pending").notNull(),
    reason: text("reason").default("").notNull(),
    mailId: text("mail_id").default("").notNull(),
    researchOutcome: text("research_outcome").default("").notNull(),
    updatedAt: ts("updated_at"),
  },
  (t) => [
    uniqueIndex("uq_batch_items_job_customer").on(t.jobId, t.customerId),
    index("idx_batch_items_pending").on(t.jobId, t.status),
  ],
);

/**
 * 批次成员（0124 / Task5）。
 *
 * 为什么不是客户行上的全局 flag：同一家公司可能同时属于 A 品牌的专用批次、又在 B 品牌正常跑。
 * 全局 flag 会把这家在所有品牌下一起拦掉（上一版就是这样，被 Codex 判为反向隔离）。
 * 这里以（company_id, batch_id, customer_id）为唯一键：隔离只看「当前品牌 + 当前批次」。
 */
export const batchMemberships = pgTable(
  "batch_memberships",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    companyId: text("company_id").notNull(),
    batchId: text("batch_id").notNull(),
    customerId: text("customer_id").notNull(),
    /** 目前只有 tavily_only */
    mode: text("mode").notNull(),
    /** new | researching | researched | drafting | drafted | insufficient | held */
    stage: text("stage").notNull().default("new"),
    /** 导入时保存的切入点（task4 逐条核验过的原文） */
    cutpoint: text("cutpoint").notNull().default(""),
    platformId: text("platform_id").notNull().default(""),
    sourceRow: text("source_row").notNull().default(""),
    sourceSheet: text("source_sheet").notNull().default(""),
    sourceFile: text("source_file").notNull().default(""),
    /** 相关度（高/中），导入时原样保存 */
    relevance: text("relevance").notNull().default(""),
    /** 该公司的候选邮箱（JSON），用于「一家一封、优选一个地址」 */
    emailCandidates: text("email_candidates").notNull().default("[]"),
    /** 投递风险/用途提示（JSON），照常提示人工确认 */
    riskFlags: text("risk_flags").notNull().default("[]"),
    /** 来源细节（JSON：原 xlsx / 工作表 / 实际行 / 原表行 / 派生 sheet 文件 / 清单与表哈希） */
    sourceMeta: text("source_meta").notNull().default("{}"),
    /** Tavily 证据（JSON：summary/sources/fetchedAt）—— 重启可复用，不再重复付费 */
    evidence: text("evidence").notNull().default(""),
    emailId: text("email_id").notNull().default(""),
    createdAt: ts("created_at"),
    updatedAt: ts("updated_at"),
  },
  (t) => [
    uniqueIndex("batch_memberships_key").on(t.companyId, t.batchId, t.customerId),
    index("batch_memberships_pick").on(t.userId, t.companyId, t.batchId, t.stage),
  ],
);

/** 人工“批量背调”任务（0059）。summary 口径见 lib/customer-batch-research-types.ts。 */
export const batchResearchJobs = pgTable("batch_research_jobs", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  companyId: text("company_id").notNull(),
  /** 选中集合指纹：同品牌同选择的活跃任务复用，防并发点击重复付费 */
  selectionKey: text("selection_key").notNull(),
  /** running | stopping | stopped | done */
  status: text("status").notNull().default("running"),
  total: integer("total").notNull().default(0),
  draftOptIn: boolean("draft_opt_in").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("batch_research_jobs_active").on(t.companyId, t.selectionKey, t.status),
  uniqueIndex("batch_research_jobs_owner_key").on(t.id, t.userId, t.companyId),
  check("batch_research_jobs_status", sql`${t.status} in ('running','stopping','stopped','done')`),
]);

export const batchResearchItems = pgTable("batch_research_items", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  companyId: text("company_id").notNull(),
  jobId: text("job_id").notNull(),
  customerId: text("customer_id").notNull(),
  membershipId: text("membership_id"),
  /** pending|running|waiting|succeeded|reused|insufficient|failed|held|skipped|unknown|cancelled */
  status: text("status").notNull().default("pending"),
  reason: text("reason").notNull().default(""),
  reused: boolean("reused").notNull().default(false),
  attempts: integer("attempts").notNull().default(0),
  /** 冷却结束时间（仅 waiting 有意义） */
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  /** 起草阶段产出的邮件 id（幂等恢复用；null = 尚未起草） */
  emailId: text("email_id"),
  /** 乐观版本：每次 claim +1，结算必须带同一 revision（同毫秒也不会串） */
  revision: integer("revision").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("batch_research_items_key").on(t.companyId, t.jobId, t.customerId),
  index("batch_research_items_job_status").on(t.jobId, t.status),
  foreignKey({ columns: [t.jobId, t.userId, t.companyId], foreignColumns: [batchResearchJobs.id, batchResearchJobs.userId, batchResearchJobs.companyId], name: "batch_research_items_job_owner_fk" }).onDelete("cascade"),
]);
