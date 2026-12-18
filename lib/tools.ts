import { hasDeliveryAttempt } from "./email-queries";
import { FOLLOWUP_DISABLED, isAutomaticFollowUp } from "@/lib/followup";
import { checkRecipient } from "@/lib/recipient-check";
import { mailboxLimit } from "./mail-safety";
import { schema } from "@/lib/db";
import { webFindCompanies } from "@/lib/chat-web-find";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { tenant } from "@/lib/tenancy";
import type { ToolDef } from "@/lib/ai";
import { sentAtFrom } from "@/lib/mail";
import { enqueueEmail } from "./mail-queue";
import { startOfZonedDay } from "@/lib/autopilot/send-time";
import { ensureCollectors, apify, inputFor } from "@/lib/collectors";
import { searchActors, getActorDetail, ProviderError } from "@/lib/actors/provider";
import { schemaToParams } from "@/lib/actors/schema";
import { CHANNELS, channelOfActor, recommendChannels, specOf, type ChannelParams } from "@/lib/actors/catalog";
import { executePlan, planCall, planChannel, planNote, refreshActorRun, summarize } from "@/lib/actors/runs";
import { actorLimits, usageOf } from "@/lib/actors/budget";
import { apifyCapacity } from "@/lib/actors/capacity";
import { findEmailsForLeads } from "@/lib/chat-email-lookup";
import { generateImage, imageGenReadyNow, IMAGE_MODEL_LABEL, IMAGE_NOT_CONFIGURED, normalizeAspect } from "@/lib/image-gen";
import { saveFileBytes } from "@/lib/files-store";
import { tsParam } from "@/lib/sql-time";
import { validateChatDraft } from "@/lib/write-email";
import { junkMailboxReason } from "@/lib/email-kind";
import { factCorpus } from "@/lib/fact-corpus";
import { languageOfLead } from "@/lib/mail-language";
import { customerIdsForCompany, linkCustomerToCompany } from "@/lib/customer-company-links";
import { encodeProfileList, parseProfileList, withProfileArrays } from "@/lib/company-profile";
import { buildMarketPlan } from "@/lib/market-plan";
import { assessCustomer } from "@/lib/customer-assessment";
import { loadResearchSources, saveResearch } from "@/lib/research";
import { clampThreshold } from "@/lib/lead-score";
import { companyForStandaloneDraft, companyForTool, manualMailboxBlock } from "@/lib/company-bind";
import { applyCompanySignature, checkOutreachSignature } from "@/lib/outreach-signature";
import { draftPersonalized } from "@/lib/autopilot/pipeline";
import { selfCrawl } from "@/lib/actors/self-crawl";
import { publicWebsite } from "@/lib/autopilot/prospect";

export type ToolCtx = {
  userId: string;
  conversationId: string;
  companyId?: string;
  callId?: string;
  signal?: AbortSignal;
  onProgress?: (p:import("./chat-progress").Progress)=>Promise<void>;
  /** scheduled：自动任务模式，允许 queue_email；缺省为对话模式 */
  mode?: "chat" | "scheduled";
  timezone?: string;
  /** 测试注入：生图请求改走这个 fetch（生产用全局 fetch） */
  imageFetch?: typeof fetch;
};
export type ToolResult = { ok: boolean; data?: unknown; error?: string; requiresConfirmation?: boolean };

export const TOOL_DEFS: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "research_market",
      description: "为当前品牌和一个目标市场生成可用于托管的市场计划，含城市、首轮搜索词、材料来源及缺口",
      parameters: { type: "object", properties: { country: { type: "string" }, buyerType: { type: "string" } }, required: ["country", "buyerType"] },
    },
  },
  {
    type: "function",
    function: {
      name: "research_customer",
      description: "按客户 ID 整理已有证据并评估与当前品牌的采购匹配。可选打开官网更新证据。邮箱来源和采购匹配分别返回。",
      parameters: { type: "object", properties: { leadId: { type: "string" }, buyerType: { type: "string" }, refreshWebsite: { type: "boolean" } }, required: ["leadId"] },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_outreach",
      description: "对已入库客户使用托管写信引擎和品牌档案生成个性化草稿，只保存草稿",
      parameters: { type: "object", properties: { leadId: { type: "string" } }, required: ["leadId"] },
    },
  },
  {
    type: "function",
    function: {
      name: "list_leads",
      description: "查询当前账号已入库的客户线索。可用于查看有哪些线索、某阶段的线索、或按关键词过滤。",
      parameters: {
        type: "object",
        properties: {
          stage: {
            type: "string",
            enum: ["新线索", "已联系", "跟进中", "报价中", "成交", "失败"],
            description: "按阶段过滤，留空表示全部",
          },
          q: { type: "string", description: "按公司名 / 邮箱 / 国家模糊搜索" },
          limit: { type: "number", description: "返回条数，默认 20，最多 50" },
          sort: { type: "string", enum: ["updated", "fit"], description: "排序：updated 最近更新（默认）/ fit 匹配度从高到低" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_lead",
      description: "把一条客户线索写入客户库。用于用户提供公司信息、或从公开信息确认后入库。",
      parameters: {
        type: "object",
        properties: {
          companyName: { type: "string", description: "公司名称" },
          website: { type: "string", description: "官网 URL" },
          email: { type: "string", description: "联系邮箱" },
          country: { type: "string", description: "国家或地区" },
          notes: { type: "string", description: "备注（来源、匹配理由）" },
        },
        required: ["companyName"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_company",
      description: "读取我方公司资料（名称、产品、优势、网站、署名），写开发信前应先调用。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "save_company",
      description:
        "把用户这次说到的我方公司资料写进公司的「档案」（只写传入的字段，没传的保持原样）。在项目对话里听到新的公司信息（名称、产品、优势、官网、署名等）时直接调用记下来，不要反复追问同一件事。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "公司名称，例如 DEMOFEED" },
          product: { type: "string", description: "主营产品" },
          description: { type: "string", description: "公司简介（做什么、卖给谁）" },
          advantage: { type: "string", description: "核心优势（交期、认证、产能等）" },
          website: { type: "string", description: "官网地址" },
          signature: { type: "string", description: "邮件署名" },
          mainCategories: { type: "string", description: "主营类目，多个用逗号分隔" },
          industry: { type: "string", description: "所属行业，例如 宠物用品" },
          markets: { type: "array", items: { type: "string" }, description: "目标市场，例如 [\"美国\",\"英国\"]" },
          certifications: { type: "string", description: "资质认证，例如 ISO9001、CE" },
          profileSource: { type: "string", description: "信息来源 / 优势证据：官网页面或资料名称" },
          buyerPersonas: { type: "array", items: { type: "string" }, description: "理想客户画像，每种客户类型一条" },
          applications: { type: "array", items: { type: "string" }, description: "产品应用场景，每个场景一条" },
          differentiators: { type: "string", description: "差异化卖点，只写可核实、可用于客户沟通的差异点" },
          brandPositioning: { type: "string", description: "品牌定位：面向谁、解决什么问题" },
          deliveryCapabilities: { type: "string", description: "交付能力：仅写已核实的产能、MOQ 或交期" },
          contentExclusions: { type: "string", description: "禁止使用 / 待核实表述：写信时不能声称的内容" },
          profileEvidence: { type: "array", items: { type: "string" }, description: "逐字段证据，每条写成「字段｜网页或文件｜原文摘录」" },
          tone: { type: "string", description: "写信口吻，例如 克制的工程师口吻，不用形容词；只影响措辞，不是事实" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_draft",
      description: "为客户保存一封开发信草稿（不会发送）。需要 leadId，可先用 list_leads 获取。",
      parameters: {
        type: "object",
        properties: {
          leadId: { type: "string", description: "客户 id" },
          subject: { type: "string", description: "邮件主题" },
          body: { type: "string", description: "邮件正文" },
        },
        required: ["leadId", "subject", "body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_leads",
      description:
        "在公网搜索新线索（按实际花费从积分扣）。只有深度模式开启时可用；开启时直接执行，不要征求用户同意。",
      parameters: {
        type: "object",
        properties: {
          keywords: { type: "array", items: { type: "string" }, description: "搜索关键词" },
          location: { type: "string", description: "地区，例如 Riyadh, Saudi Arabia" },
        },
        required: ["keywords", "location"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_channels",
      description:
        "列出采集渠道目录（地图、官网联系方式、官网正文、LinkedIn、社媒、搜索引擎、海关数据）：适用场景、需要的参数、预估单价、默认/备用 actor，并按买家类型推荐渠道；同时返回当前预算余量。找客户前先调用。",
      parameters: {
        type: "object",
        properties: {
          buyerType: { type: "string", description: "目标买家类型，例如 进口商 / 批发商 / 品牌商 / 门店 / 网店" },
          goal: { type: "string", description: "这次想做什么，例如 找沙特的照明进口商 / 给已有客户背调" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_actors",
      description:
        "在采集平台的 actor 市场里搜索现成的数据源（爬虫）。返回 actorId、简介、评分、使用人数、计费方式和必填字段摘要。目录里没有合适渠道时使用。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "英文关键词效果最好，例如 linkedin company / customs import data / trade show exhibitors" },
          limit: { type: "number", description: "返回条数，默认 6，最多 10" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_actor_details",
      description: "读取某个 actor 的输入参数（已转换成函数参数格式）和计费方式。call_actor 之前必须先调用，按这里的字段名和类型生成 input。",
      parameters: {
        type: "object",
        properties: { actorId: { type: "string", description: "形如 作者/名称，来自 search_actors 或 list_channels" } },
        required: ["actorId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "call_actor",
      description:
        "用你生成的 input 运行一个 actor（按实际花费从积分扣，$1 = 100 积分，先预扣、结束后多退；只有深度模式开启时可用，开启时直接执行，不需要用户确认，不要提“弹窗”）。服务端会先按 actor 的 schema 校验 input，不合法会返回逐条错误，请照着修正后重试；预算受单次/每日上限约束。结果自动去重并入客户看板，附来源与可信度。回答用户时不要提及采集平台的品牌名。",
      parameters: {
        type: "object",
        properties: {
          actorId: { type: "string", description: "形如 作者/名称" },
          input: { type: "object", description: "actor 的输入，字段见 fetch_actor_details" },
          budgetUsd: { type: "number", description: "本次最多花多少美元；不填按预估 ×1.5 自动设置（不超过单次上限）" },
          channel: { type: "string", enum: ["maps", "contacts", "content", "linkedin", "social", "search", "customs", "custom"], description: "这个 actor 属于哪个渠道（影响可信度规则和标签），不确定填 custom" },
          force: { type: "boolean", description: "相同参数最近已跑过时，是否仍要重采（默认 false，避免重复花钱）" },
        },
        required: ["actorId", "input"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_channel",
      description:
        "按渠道采集（按实际花费从积分扣；只有深度模式开启时可用，开启时直接执行，不需要用户确认，不要提“弹窗”）：只需给通用参数，系统用目录里的默认 actor 生成输入，默认数据源挂了自动换备用。比 call_actor 更省事，优先使用。深度模式下一次发送要把 list_channels 里每个启用的渠道各跑一次，就是靠反复调用这个工具。",
      parameters: {
        type: "object",
        properties: {
          channel: { type: "string", enum: ["maps", "contacts", "content", "linkedin", "whatsapp", "facebook", "social", "search", "customs"], description: "渠道 id，取自 list_channels 返回的 channels[].id" },
          keywords: { type: "array", items: { type: "string" }, description: "关键词（maps/search/linkedin/whatsapp/facebook/customs），最多 5 个" },
          location: { type: "string", description: "地区（maps），例如 Riyadh, Saudi Arabia" },
          urls: { type: "array", items: { type: "string" }, description: "官网地址（contacts/content），最多 10 个" },
          handles: { type: "array", items: { type: "string" }, description: "社媒账号名（social）" },
          limit: { type: "number", description: "每个关键词/网址最多多少条，默认 10" },
          country: { type: "string", description: "两位国家代码（search），例如 sa" },
          budgetUsd: { type: "number", description: "本次最多花多少美元" },
          force: { type: "boolean", description: "相同参数最近已跑过时仍要重采" },
        },
        required: ["channel"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "queue_email",
      description:
        "把已保存的开发信草稿排队发送。仅自动任务模式可用；对话模式会拒绝（对话里只能 save_draft，由用户确认后发送）。会遵守禁止联系名单和该邮箱每日上限，并按客户国家选择发送时间。",
      parameters: {
        type: "object",
        properties: {
          emailId: { type: "string", description: "草稿邮件 id。与 leadId 二选一" },
          leadId: { type: "string", description: "客户 id。未给 emailId 时，使用该客户最新一封草稿" },
          smtpId: { type: "string", description: "发信邮箱 id，留空则用账号里的第一个" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_find_companies",
      description:
        "按用户的需求联网找公司（不限行业：装修公司、酒店用品批发商、某国进口商……都可以）。模型用英文和当地语言搜地图、官网、LinkedIn、名录，打开官网核实，带回公开的邮箱、电话、WhatsApp、负责人，并写进客户看板。用户要找 N 家公司时首选这个工具，一次就按目标数量找；比 run_channel 的地图/搜索渠道准。只有深度模式开启时可用，开启时直接执行。每新增 1 家扣 2 积分，重复的不扣。一次最多 60 家，约 1–3 分钟。",
      parameters: {
        type: "object",
        properties: {
          need: { type: "string", description: "要找什么样的公司，用英文写清楚，例如 \"interior fit-out and renovation contractors (commercial and residential)\"" },
          country: { type: "string", description: "国家英文名，例如 Saudi Arabia" },
          cities: { type: "array", items: { type: "string" }, description: "城市英文名，可多个，例如 [\"Riyadh\"]；分几路并行搜" },
          segments: { type: "array", items: { type: "string" }, description: "细分方向，2–4 个，例如 [\"office fit-out\",\"villa renovation\",\"hotel & restaurant interiors\"]；分几路并行搜，覆盖更全" },
          count: { type: "number", description: "要找几家，默认 20，最多 60" },
        },
        required: ["need", "country"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_emails",
      description:
        "给客户看板里“有官网、缺邮箱”的公司联网查公开的联系邮箱（官网联系页、Facebook、领英、名录），查到的直接写回客户。只有深度模式开启时可用；开启时直接执行，不需要用户确认。每查到 1 家扣 2 积分，没查到的不扣。一次最多 10 家。采集完线索后如果大多没有邮箱，就调用它。",
      parameters: {
        type: "object",
        properties: {
          leadIds: { type: "array", items: { type: "string" }, description: "要查的客户 id（list_leads 或采集结果里的 id）；不给就查最近更新、缺邮箱的那些" },
          limit: { type: "number", description: "最多查几家，默认 10" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_actor_run",
      description: "查看一次采集运行的状态、花费和导入的线索（只读；会等最多 30 秒；已结束但未导入时自动导入）。状态还是 RUNNING 就再调一次，直到结束再给用户总结。",
      parameters: {
        type: "object",
        properties: { runId: { type: "string", description: "call_actor / run_channel 返回的 runId" } },
        required: ["runId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_image",
      description:
        "真正生成图片（产品图/场景图/社媒配图/Banner），图片会存进资源库并返回可直接展示的 Markdown。prompt 用英文写效果最好；画面里不要指望模型写对文字。一次最多 2 张。生成的是 AI 效果图，不是实拍。",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "英文提示词：主体、材质/场景、光线、构图、风格、画质" },
          negative: { type: "string", description: "不想要的东西，英文，例如 text, watermark, logo, blurry（仅部分模型生效）" },
          aspect: { type: "string", enum: ["1:1", "4:3", "3:4", "16:9", "9:16"], description: "画面比例，默认 1:1。正方形最快最便宜" },
          count: { type: "number", description: "张数，1–2，默认 1" },
          style: { type: "string", description: "风格补充词，例如 clean studio product photo / warm hotel interior" },
        },
        required: ["prompt"],
      },
    },
  },
];

/* ---------------- 风险分级（任务 6） ---------------- */

/**
 * read  只读，直接执行
 * write 会写入数据（客户库/草稿），执行前需用户在前端确认
 * paid  会扣积分：只有深度模式开启时执行，开启后直接执行、不弹确认（0052）
 */
export type ToolRisk = "read" | "write" | "paid";

export const TOOL_META: Record<string, { risk: ToolRisk; label: string; note: string; maxResultChars?: number }> = {
  list_leads: { risk: "read", label: "查询客户线索", note: "只读取你的客户库，不做修改。" },
  get_company: { risk: "read", label: "读取公司资料", note: "只读取「公司管理」里的公司资料。" },
  save_company: { risk: "write", label: "记录公司档案", note: "把这次说到的公司资料写进公司档案，只改你填的字段。" },
  add_lead: { risk: "write", label: "写入客户库", note: "会在客户看板新增一条线索。" },
  save_draft: { risk: "write", label: "保存开发信草稿", note: "会在邮件中心生成一封草稿（不会发送）。" },
  research_market: { risk: "paid", label: "调查目标市场", note: "调用联网搜索整理市场资料。", maxResultChars: 10000 },
  research_customer: { risk: "paid", label: "评估客户采购匹配", note: "读取线索证据，可刷新客户官网。", maxResultChars: 12000 },
  generate_outreach: { risk: "write", label: "生成个性化开发信", note: "使用品牌档案和背调，保存一封待确认草稿。" },
  queue_email: { risk: "write", label: "排队发送开发信", note: "只在自动任务模式执行；对话模式会拒绝。" },
  search_leads: { risk: "paid", label: "公网搜索新线索", note: "会调用第三方采集服务，按用量产生真实费用。" },
  list_channels: { risk: "read", label: "查看采集渠道", note: "只读取渠道目录与预算余量。", maxResultChars: 8000 },
  search_actors: { risk: "read", label: "搜索数据源", note: "只在数据源市场里检索，不运行、不计费。", maxResultChars: 8000 },
  fetch_actor_details: { risk: "read", label: "读取数据源参数", note: "只读取参数说明与计费方式，不计费。", maxResultChars: 12000 },
  call_actor: { risk: "paid", label: "运行数据源采集", note: "会运行第三方数据源并产生真实费用。", maxResultChars: 6000 },
  run_channel: { risk: "paid", label: "按渠道采集", note: "会运行第三方数据源并产生真实费用。", maxResultChars: 6000 },
  get_actor_run: { risk: "read", label: "查看采集进度", note: "只读取运行状态；已结束的结果会自动导入客户看板。", maxResultChars: 6000 },
  find_emails: { risk: "paid", label: "联网查邮箱", note: "每查到 1 家邮箱扣 2 积分，没查到的不扣。", maxResultChars: 4000 },
  web_find_companies: { risk: "paid", label: "联网找公司", note: "每新增 1 家扣 2 积分，重复的不扣。", maxResultChars: 24000 },
  /**
   * 生图按 read 处理：不扣用户积分，所以不该逼用户先去开深度模式（画面创作本身就是这两个技能的用途）。
   * 成本由平台承担，靠「单次最多 2 张 + 每人每天 40 张」两道闸门兜住，见 runImageTool。
   */
  generate_image: { risk: "read", label: "生成图片", note: "调用生图模型，图片存进资源库；不扣积分。", maxResultChars: 2000 },
};

/* ---------------- 付费工具预检（确认之前） ---------------- */

function channelReq(args: Record<string, unknown>) {
  const arr = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : typeof v === "string" && v ? [v] : undefined);
  const params: ChannelParams = {
    keywords: arr(args.keywords),
    location: typeof args.location === "string" ? args.location : undefined,
    urls: arr(args.urls),
    handles: arr(args.handles),
    limit: typeof args.limit === "number" ? args.limit : undefined,
    country: typeof args.country === "string" ? args.country : undefined,
  };
  return {
    channel: String(args.channel ?? ""),
    params,
    budgetUsd: typeof args.budgetUsd === "number" ? args.budgetUsd : args.budgetUsd === undefined ? undefined : Number.NaN,
    force: args.force === true,
  };
}

function callReq(args: Record<string, unknown>) {
  return {
    actorId: String(args.actorId ?? ""),
    input: args.input === undefined ? {} : args.input,
    budgetUsd: typeof args.budgetUsd === "number" ? args.budgetUsd : args.budgetUsd === undefined ? undefined : Number.NaN,
    channel: typeof args.channel === "string" ? args.channel : undefined,
    force: args.force === true,
  };
}

const planFor = (name: string, args: Record<string, unknown>, userId: string) =>
  name === "run_channel" ? planChannel(userId, channelReq(args)) : planCall(userId, callReq(args));

/**
 * 在弹出确认之前跑一遍预检：参数不合法 / 超预算 / 额度不足 → 直接把可读错误还给模型，不打扰用户；
 * 通过 → 返回确认框里显示的说明（预估花费、上限、今日已用）。
 */
export async function preflightTool(
  name: string,
  rawArgs: string,
  ctx: ToolCtx,
): Promise<{ proceed: true; note?: string } | { proceed: false; result: ToolResult }> {
  if (name === "queue_email" && ctx.mode !== "scheduled") {
    return {
      proceed: false,
      result: { ok: false, error: "对话模式只保存草稿，不能自动排队发送。请改用 save_draft，由用户在邮件中心确认后再发。" },
    };
  }
  if (name !== "call_actor" && name !== "run_channel") return { proceed: true };
  let args: Record<string, unknown>;
  try {
    args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return { proceed: false, result: { ok: false, error: "工具参数不是合法 JSON" } };
  }
  const plan = await planFor(name, args, ctx.userId);
  if (!plan.ok) return { proceed: false, result: { ok: false, error: plan.error, data: plan.data } };
  return { proceed: true, note: planNote(plan.data) };
}

/** 深度模式没开时，扣积分的工具一律不执行，返回给模型的话（模型据此请用户打开开关） */
export const DEEP_MODE_OFF: ToolResult = {
  ok: false,
  error: "深度模式没有开启，不能执行会扣积分的采集或找邮箱。请用一句话请用户打开输入框下方的「深度模式」开关，再把需求重新发一次。不要说已经执行。",
};

/**
 * 写操作里，这几件只动「我自己的数据」、不对外发任何东西，所以不弹确认框：
 * 项目对话里 AI 听到公司信息就直接记进档案，否则每说一句都要点一次「允许」。
 */
const AUTO_WRITE_TOOLS = new Set(["save_company"]);

/** 对话里这个工具能不能直接跑：只读和扣积分的（深度模式开着）直接跑；写数据的仍要用户确认 */
export function chatToolGate(risk: ToolRisk, deepMode: boolean, toolName = ""): "run" | "blocked" | "confirm" {
  if (risk === "read") return "run";
  if (risk === "paid") return deepMode ? "run" : "blocked";
  if (AUTO_WRITE_TOOLS.has(toolName)) return "run";
  return "confirm";
}

/* ---------------- 深度模式：按「已启用的渠道」跑一遍 ---------------- */
// enabledChannels / enabledChannelLine 放在 actors/catalog 里：那是不碰数据库的纯模块，
// 能单独跑脚本验证「到底哪几条渠道算启用」，不用起整个服务。

/** 未登记的工具一律按 write 处理（宁可多问一次，也不让模型静默执行） */
export function toolRisk(name: string): ToolRisk {
  return TOOL_META[name]?.risk ?? "write";
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// 自定义无人值守任务只能写首封，不能把已有往来改写成无标记的新邮件。
async function priorContact(userId: string, email: string, exceptId = "") {
  const m = schema.emails;
  return (await tenant(userId).emails.count(and(sql`${m.id} <> ${exceptId}`, or(
    and(eq(sql`lower(${m.to})`, email.toLowerCase()), sql`(${m.status} = 'queued' or ${hasDeliveryAttempt()})`),
    and(eq(sql`lower(${m.from})`, email.toLowerCase()), eq(m.status, "received"))
  ))!)) > 0;
}

export async function runTool(name: string, rawArgs: string, ctx: ToolCtx): Promise<ToolResult> {
  // 所有工具只能通过当前用户的租户仓库访问数据：模型被提示词注入也读不到别人的数据
  const t = tenant(ctx.userId);
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs ? JSON.parse(rawArgs) : {};
  } catch {
    return { ok: false, error: "工具参数不是合法 JSON" };
  }

  if (["research_market", "research_customer", "generate_outreach"].includes(name)) {
    if (ctx.mode === "scheduled") return { ok: false, error: "请在对话中直接使用此技能" };
    const company = await companyForStandaloneDraft(t, { companyId: ctx.companyId });
    if (!company) return { ok: false, error: "请选择当前品牌后再使用技能" };
    if (name === "research_market") {
      const country = str(args.country).slice(0, 80);
      const buyerType = str(args.buyerType).slice(0, 80);
      const product = company.product.trim().slice(0, 300);
      if (!country || !buyerType || !product) return { ok: false, error: "请提供品牌产品、目标国家和买家类型" };
      return { ok: true, data: await buildMarketPlan({ companyId: company.id, country, buyerType, product }) };
    }
    const leadId = str(args.leadId);
    const lead = leadId ? await t.customers.get(leadId) : undefined;
    if (!lead) return { ok: false, error: "客户不存在，请先查询客户列表" };
    if (name === "generate_outreach") {
      const result = await draftPersonalized(ctx.userId, lead.id, "", "manual", undefined, { companyId: company.id, enriched: true });
      if (!result || result.skipped) return { ok: false, error: result?.reason || "未能生成草稿，请核对客户和品牌资料" };
      const mail = await t.emails.get(result.id);
      if (!mail) return { ok: false, error: "草稿暂时无法读取" };
      return { ok: true, data: { emailId: mail.id, to: mail.to, subject: mail.subject, body: mail.text,
        subjects: JSON.parse(mail.subjects), personalization: mail.personalization, language: mail.language, degraded: mail.degraded } };
    }
    const url = publicWebsite(lead.website);
    const crawl = args.refreshWebsite === true && url ? await selfCrawl(ctx.userId, [url]) : null;
    const loaded = await loadResearchSources(ctx.userId, lead.id);
    if (!loaded) return { ok: false, error: "客户不存在" };
    const buyerType = str(args.buyerType).slice(0, 80);
    const assessed = await assessCustomer(ctx.userId, lead.id, { companyId: company.id, source: "manual",
      product: company.product, buyerTypes: buyerType ? [buyerType] : parseProfileList(company.buyerPersonas), threshold: clampThreshold(undefined),
    });
    if (!assessed) return { ok: true, data: { pendingAssessment: true, reason: "请补齐当前品牌的产品和目标买家类型后再评估" } };
    const { research, screened, fit } = assessed;
    const researchId = await saveResearch(ctx.userId, lead.id, research, { updateLead: false });
    return { ok: true, data: {
      researchId, company: lead.companyName, website: lead.website, research, fit,
      qualified: screened.qualified, reason: screened.reasons,
      email: loaded.customer.email, emailConfidence: loaded.customer.emailConfidence,
      emailIssue: loaded.customer.emailIssue, websiteCheck: crawl ? crawl.done.length ? "已更新官网证据" : crawl.reasons[url] || "没有读到官网证据" : "使用已有资料",
    } };
  }

  if (name === "list_leads") {
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
    const stage = str(args.stage);
    const q = str(args.q).toLowerCase();
    const scopedIds = ctx.companyId ? await customerIdsForCompany(t, ctx.companyId) : [];
    let rows = ctx.companyId ? (scopedIds.length ? await t.customers.list({ where: inArray(schema.customers.id, scopedIds), orderBy: desc(schema.customers.updatedAt) }) : []) : await t.customers.list({ orderBy: desc(schema.customers.updatedAt) });
    if (stage) rows = rows.filter((r) => r.stage === stage);
    if (q) rows = rows.filter((r) => `${r.companyName} ${r.email} ${r.country}`.toLowerCase().includes(q));
    if (str(args.sort) === "fit") rows = [...rows].sort((a, b) => (b.fitScore ?? -1) - (a.fitScore ?? -1));
    return {
      ok: true,
      data: {
        total: rows.length,
        leads: rows.slice(0, limit).map((r) => ({
          id: r.id,
          company: r.companyName,
          website: r.website,
          email: r.email,
          phone: r.phone || undefined,
          whatsapp: r.whatsapp || undefined,
          country: r.country,
          stage: r.stage,
          sourceUrl: r.sourceUrl || undefined,
          fitReason: r.fitReason ? r.fitReason.slice(0, 160) : undefined,
          // 来源与可信度：confidence 为空表示手工录入、未评估；fitScore 是推断出来的排序参考
          channel: r.channel || undefined,
          confidence: r.confidence || undefined,
          fitScore: r.fitScore ?? undefined,
          tags: r.tags !== "[]" ? (JSON.parse(r.tags) as string[]) : undefined,
        })),
      },
    };
  }

  if (name === "add_lead") {
    const companyName = str(args.companyName);
    if (!companyName) return { ok: false, error: "companyName 必填" };
    const email = str(args.email).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "邮箱格式无效" };
    // AI 自己找的地址同样要过结构垃圾判定（社媒账号名、占位符、短链域名）
    const junk = email ? junkMailboxReason(email) : "";
    if (junk) return { ok: false, error: junk };

    const duplicate = (await t.customers.list()).find((c) => (email && c.email === email) || c.companyName === companyName);
    if (duplicate) {
      await linkCustomerToCompany(t, duplicate.id, ctx.companyId ?? "");
      return { ok: true, data: { duplicate: true, message: "该客户已存在，已关联到当前公司" } };
    }

    const id = crypto.randomUUID();
    await t.customers.insert({
        id,
        companyName,
        website: str(args.website),
        email,
        phone: "",
        country: str(args.country),
        stage: "新线索",
        source: "ai",
        notes: str(args.notes),
        updatedAt: new Date(),
      });
    await linkCustomerToCompany(t, id, ctx.companyId ?? "");
    return { ok: true, data: { id, created: true } };
  }

  if (name === "get_company") {
    /**
     * 只读「当前对话绑定的公司」。
     *
     * 以前没有 companyId 时会回退到「公司列表第一条」—— 跟 save_company 里
     * 「绝不拿列表第一条顶替」正好相反：普通对话里 AI 读得到第一家的档案，
     * 就会把别家的产品、署名当成"我方公司"来回答，而且用户完全看不出来。
     * 口径收在 companyForTool：自动任务仍取第一家公司，普通对话一个都不给。
     */
    const c = await companyForTool(t, ctx);
    if (!c) {
      return {
        ok: false,
        error:
          ctx.companyId || ctx.mode === "scheduled"
            ? "尚未配置公司资料"
            : "当前是普通对话，没有绑定公司，读不到我方公司档案。需要公司资料请先在左侧「项目对话」里选一家公司，再问我。",
      };
    }
    const p = withProfileArrays(c);
    return {
      ok: true,
      data: {
        name: p.name,
        industry: p.industry,
        markets: p.markets,
        product: p.product,
        description: p.description,
        advantage: p.advantage,
        certifications: p.certifications,
        differentiators: p.differentiators,
        brandPositioning: p.brandPositioning,
        deliveryCapabilities: p.deliveryCapabilities,
        buyerPersonas: p.buyerPersonas,
        applications: p.applications,
        mainCategories: p.mainCategories,
        website: p.website,
        profileSource: p.profileSource,
        profileEvidence: p.profileEvidence,
        tone: p.tone,
        signature: p.signature,
        contentExclusions: p.contentExclusions,
        commercialPolicy: p.commercialPolicy,
        productCatalog: p.productCatalog,
      },
    };
  }

  if (name === "save_company") {
    // 只写「我自己公司」的档案：没绑公司（普通对话）直接拒绝，绝不拿列表第一条顶替
    if (!ctx.companyId) return { ok: false, error: "当前是普通对话，没有绑定公司。请先在左侧「项目对话」里选一家公司，再让我记录档案。" };
    /** 纯文本字段：传了才写，空串当没传（避免模型用空值把已有内容擦掉） */
    const TEXT_KEYS = [
      "name", "product", "description", "advantage", "website", "signature", "mainCategories",
      "industry", "certifications", "profileSource", "differentiators", "brandPositioning", "deliveryCapabilities", "contentExclusions", "tone",
    ] as const;
    /** 列表字段：库里存 JSON 字符串，传数组或「一行一个」的文本都收 */
    const LIST_KEYS = ["markets", "buyerPersonas", "applications", "profileEvidence"] as const;

    const patch: Record<string, string> = {};
    for (const key of TEXT_KEYS) {
      const value = str(args[key]);
      if (value) patch[key] = value.slice(0, 2000);
    }
    for (const key of LIST_KEYS) {
      const list = parseProfileList(args[key]);
      if (list.length) patch[key] = encodeProfileList(list);
    }
    const fields = Object.keys(patch);
    if (!fields.length) {
      return {
        ok: false,
        error: "没有可写入的字段，至少传一个（name/product/description/advantage/website/signature/industry/markets/buyerPersonas/differentiators/tone 等）",
      };
    }
    const hit = await t.companies.update(ctx.companyId, patch);
    if (!hit) return { ok: false, error: "公司不存在" };
    return { ok: true, data: { company: patch.name || "", updated: fields } };
  }

  if (name === "save_draft") {
    const leadId = str(args.leadId);
    const lead = leadId ? await t.customers.get(leadId) : undefined;
    if (!lead) return { ok: false, error: "客户不存在" };
    if (!lead.email) return { ok: false, error: "该客户没有邮箱，无法写信" };
    if (ctx.mode === "scheduled" && await priorContact(ctx.userId, lead.email)) return { ok: false, error: FOLLOWUP_DISABLED };
    const subject = str(args.subject).slice(0, 200);
    const body = str(args.body).slice(0, 20000);
    if (!subject || !body) return { ok: false, error: "主题与正文不能为空" };

    // 对话入口以前零校验（只看客户在不在、邮箱有没有），同一个产品对话出的信和托管出的信是两个质量档。
    // 现在先过一遍和托管同源的判据：blocking 让模型改写，warnings 跟着成功结果带回去给用户看。
    /**
     * 和 get_company 同一套口径（companyForTool）：项目对话读这家，自动任务取第一家，
     * 普通对话不认任何公司。以前这里会回退到列表第一条 —— 草稿被挂到第一家名下、
     * 盖上第一家的署名、还拿第一家的认证去放行事实校验，用户完全看不出来。
     *
     * 普通对话里也不能「存成不归属任何公司的草稿」：邮件中心是按公司取的
     * （Mail.tsx 永远带 companyId），存下来就是一封谁都看不到的孤儿信。
     * 所以直接拒绝并指路，和 save_company 一样，别假装保存成功。
     */
    const company = await companyForTool(t, ctx);
    if (!company && ctx.mode !== "scheduled") {
      return {
        ok: false,
        error:
          "当前是普通对话，没有绑定公司，草稿会归不了档（邮件中心按公司分开看）。请先在左侧「项目对话」里选一家公司，再让我保存草稿。正文可以先在这里给你。",
      };
    }
    // 线索上指定了语言就优先，没填按国家推断（和托管同一个口径）
    const language = languageOfLead(lead);
    const check = validateChatDraft({
      subject,
      body,
      language,
      // 统一走事实语料白名单：档案里填的认证、卖点、交付能力都算「有据」，不再动辄判编造
      facts: factCorpus(company, lead),
      contentExclusions: company?.contentExclusions || "",
      commercialPolicy: company?.commercialPolicy,
      productCatalog: company?.productCatalog,
      productScope: company?.product,
    });
    if (check.blocking.length) {
      return {
        ok: false,
        error: `草稿不能保存：${check.blocking.join("；")}。请改写后再保存，不要把这些内容发给客户。`,
        data: { blocking: check.blocking, warnings: check.warnings },
      };
    }

    const id = crypto.randomUUID();
    const recipient = await checkRecipient(t, lead.email);
    if (recipient.reason) return { ok: false, error: recipient.reason };
    const signed = company ? applyCompanySignature(company, body) : { text: body };
    await t.emails.insert({
        id, recipientCheckedAddress: recipient.address, recipientRisk: recipient.risk,
        smtpId: "",
        companyId: company?.id ?? "",
        to: lead.email,
        subject,
        ...signed,
        language,
        status: "draft",
        createdAt: new Date(),
      });
    return {
      ok: true,
      data: {
        emailId: id,
        to: lead.email,
        language,
        warnings: check.warnings,
        saved: ctx.mode === "scheduled" ? "草稿已保存。若任务要求发送，请再调用 queue_email。" : "草稿已保存，需要你自己在邮件中心确认发送",
      },
    };
  }

  if (name === "queue_email") {
    if (ctx.mode !== "scheduled") {
      return { ok: false, error: "对话模式只保存草稿，不能自动排队发送。请改用 save_draft，由用户在邮件中心确认后再发。" };
    }
    const leadId = str(args.leadId);
    const emailId = str(args.emailId);
    let mail = emailId ? await t.emails.get(emailId) : undefined;
    const lead = leadId ? await t.customers.get(leadId) : undefined;
    if (!mail && lead?.email) {
      const drafts = await t.emails.list({
        where: and(eq(schema.emails.to, lead.email), eq(schema.emails.status, "draft")),
        orderBy: desc(schema.emails.createdAt),
        limit: 1,
      });
      mail = drafts[0];
    }
    if (!mail) return { ok: false, error: "没有可排队的草稿。请先 save_draft。" };
    if (isAutomaticFollowUp(mail) || mail.idempotencyKey.startsWith("reply:") || await priorContact(ctx.userId, mail.to, mail.id)) return { ok: false, error: FOLLOWUP_DISABLED };
    if (mail.recipientRisk) return { ok: false, error: "收件邮箱有风险，请在待确认中人工审核" };
    if (mail.status === "queued") return { ok: true, data: { emailId: mail.id, alreadyQueued: true } };
    if (mail.status !== "draft" && mail.status !== "blocked") return { ok: false, error: `该邮件状态为 ${mail.status}，不能排队` };
    if (mail.to.endsWith(".example")) return { ok: false, error: "演示邮箱不能发送" };

    const target = lead && lead.email === mail.to ? lead : (await t.customers.list()).find((c) => c.email === mail!.to);
    const suppressed = (await t.suppressed.count(eq(schema.suppressed.email, mail.to.toLowerCase()))) > 0;
    if (suppressed) return { ok: false, error: "该地址已在禁止联系名单，不能排队" };

    const smtpId = str(args.smtpId);
    const boxes = await t.smtpAccounts.list();
    const box = (smtpId ? boxes.find((b) => b.id === smtpId) : undefined) ?? boxes[0];
    if (!box) return { ok: false, error: "还没有发信邮箱，请先在设置里添加 SMTP" };

    const dayStart = startOfZonedDay(new Date(), ctx.timezone);
    const todayCount = await t.emails.count(
      and(
        eq(schema.emails.smtpId, box.id),
        inArray(schema.emails.status, ["sent", "sending", "unknown", "queued"]),
        sentAtFrom(dayStart),
      ),
    );
    if (box.paused) return { ok: false, error: "邮箱已停用" };
    if (todayCount >= mailboxLimit(box, new Date(), ctx.timezone || "Asia/Shanghai").effectiveLimit) return { ok: false, error: "该邮箱今日发送上限已达到" };
    if (!mail.companyId) return { ok: false, error: "请先为开发信选择公司并更新签名" };
    const mailboxBlock = await manualMailboxBlock(t, { ...mail, origin: "manual", smtpId: box.id });
    if (mailboxBlock) return { ok: false, error: mailboxBlock };
    const signature = await checkOutreachSignature(t, mail);
    if (signature.error) return { ok: false, error: signature.error };

    const when = await enqueueEmail(ctx.userId, mail, box.id, target?.country || "",
      target?.timezone || (target?.country ? undefined : ctx.timezone), new Date(), "balanced", { manualApprovedAt: null });
    return { ok: true, data: { emailId: mail.id, to: mail.to, scheduledAt: when.toISOString(), smtpId: box.id } };
  }

  if (name === "search_leads") {
    const keywords = Array.isArray(args.keywords) ? (args.keywords as unknown[]).map(String) : [];
    const location = str(args.location);
    if (!keywords.length || !location) return { ok: false, error: "keywords 与 location 必填" };

    const profiles = await ensureCollectors(ctx.userId);
    const maps = profiles.find((p) => p.kind === "maps");
    if (!maps) return { ok: false, error: "没有地图采集器" };
    if (!maps.taskId) return { ok: false, error: "地图采集器还没填 Apify Task ID" };

    const profile = { ...maps, ready: true, keywords: keywords.join("\n"), location } as typeof maps;
    const input = inputFor(profile);
    const budget = Math.min(20, Math.max(0.1, profile.budget));

    try {
      const { data } = await apify(
        `/actor-tasks/${encodeURIComponent(profile.taskId)}/runs?maxTotalChargeUsd=${budget}&timeout=300`,
        { method: "POST", body: JSON.stringify(input) },
      );
      await t.runs.insert({
          id: data.id as string,
          collectorId: profile.id,
          taskId: profile.taskId,
          kind: "maps",
          status: (data.status as string) || "RUNNING",
          datasetId: (data.defaultDatasetId as string) || "",
          budget,
          input: JSON.stringify(input),
          imported: false,
          importedCount: 0,
          createdAt: new Date(),
        });
      return {
        ok: true,
        data: {
          runId: data.id,
          status: data.status,
          note: "采集已启动，结果需要到「客户看板 → 采集器 → 刷新结果」导入",
        },
      };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  if (name === "list_channels") {
    const l = actorLimits();
    const u = await usageOf(t);
    const cap = await apifyCapacity();
    const mine = await t.userActors.list();
    return {
      ok: true,
      data: {
        recommended: recommendChannels({ buyerType: str(args.buyerType), goal: str(args.goal) }),
        channels: CHANNELS.map((c) => ({
          id: c.id,
          label: c.label,
          description: c.description,
          scenarios: c.scenarios,
          needs: c.needs,
          defaultActor: c.actors.find((a) => a.role === "default")?.actorId ?? null,
          fallbackActor: c.actors.find((a) => a.role === "fallback")?.actorId ?? null,
          estUnitUsd: c.actors[0]?.unitUsd ?? null,
          how: c.actors.length ? "run_channel" : `search_actors("${c.discover}") → fetch_actor_details → call_actor`,
          tags: c.tags,
        })),
        userActors: mine.map((a) => ({ actorId: a.actorId, channel: a.channel, label: a.label, note: a.note })),
        budget: { perCallUsd: l.perCallUsd, perDayUsd: l.perDayUsd, used24hUsd: u.used24h, running: u.running, maxConcurrent: cap.total, capacity: cap },
      },
    };
  }

  if (name === "search_actors") {
    const query = str(args.query);
    if (!query) return { ok: false, error: "query 必填，例如 linkedin company" };
    const limit = Math.min(10, Math.max(1, Number(args.limit) || 6));
    try {
      const found = await searchActors(query, limit);
      // 前 5 个顺带读一下必填字段（详情有 10 分钟缓存），给模型一个“输入字段摘要”
      const details = await Promise.allSettled(found.slice(0, 5).map((a) => getActorDetail(a.actorId)));
      return {
        ok: true,
        data: {
          total: found.length,
          actors: found.map((a, i) => {
            const d = details[i];
            const fields = d?.status === "fulfilled" ? schemaToParams(d.value.inputSchema, 40).fields : [];
            return {
              actorId: a.actorId,
              title: a.title,
              description: a.description,
              rating: a.rating,
              monthlyUsers: a.users,
              pricing: a.pricing.note,
              unitUsd: a.pricing.unitUsd,
              requiredFields: fields.filter((f) => f.required).map((f) => `${f.name}: ${f.type}`),
              fieldCount: fields.length || undefined,
              inCatalog: channelOfActor(a.actorId)?.label,
            };
          }),
          note: found.length ? "评分/使用人数只是参考；选中后调用 fetch_actor_details 读取完整参数。" : "没有找到匹配的 actor，换个英文关键词试试。",
        },
      };
    } catch (e) {
      return { ok: false, error: e instanceof ProviderError ? e.message : "搜索失败，请稍后重试" };
    }
  }

  if (name === "fetch_actor_details") {
    const actorId = str(args.actorId);
    if (!actorId) return { ok: false, error: "actorId 必填" };
    try {
      const d = await getActorDetail(actorId);
      const { parameters, fields, omitted } = schemaToParams(d.inputSchema, 40);
      const ch = channelOfActor(d.actorId);
      const spec = ch ? specOf(ch, d.actorId) : undefined;
      return {
        ok: true,
        data: {
          actorId: d.actorId,
          title: d.title,
          description: d.description,
          deprecated: d.deprecated,
          pricing: d.pricing,
          parameters,
          fields,
          omittedFields: omitted || undefined,
          catalog: ch ? { channel: ch.id, label: ch.label, exampleInput: spec?.build({ limit: 10, keywords: ["<keyword>"], location: "<city, country>", urls: ["https://<company-site>"], handles: ["<handle>"] }) } : undefined,
          hint: d.inputSchema
            ? "按 parameters 生成 call_actor 的 input；字段名必须完全一致，必填字段不能省略。"
            : "该 actor 没有声明输入 schema，服务端无法预先校验，请参考其说明谨慎填写。",
        },
      };
    } catch (e) {
      return { ok: false, error: e instanceof ProviderError ? e.message : "读取失败，请稍后重试" };
    }
  }

  if (name === "call_actor" || name === "run_channel") {
    // 直接扣费：执行前预检（schema/预算/额度），通过就启动

    const plan = await planFor(name, args, ctx.userId);
    if (!plan.ok) return { ok: false, error: plan.error, data: plan.data };
    const r = await executePlan(ctx.userId, plan.data, { origin: "chat", conversationId: ctx.conversationId, callId: ctx.callId });
    return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error, data: r.data };
  }

  if (name === "get_actor_run") {
    const runId = str(args.runId);
    // 对话里等一会儿再回：不然模型拿到“还在跑”就收尾了，用户看不到采集结果
    const r = runId ? await refreshActorRun(ctx.userId, runId, ctx.mode === "scheduled" ? 0 : 30) : undefined;
    if (!r) return { ok: false, error: "运行记录不存在" };
    const summary = await summarize(ctx.userId, runId);
    return { ok: true, data: { ...summary, refreshError: r.error } };
  }

  if (name === "web_find_companies") {
    const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean).slice(0, 4) : []);
    const r = await webFindCompanies(ctx.userId, {
      need: str(args.need),
      country: str(args.country),
      cities: list(args.cities),
      segments: list(args.segments),
      count: Number(args.count) || undefined,
    }, {signal:ctx.signal,onProgress:ctx.onProgress,companyId:ctx.companyId});
    return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error };
  }

  if (name === "find_emails") {
    const leadIds = Array.isArray(args.leadIds) ? args.leadIds.map((x) => String(x)) : undefined;
    const r = await findEmailsForLeads(ctx.userId, { leadIds, limit: Number(args.limit) || undefined }, {signal:ctx.signal});
    return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error };
  }

  if (name === "generate_image") return runImageTool(ctx, args, t);

  return { ok: false, error: `未知工具：${name}` };
}

/* ---------------- 生图 ---------------- */

/** 单次最多几张、每人每天最多几张。两道闸门是为了防「一次对话把额度刷空」。 */
export const IMAGE_MAX_PER_CALL = 2;
export const IMAGE_MAX_PER_DAY = 40;

/**
 * 生成图片并落进资源库。
 *
 * 返回里带一段 `markdown`，让模型原样贴出来 —— 模型自己拼 `/api/files/<id>` 很容易拼错，
 * 而图片链接一旦错了，用户看到的就是破图。
 */
async function runImageTool(ctx: ToolCtx, args: Record<string, unknown>, t: ReturnType<typeof tenant>): Promise<ToolResult> {
  // 含数据库账户：后台加了 Cloudflare 账户不用重启就能生图
  if (!(await imageGenReadyNow())) return { ok: false, error: IMAGE_NOT_CONFIGURED };

  const prompt = str(args.prompt);
  if (!prompt) return { ok: false, error: "prompt 不能为空" };
  const style = str(args.style);
  const finalPrompt = style && !prompt.toLowerCase().includes(style.toLowerCase()) ? `${prompt}. Style: ${style}` : prompt;

  const count = Math.min(IMAGE_MAX_PER_CALL, Math.max(1, Math.floor(Number(args.count) || 1)));
  const aspect = normalizeAspect(str(args.aspect));

  // 当天用量：按文件名的 ai- 前缀统计（生成图统一这样命名）
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const usedToday = await t.files.count(and(sql`${schema.files.createdAt} >= ${tsParam(dayStart)}`, sql`${schema.files.name} like 'ai-%'`));
  if (usedToday >= IMAGE_MAX_PER_DAY) {
    return { ok: false, error: `今天已经生成了 ${usedToday} 张图（每天上限 ${IMAGE_MAX_PER_DAY} 张），明天再试，或先在资源库清理。` };
  }
  const allow = Math.min(count, IMAGE_MAX_PER_DAY - usedToday);

  const images: { fileId: string; url: string; width: number; height: number; model: string }[] = [];
  const errors: string[] = [];
  for (let i = 0; i < allow; i++) {
    try {
      const img = await generateImage(
        { prompt: finalPrompt, negative: str(args.negative), aspect, steps: Number(args.steps) || undefined },
        { fetchImpl: ctx.imageFetch },
      );
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "").replace(/-/g, "").slice(0, 12);
      const ext = img.mime === "image/png" ? "png" : "jpg";
      const saved = await saveFileBytes(ctx.userId, {
        name: `ai-${stamp}-${i + 1}.${ext}`,
        mime: img.mime,
        bytes: img.bytes,
        textExcerpt: `[AI 效果图] ${finalPrompt}`,
        companyId: ctx.companyId,
      });
      images.push({ fileId: saved.id, url: `/api/files/${saved.id}`, width: img.width, height: img.height, model: IMAGE_MODEL_LABEL(img.model) });
    } catch (e) {
      const msg = String((e as Error)?.message || e).slice(0, 200);
      errors.push(msg);
      // 额度不足 / 排队重试后仍被限流：再试下一张也一定失败，早点停，省得白等几秒
      if (/额度不足|免费额度|额度已用完|限流/.test(msg)) break;
    }
  }

  if (!images.length) return { ok: false, error: errors[0] || "生图失败" };

  const markdown = images.map((img, i) => `![AI 效果图 ${i + 1}（${img.width}×${img.height}）](${img.url})`).join("\n\n");
  return {
    ok: true,
    data: {
      images,
      markdown,
      aspect,
      note: "以上是 AI 生成的效果图，不是实拍，对外使用时请标注「效果图」。",
      quota: { usedToday: usedToday + images.length, perDay: IMAGE_MAX_PER_DAY },
      ...(errors.length ? { partialErrors: errors } : {}),
      hint: "把 markdown 字段原样贴在回复里给用户看，不要改写图片链接。",
    },
  };
}
