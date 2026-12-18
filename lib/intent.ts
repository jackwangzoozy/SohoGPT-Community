/**
 * 客户回复意图。模型不可用时用规则；阶段映射不降级报价中 / 成交。
 */
import { aiConfigResolved, completeChat } from "@/lib/ai";

export const REPLY_INTENTS = [
  "感兴趣",
  "询价",
  "要样品",
  "要目录",
  "暂不需要",
  "拒绝",
  "退订",
  "自动回复",
  "其他",
] as const;

export type ReplyIntent = (typeof REPLY_INTENTS)[number];

export function isReplyIntent(v: string): v is ReplyIntent {
  return (REPLY_INTENTS as readonly string[]).includes(v);
}

const AUTO = /out of office|automatic reply|auto-?reply|automatische antwort|自动回复|外出自动|不在办公室|mail delivery|undeliver/i;
// 只匹配客户明确提出的动作，不能因为提到 GDPR 或产品的数据删除功能就拉黑。
const MARKETING_OPT_OUT = /\bopt\s+(?:me|us)\s+out\b|\bremove\s+(?:our company|our details|all (?:our|associated) addresses)\b|\bwithdraw\s+my\s+details\b|\b(?:erase|delete)\s+my\s+personal\s+data\b|\b(?:do not|don't)\s+send\s+(?:any\s+)?(?:further|more)\s+(?:promotional|marketing|sales)\b|\b(?:i object to further direct marketing|no more outreach)\b/i;
const UNSUB =
  /unsubscribe|opt[\s-]?out|remove me|stop emailing|do not (email|contact)|退订|取消订阅|不要再发|从(邮件)?列表.*删除|abmelden|austragen|bitte nicht mehr schreiben|keine weiteren (?:e-?mails|nachrichten)|von der liste entfernen|الرجاء إزالتي من القائمة|أزلني من القائمة|إلغاء الاشتراك|الغاء الاشتراك|لا تراسلني|d[ée]sabonn|retir(?:ez|er)[^.\n]{0,24}liste|ne (?:m'|me )?plus (?:m')?[ée]crire|se d[ée]sinscrire|darme de baja|cancelar (?:la )?suscripci[oó]n|elim[ií]n(?:a|e)(?:me|nos) de la lista|no me escriban m[aá]s|cancelar (?:a )?inscri|remover[^.\n]{0,16}lista|n[aã]o me escrevam mais|descadastr|disiscriv|cancellami|rimuovimi dalla lista|non scrivetemi pi[uù]|listeden (?:çıkar|cikar)|abonelikten çık|bir daha yazmay|отписаться|удалите меня|больше не пишите|исключите из рассылки/iu;
const REJECT =
  /not interested|no thanks|no thank you|don't contact|do not contact|拒绝|不感兴趣|不需要合作|请勿再联系|不用了|kein interesse|nicht interessiert|غير مهتم|لا أهتم|غير مهتمين|pas int[ée]ress[ée]|aucun int[ée]r[eê]t|nous d[ée]clinons|no me interesa|no estamos interesados|sin inter[eé]s|sem interesse|n[aã]o tenho interesse|n[aã]o estamos interessados|non (?:sono |siamo )?interessat|nessun interesse|[iİ]lgilenmiyorum|[iİ]lgilenmiyoruz|[iİ]lgimiz yok|не интересно|не заинтересован|нам не интересно|we['’]ll pass|we will pass/iu;
const LATER = /not now|maybe later|next quarter|暂不|以后再说|目前不需要|暂时不|稍后联系|busy right now/i;
const SAMPLE = /sample|specimen|样品|样册|寄样|要样/i;
const CATALOG = /catalog(ue)?|brochure|lookbook|pricelist|price list|目录|产品册|画册|彩页/i;
const QUOTE = /quotation|quote\b|pricing|price|how much|询价|报价|什么价|单价|FOB|CIF/i;
const INTEREST = /interested|sounds good|let'?s (talk|discuss)|please send|tell me more|感兴趣|有兴趣|想了解|请发|可以聊聊/i;

/** 分类只看客户新写的部分，不扫引用的历史邮件。 */
export function stripQuotedReply(text: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^>/.test(trimmed)) break;
    if (/^on .+ wrote:$/i.test(trimmed)) break;
    if (/^-{2,}\s*original message\s*-{2,}$/i.test(trimmed)) break;
    if (/^from:\s/i.test(trimmed) && kept.length > 0) break;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

export function classifyByRules(subject: string, text: string): { intent: ReplyIntent; detail: string } {
  const blob = `${subject}\n${stripQuotedReply(text)}`.slice(0, 4000);
  const hit = (re: RegExp, intent: ReplyIntent, detail: string) => (re.test(blob) ? { intent, detail } : null);
  const stop = /^(?:please\s+)?stop(?:\s+please)?[\s.!]*$/im;
  const early =
    hit(AUTO, "自动回复", "标题或正文像自动回复") ||
    hit(stop, "退订", "要求停止发送") ||
    hit(MARKETING_OPT_OUT, "退订", "明确退出营销或要求删除联系资料") ||
    hit(UNSUB, "退订", "要求停止发送") ||
    hit(REJECT, "拒绝", "明确拒绝");
  if (early) return early;
  const sample = SAMPLE.test(blob);
  const quote = QUOTE.test(blob);
  if (sample && quote) return { intent: "询价", detail: "同时提到样品和价格" };
  if (sample) return { intent: "要样品", detail: "提到样品" };
  if (quote) return { intent: "询价", detail: "提到价格或报价" };
  if (CATALOG.test(blob)) return { intent: "要目录", detail: "提到目录或彩页" };
  const interest = hit(INTEREST, "感兴趣", "表示有兴趣");
  if (interest) return interest;
  const later = hit(LATER, "暂不需要", "现在不推进");
  if (later) return later;
  return { intent: "其他", detail: blob.trim() ? "没有匹配到明确意图" : "没有正文" };
}

/**
 * 规则判成拒绝或退订时盖过模型，包括模型说暂不需要。
 * 模型说拒绝或退订、规则已经认出别的意图时，以规则为准，避免把感兴趣误拉黑。
 * 规则没有匹配（其他）时保留模型的拒绝或退订，阶段和禁止联系照常执行；退订一律禁止联系。
 * 同时要样品和价格时，以询价为准。
 */
export function reconcileAiIntent(aiIntent: ReplyIntent, subject: string, text: string): ReplyIntent {
  const rules = classifyByRules(subject, text);
  if (rules.intent === "拒绝" || rules.intent === "退订") return rules.intent;
  if (aiIntent === "拒绝" || aiIntent === "退订") return rules.intent === "其他" ? aiIntent : rules.intent;
  const blob = `${subject}\n${stripQuotedReply(text)}`.slice(0, 4000);
  if (aiIntent === "自动回复") return aiIntent;
  if (
    (aiIntent === "要样品" || aiIntent === "要目录" || aiIntent === "感兴趣" || aiIntent === "其他" || aiIntent === "暂不需要") &&
    SAMPLE.test(blob) &&
    QUOTE.test(blob)
  ) {
    return "询价";
  }
  if (aiIntent === "询价" && !QUOTE.test(blob)) return rules.intent;
  if (aiIntent === "暂不需要" && rules.intent !== "暂不需要" && rules.intent !== "其他") return rules.intent;
  return aiIntent;
}

/** 有密钥且非演示模式时问模型；失败或无法解析则回到规则。 */
export async function classifyReply(subject: string, text: string): Promise<{ intent: ReplyIntent; detail: string; source: "ai" | "rules" }> {
  const rules = classifyByRules(subject, text);
  const cfg = await aiConfigResolved();
  if (!cfg.key || process.env.AI_MOCK === "1") return { ...rules, source: "rules" };
  try {
    const raw = await completeChat(
      [
        {
          role: "system",
          content: `你只做外贸回信分类。只输出 JSON：{"intent":"...","detail":"不超过40字的中文理由"}。intent 必须是：${REPLY_INTENTS.join("、")}。不要编造客户没写的需求。只谈交期、lead time、想聊聊、sounds good，而没有价格、报价、单价或样品费用时，标成感兴趣，不要标成询价。同时要样品和价格时标成询价，不要标成要样品。`,
        },
        { role: "user", content: `主题：${subject.slice(0, 200)}\n正文：${stripQuotedReply(text).slice(0, 2000)}` },
      ],
      AbortSignal.timeout(12_000), "judge"
    );
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return { ...rules, source: "rules" };
    const parsed = JSON.parse(m[0]) as { intent?: string; detail?: string };
    if (!parsed.intent || !isReplyIntent(parsed.intent)) return { ...rules, source: "rules" };
    const intent = reconcileAiIntent(parsed.intent, subject, text);
    return { intent, detail: String(parsed.detail || rules.detail).slice(0, 80), source: intent === parsed.intent ? "ai" : "rules" };
  } catch {
    return { ...rules, source: "rules" };
  }
}

const PROTECTED = new Set(["报价中", "成交"]);

/**
 * 询价 → 报价中；拒绝/退订 → 失败并禁止联系；其余（除自动回复）→ 跟进中。
 * 报价中、成交不降级。自动回复不改阶段。
 */
export function stageForIntent(current: string, intent: ReplyIntent): { stage: string; suppress: boolean } {
  if (intent === "自动回复") return { stage: current, suppress: false };
  const suppress = intent === "拒绝" || intent === "退订";
  if (PROTECTED.has(current)) return { stage: current, suppress };
  if (suppress) return { stage: "失败", suppress: true };
  if (intent === "询价") return { stage: "报价中", suppress: false };
  return { stage: "跟进中", suppress: false };
}

/** 这些意图需要人回复；建议回复只存草稿。 */
export function needsReply(intent: ReplyIntent) {
  return intent === "感兴趣" || intent === "询价" || intent === "要样品" || intent === "要目录";
}
