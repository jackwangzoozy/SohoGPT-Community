/**
 * 公司档案的两阶段生成（V1.91）。
 *
 * ## 为什么要拆成两段
 *
 * 旧实现一次调用同时干四件事：抽事实、读认证、编营销文案、给逐字段证据。
 * 结果是三头都不满意——
 *  - 硬事实（成立年份、认证编号、客户名）跟文案挤在同一段 prompt 里，
 *    模型为了把 900 token 的 JSON 写完整，会**用行业常识把空填上**；
 *  - 营销字段为了「写得像人话」需要一点自由度，但同一次调用里温度只能设一个，
 *    于是要么文案生硬，要么事实漂移；
 *  - 证据质量最差：字段一多，模型就开始给「认证」写一句并不存在的原文。
 *
 * 现在拆开：
 *
 *   第一阶段 `extractFacts`    温度 0，只允许抄。产出事实 + 认证 + 逐字段来源。
 *   第二阶段 `composeMarketing` 可以带一点创作，但**只给它事实清单**，
 *                              它连原始素材都看不到，想编也没有材料可编。
 *
 * ## 认证规则（这是与旧实现最实质的差别）
 *
 * 旧规则：认证必须有原文依据，否则留空。方向对，但把一个真实场景挡在门外——
 * 证书扫描页、认证 Logo 这类内容在文字解析里根本不存在，于是「有证书但解析不出」
 * 被当成「没有证书」。
 *
 * 新规则分两句，缺一不可：
 *  1. 资料里**识别到就写入**。不核实持有人是不是这家公司，不核实对应哪个 SKU
 *     ——那是尽职调查，不是建档；
 *  2. **仍然必须有来源**。哪份文件、第几页、哪张图、哪个网址。凭行业惯例
 *     「做这行一般都有 CE」写出来的认证，一句都不许进档案。
 *
 * 这两句合起来的意思是：**放宽证据的形态，不放宽证据的存在**。
 *
 * ## 数量上限
 *
 * 旧上限（认证 8、产品 6、证据 20）是为了一次调用的 token 预算定的，
 * 一份复杂手册会被压到只剩开头几条。两段拆分后预算不再挤在一起，
 * 上限随之提高，且**先在服务端按真实字符上限裁剪**——不能等到写库那一步
 * 被 422 拒绝，那样用户看到的是「保存失败」，而不是「认证太多，只写了前 40 条」。
 */
import { aiConfig, completeChat } from './ai.ts';
import { COMPANY_PROFILE_LIMITS } from './company-profile.ts';

/** 保留参考条数上限，文本总量适配 2.0 公司管理的字段容量。 */
export const MAX_CERTIFICATIONS = 40;
/** 产品上限。列上限 100 条，这里取 20：再多也没有业务员会一条条读。 */
export const MAX_PRODUCTS = 20;
/** 市场上限。 */
export const MAX_MARKETS = 20;
/** 逐字段证据上限。列上限 100 条，每条 1200 字。 */
export const MAX_EVIDENCE = 60;
/** 客户画像 / 应用场景：要能直接拿来筛客户，多了反而没法用。 */
export const MAX_PERSONAS = 12;
export const MAX_APPLICATIONS = 24;
/** 单份素材进第一阶段的字符预算。48k 与 `MAX_CONTEXT_JSON` 对齐。 */
export const STAGE1_CHARS = 48_000;
/**
 * 第一阶段的输出预算。
 *
 * 60 条证据 + 40 条认证 + 20 个产品的 JSON 差不多要 3500 token；
 * 按旧值 900 给，模型会在写到一半时被切断，`parseJsonLoose` 拿到半截 JSON
 * 直接失败——用户看到的是「一个字段都没抽到」，而实际上抽到了很多。
 * 上限给到 6000（不是每次都会用满，按实际生成量计费）。
 */
const STAGE1_TOKENS = 6_000;

/**
 * 允许「没有原文依据也按行业惯例补写」的字段。
 *
 * 销售表达类字段留空会让开发信写不出来，所以允许推断并标 `inferred`；
 * 认证、产能、客户、年份、专利这类硬事实**永远不在里面**——
 * 推断一个认证是合规问题，不是文案问题。
 */
export const INFERABLE_FIELDS = Object.freeze(
  new Set([
    'description',
    'strengths',
    'buyerPersonas',
    'applications',
    'differentiators',
    'brandPositioning',
    'deliveryCapabilities',
  ]),
);

/**
 * 档案字段白名单：18 个，顺序就是界面上展示的顺序。
 *
 * 第 4 项是「别名」：模型在证据里写的 `field` 经常是子字段名（`contactEmail`），
 * 靠别名把它归到「联系方式」这一行。**不能**改成「包含判断」——
 * `contactName` 里含 `name`，那样一个联系人就等于证明了公司名。
 *
 * `group` 决定它属于哪一阶段：`fact` 来自第一阶段，`marketing` 来自第二阶段。
 */
export const FIELDS = Object.freeze([
  ['name', '公司名', 'fact'],
  ['website', '官网', 'fact'],
  ['industry', '所属行业', 'fact'],
  ['founded', '成立年份', 'fact'],
  ['categories', '产品类目', 'fact'],
  ['products', '主营产品', 'fact'],
  ['markets', '目标市场', 'fact'],
  ['certifications', '认证资质', 'fact'],
  ['contact', '联系方式', 'fact', ['contactName', 'position', 'email', 'phone', 'whatsapp']],
  ['description', '公司介绍', 'marketing'],
  ['strengths', '可核实优势', 'marketing'],
  ['buyerPersonas', '理想客户画像', 'marketing'],
  ['applications', '应用场景', 'marketing'],
  ['differentiators', '差异化卖点', 'marketing'],
  ['brandPositioning', '品牌定位', 'marketing'],
  ['deliveryCapabilities', '交付能力', 'marketing'],
  ['contentExclusions', '不应对外声称', 'marketing'],
  ['signature', '邮件签名', 'derived'],
]);

/** `contact` 是复合字段：界面上是一行，写库时要展开成 5 列。 */
export const CONTACT_KEYS = Object.freeze([
  ['contactName', COMPANY_PROFILE_LIMITS.senderName],
  ['position', COMPANY_PROFILE_LIMITS.senderTitle],
  ['email', 160],
  ['phone', COMPANY_PROFILE_LIMITS.whatsapp],
  ['whatsapp', COMPANY_PROFILE_LIMITS.whatsapp],
]);

/** 适配 2.0 现有表单容量；事实与推断规则保持参考产品逻辑。 */
const LIMITS = Object.freeze({
  name: 160,
  website: 500,
  industry: COMPANY_PROFILE_LIMITS.industry,
  founded: 40,
  categories: COMPANY_PROFILE_LIMITS.mainCategories,
  description: 6000,
  strengths: 800,
  differentiators: COMPANY_PROFILE_LIMITS.differentiators,
  brandPositioning: COMPANY_PROFILE_LIMITS.brandPositioning,
  deliveryCapabilities: COMPANY_PROFILE_LIMITS.deliveryCapabilities,
  contentExclusions: COMPANY_PROFILE_LIMITS.contentExclusions,
  signature: COMPANY_PROFILE_LIMITS.signature,
});

const clip = (value, max) => {
  const text = String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max) : text;
};

const isUrl = (value) => /^https?:\/\/\S+$/i.test(String(value || '').trim());

/** 数组形态的字段：字符串、逗号分隔的字符串、`{name}` 对象都能吃。 */
function strList(value, count, each) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[、,，;；\n]/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const text = clip(
      item && typeof item === 'object' ? (item.name ?? item.title ?? item.value ?? '') : item,
      each,
    );
    if (!text) continue;
    const key = text.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * 认证条目归一化。
 *
 * **没有来源的直接丢掉**，而不是「补一个来源再说」。这一条是整段认证策略的
 * 落点：放宽的是「要不要核实持有人」，不是「要不要出处」。
 */
function certRecords(value, { limit = MAX_CERTIFICATIONS } = {}) {
  const raw = Array.isArray(value) ? value : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const record = typeof item === 'string' ? { name: item } : item;
    if (!record || typeof record !== 'object') continue;
    const name = clip(record.name || record.title, 80);
    if (!name) continue;
    const sourceUrl = isUrl(record.sourceUrl)
      ? clip(record.sourceUrl, 300)
      : isUrl(record.source)
        ? clip(record.source, 300)
        : '';
    const source = clip(record.source || record.sourceUrl || '', 300);
    if (!source && !sourceUrl) continue;
    const key = name.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      holder: clip(record.holder, 120),
      number: clip(record.number, 80),
      expiry: clip(record.expiry, 40),
      scope: clip(record.scope, 160),
      source: source || sourceUrl,
      sourceUrl,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 把认证名拼成档案里存的那一段文本，并**按真实预算裁剪**。
 *
 * `certifications` 是一列有容量上限的文本，不是数组。如果拼完超长，
 * 写库会被 422 拒绝，用户看到的是「保存失败」——但其实只是第 41 条太长。
 * 这里提前截，并把「写进了几条」如实返回给调用方去说明。
 */
function joinCertifications(records, budget = COMPANY_PROFILE_LIMITS.certifications) {
  let text = '';
  const kept = [];
  for (const record of records) {
    const next = text ? text + '、' + record.name : record.name;
    if (next.length > budget) break;
    text = next;
    kept.push(record);
  }
  return { text, kept };
}

/** 证据条目：带来源才算数，且保证 JSON 之后不超过列的 1200 字上限。 */
function evidenceItem(raw, fallbackUrl = '') {
  if (!raw || typeof raw !== 'object') return null;
  const field = clip(raw.field, 60);
  const quote = clip(raw.quote || raw.text, 240);
  if (!field || !quote) return null;
  const sourceUrl = isUrl(raw.sourceUrl) ? clip(raw.sourceUrl, 300) : '';
  const source = clip(raw.source || raw.sourceLabel || (sourceUrl ? '' : fallbackUrl), 280);
  if (!source && !sourceUrl) return null;
  const item = {
    field,
    value: clip(raw.value, 160),
    quote,
    source: source || sourceUrl,
    sourceUrl: sourceUrl || (isUrl(source) ? source : ''),
    kind: raw.kind === 'image' ? 'image' : 'text',
  };
  // 逐项压到 1100 以内，留出 JSON 键名的余量：列上限是 1200。
  for (let guard = 0; guard < 4 && JSON.stringify(item).length > 1100; guard += 1) {
    item.quote = item.quote.slice(0, Math.max(60, Math.floor(item.quote.length * 0.7)));
    item.source = item.source.slice(0, 200);
  }
  return item;
}

function evidenceList(list, fallbackUrl = '', limit = MAX_EVIDENCE) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const item = evidenceItem(raw, fallbackUrl);
    if (!item) continue;
    const key = item.field.toLowerCase() + '|' + item.quote.slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 素材过长时的裁剪：**头 60% + 尾 40%**，中间断开处写明砍了多少。
 *
 * 为什么不沿用「只留开头」：一份 48 页手册的联系方式、规格汇总恰好都在最后几页，
 * 一刀切尾巴等于把最硬的事实全切掉，而模型还会用「资料里没有提到」描述它。
 * 断开处保留可见标记，模型才有机会说「这里被截断了」。
 */
export function fitMaterial(text, limit = STAGE1_CHARS) {
  const full = String(text || '');
  if (full.length <= limit) return full;
  const head = Math.floor(limit * 0.6);
  const tail = limit - head - 120;
  const notice =
    '\n\n[素材过长已裁剪：原文共 ' +
    full.length +
    ' 字，中间省略 ' +
    (full.length - head - Math.max(0, tail)) +
    ' 字]\n\n';
  return full.slice(0, head) + notice + (tail > 0 ? full.slice(-tail) : '');
}

/**
 * 问模型要 JSON。失败就是失败，不返回「半个结果」。
 *
 * 不用 `generateAssistantReply`：那条路把内容转成字符串让调用方自己抽 JSON，
 * 于是「模型返回了一段解释」会被正则硬抠出一个对象——看着有结果，其实是残的。
 */
const SYSTEMS = Object.freeze({
  'profile.facts': [
    '你是外贸公司档案的**事实抽取器**，不是文案。',
    '只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。',
    '素材里能直接读到什么就写什么；读不到就留空字符串或空数组，绝不推测、绝不举例凑数。',
    '具体数字、年份、认证编号、有效期、客户名只能来自素材原文，一个都不能自己填。',
    '认证：素材中出现即写入，包括正文、证书扫描页、认证 Logo 旁的资质字样，以及视觉识别结果里的证书内容。',
    '认证不需要核实持有人是否为本公司、也不需要判断对应哪个 SKU，但每一项都必须写清来源（哪份文件、第几页、哪张图或哪个网址）。',
    '没有来源的认证一律不写；这个行业通常都有 CE 这类行业惯例不能变成一条认证。',
    '认证名照抄原文（CE、RoHS、ISO 9001:2015、FDA 注册等），不要把多个认证合成一个，也不要翻译成自造的名字。',
  ].join('\n'),
  'profile.marketing': [
    '你是外贸销售总监，任务是把**已经核实的事实**翻译成业务员能直接用的销售表达。',
    '只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。',
    '输入只有事实清单，没有原始素材。你写的每一句都必须能被这份事实清单支撑。',
    '不得引入新的数字、认证名、客户名、年份、产能、交期、价格——事实清单里没有的一律不写。',
    '买家画像与应用场景要写成能用来筛客户的句子（国家/渠道/品类/关注点），不要写各类客户、多种行业。',
    '文字要具体、可核对、像人写的；不要形容词堆砌，不要致力于、一站式这类空话。',
  ].join('\n'),
  'profile.revise': [
    '你是档案编辑，只改用户点名的那几个字段。',
    '只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。',
    '没被要求改的字段一律不输出——多输出一个字段，用户的档案就会被悄悄改掉一处。',
    '不得引入草案里没有的新数字、认证名、客户名、年份。',
    '新增认证必须带来源；给不出来就不要加。',
  ].join('\n'),
});

/** 使用 2.0 的模型配置和超时；这里只接收完整 JSON，失败不伪造半份草案。 */
async function askJson({ promptId, content, maxTokens }) {
  if (!aiConfig().key) return { data: null };
  const timeout = Number(process.env.AI_INTAKE_TIMEOUT_MS);
  const signal = AbortSignal.timeout(Number.isFinite(timeout) && timeout > 0 ? timeout : 90_000);
  const facts = promptId === 'profile.facts';
  const raw = await completeChat([
    { role: 'system', content: SYSTEMS[promptId] },
    { role: 'user', content },
  ], signal, facts ? 'judge' : 'write', {
    maxTokens,
    temperature: facts ? 0 : promptId === 'profile.revise' ? 0.2 : 0.3,
  });
  const text = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(text);
    return { data: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null };
  } catch {
    return { data: null };
  }
}
/* ------------------------------ 第一阶段 ------------------------------ */

/**
 * 抽事实、认证与逐字段来源。**只抄不写**。
 *
 * @param {{text:string, hint:string, url:string, ocrText:string, sourceNames:string[]}} input
 * @returns {Promise<object|null>} 失败返回 null，由调用方决定是重试还是退回规则兜底
 */
export async function extractFacts({
  orgId = '',
  userId = '',
  text,
  hint,
  url = '',
  ocrText = '',
  sourceNames = [],
}) {
  /**
   * 没有正文时**把用户原话当素材**：用户说「我们是东莞的宠物用品工厂，主要做猫爬架」，
   * 这一句本身就是资料。之前用 `text || hint` 是对的，重构时差点丢掉。
   * 这种情况下 `hint` 已经进了正文，就不能再当「意图」重复拼一遍。
   */
  const explicit = String(text || '').trim();
  const material = fitMaterial(
    [explicit || String(hint || '').trim(), ocrText].filter(Boolean).join('\n\n'),
  );
  if (!material.trim()) return null;

  const sources = sourceNames.length ? sourceNames.join('、') : '（用户直接给出的文字）';
  const content =
    '任务：从下面的公司资料里抽取**事实**。不要写文案，不要润色，不要补全。\n\n' +
    '只输出一个 JSON 对象，字段如下：\n' +
    '{\n' +
    '  "name": "公司或品牌名（原文写法，可空）",\n' +
    '  "website": "官网（可空）",\n' +
    '  "industry": "所属行业（可空）",\n' +
    '  "founded": "成立年份，只写原文出现的年份（可空）",\n' +
    '  "categories": ["产品类目", "…"],\n' +
    '  "products": ["主营产品，最多 ' +
    MAX_PRODUCTS +
    ' 条，用原文的品类词"],\n' +
    '  "markets": ["资料里明确提到的国家或区域"],\n' +
    '  "certifications": [{"name":"CE","holder":"","number":"","expiry":"","scope":"","source":"哪个文件/第几页/哪张图/哪个网址"}],\n' +
    '  "contact": {"name":"","position":"","email":"","phone":"","whatsapp":""},\n' +
    '  "evidence": [{"field":"字段名","value":"抽到的值","quote":"素材里的原文短句","source":"哪个文件/第几页/哪张图/哪个网址","kind":"text 或 image"}],\n' +
    '  "warnings": ["需要人工确认的风险"],\n' +
    '  "missingFields": ["仍然缺的字段名"]\n' +
    '}\n\n' +
    '硬规则：\n' +
    '1. certifications **只写资料里真的出现的认证**。正文里写的、证书扫描页上印的、认证 Logo 旁边的字样、视觉识别结果里的证书内容，都算「出现」。\n' +
    '2. 认证不需要核实持有人是不是这家公司，也不需要判断对应哪个 SKU；但每一项**必须写 source**。写不出 source 的认证不要写。\n' +
    '3. 行业惯例不算来源。「做这行的通常都有 CE」这种推断一律不写。\n' +
    '4. evidence 每条都要 quote（原文短句）和 source。评不出原文短句的结论，不要放进 evidence。\n' +
    '5. contact 只在资料明确写「这是本公司联系窗口」时才填；经销商、客户、物流商的联系方式不要填进来。\n' +
    '6. 数字、年份、编号、有效期只能来自原文。读不到就留空。\n\n' +
    '这份资料来自：' +
    sources +
    (url ? '\n官网：' + url : '') +
    (explicit && hint ? '\n用户这句话的意图：' + clip(hint, 300) : '') +
    '\n\n资料正文：\n' +
    material;

  try {
    const { data } = await askJson({
      orgId,
      userId,
      promptId: 'profile.facts',
      content,
      maxTokens: STAGE1_TOKENS,
    });
    if (!data) return null;
    const certifications = certRecords(data.certifications);
    /**
     * 联系人的键名要和档案列对齐（`contact_name` → `contactName`）。
     * 模型被要求写 `contact.name`，这里顺手把两种写法都认下来——
     * 不认的话，「联系人姓名」这一行会永远空着，而签名也会丢掉人名，
     * 只在签名第一行剩下一个「Sales Manager」，看着像系统没读到。
     */
    const contactSource = data.contact && typeof data.contact === 'object' ? data.contact : {};
    const contactRaw = {
      ...contactSource,
      contactName: contactSource.contactName || contactSource.name,
    };
    const contact = {};
    for (const [key, max] of CONTACT_KEYS) {
      const value = clip(contactRaw[key], max);
      if (value) contact[key] = value;
    }
    // 邮箱格式不对就丢掉：写库那一步会用 email() 校验并直接 422，
    // 与其让整次写入失败，不如这一项留空并说清楚。
    if (contact.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email)) {
      delete contact.email;
    }
    const facts = {
      name: clip(data.name, LIMITS.name),
      website: isUrl(data.website)
        ? clip(data.website, LIMITS.website)
        : isUrl(url)
          ? clip(url, LIMITS.website)
          : '',
      industry: clip(data.industry, LIMITS.industry),
      founded: clip(data.founded, LIMITS.founded),
      categories: clip(
        Array.isArray(data.categories) ? data.categories.join('、') : data.categories,
        LIMITS.categories,
      ),
      products: strList(data.products, MAX_PRODUCTS, 160),
      markets: strList(data.markets, MAX_MARKETS, 100),
      certifications,
      contact,
    };
    const evidence = evidenceList(
      [
        ...(Array.isArray(data.evidence) ? data.evidence : []),
        // 认证的来源写在证书对象上，这里补成证据，保证「每条认证都有出处」可被界面看见。
        ...certifications.map((record) => ({
          field: 'certifications',
          value: record.name + (record.number ? '（编号 ' + record.number + '）' : ''),
          quote:
            record.name +
            (record.holder ? '｜持有人 ' + record.holder : '') +
            (record.number ? '｜编号 ' + record.number : '') +
            (record.expiry ? '｜有效期至 ' + record.expiry : ''),
          source: record.source,
          sourceUrl: record.sourceUrl,
          kind: /第\s*\d+\s*页|图片/.test(record.source) ? 'image' : 'text',
        })),
      ],
      /**
       * 只有「这次只读了官网」时，才允许把网址当成没说来源的证据的出处。
       * 一旦同时读了多份文件，一条不带来源的证据就分不清出自哪一份——
       * 那样它就不是证据了。宁可不认，也不能给它安一个看着像真的来源。
       */
      sourceNames.length ? '' : url,
    );
    return {
      facts,
      evidence,
      warnings: strList(data.warnings, 8, 180),
      missingFields: strList(data.missingFields, 18, 40),
    };
  } catch {
    console.warn('[profile.facts] 事实抽取失败，保留空白字段');
    return null;
  }
}

/* ------------------------------ 第二阶段 ------------------------------ */

/**
 * 依据事实生成营销字段。**看不到原始素材**，这是有意的：
 * 它只能从 `facts` 里取材，就没有机会把素材里的数字和认证名「顺手」搬进文案。
 */
export async function composeMarketing({ orgId = '', userId = '', facts, hint = '' }) {
  const brief = {
    company: facts?.name || '',
    website: facts?.website || '',
    industry: facts?.industry || '',
    founded: facts?.founded || '',
    categories: facts?.categories || '',
    products: facts?.products || [],
    markets: facts?.markets || [],
    certifications: (facts?.certifications || []).map((record) => record.name),
  };
  if (!brief.products.length && !brief.industry && !brief.categories) return null;

  const content =
    '这是一家外贸公司的**已核实事实清单**。请据此写出销售表达类字段。\n\n' +
    '只输出一个 JSON 对象：\n' +
    '{"description":"80–140 字中文公司介绍","strengths":"可核实优势，一句一条，用；分隔",' +
    '"buyerPersonas":["理想客户，写成能筛人的句子"],"applications":["产品应用场景"],' +
    '"differentiators":"差异化卖点","brandPositioning":"一句话品牌定位",' +
    '"deliveryCapabilities":"交付能力（只能用清单里有的，没有就留空）",' +
    '"contentExclusions":"不应对外声称的内容（例如未确认的认证、产能）",' +
    '"inferred":["哪些字段是按行业惯例补写的字段名"],"warnings":["需要提醒业务员的地方"]}\n\n' +
    '硬规则：\n' +
    '1. 不引入清单里没有的数字、认证名、客户名、年份、产能、交期、价格。\n' +
    '2. 认证只能提清单里列出的那几个，一个都不能多加。\n' +
    '3. 清单里没有认证时，contentExclusions 要明确写出「未确认任何认证，不要对外声称已获认证」。\n' +
    '4. 靠行业惯例补写的字段，把字段名放进 inferred；这些字段里不得出现任何具体数字与专有名词。\n' +
    '5. 买家画像要能直接拿来筛客户：国家/渠道/品类/关注点，不要「各类客户」。\n' +
    '6. 写不出来就留空，不要用空话填满。\n\n' +
    '事实清单：\n' +
    JSON.stringify(brief, null, 2) +
    (hint ? '\n\n用户这句话的意图：' + clip(hint, 200) : '');

  try {
    const { data } = await askJson({
      orgId,
      userId,
      promptId: 'profile.marketing',
      content,
      maxTokens: 2400,
    });
    if (!data) return null;
    const marketing = {
      description: clip(data.description, LIMITS.description),
      strengths: clip(data.strengths, LIMITS.strengths),
      buyerPersonas: strList(data.buyerPersonas, MAX_PERSONAS, 240),
      applications: strList(data.applications, MAX_APPLICATIONS, 240),
      differentiators: clip(data.differentiators, LIMITS.differentiators),
      brandPositioning: clip(data.brandPositioning, LIMITS.brandPositioning),
      deliveryCapabilities: clip(data.deliveryCapabilities, LIMITS.deliveryCapabilities),
      contentExclusions: clip(data.contentExclusions, LIMITS.contentExclusions),
    };
    const inferred = strList(data.inferred, 12, 40).filter((key) => INFERABLE_FIELDS.has(key));
    return {
      marketing,
      inferred,
      evidence: evidenceList(data.evidence),
      warnings: strList(data.warnings, 8, 180),
    };
  } catch {
    console.warn('[profile.marketing] 销售表达生成失败，保留已提取事实');
    return null;
  }
}

/* ------------------------------ 签名 ------------------------------ */

/**
 * 邮件签名：**按已确认字段拼装**，不让模型自由发挥。
 *
 * 签名的价值是「每封开发信都能用」，所以它必须稳定、可复现、零风险。
 * 交给模型写，它会顺手加一句 "Leading manufacturer with 20 years experience"——
 * 那句话既没有来源，又会出现在每一封信的落款里。
 *
 * `signatureImageId` **绝不在这里产生**：图片必须是用户真实上传到资源库的那张，
 * 由设置页表单提交。这里只写文字部分，并在有图时提醒用户自己去挂。
 */
export function buildSignature({ company = '', facts = {}, marketing = {} }) {
  const contact = facts.contact || {};
  const lines = [];
  const person = [contact.contactName || contact.name, contact.position]
    .filter(Boolean)
    .join(' | ');
  if (person) lines.push(person);
  if (company) lines.push(company);
  if (marketing.brandPositioning) lines.push(clip(marketing.brandPositioning, 120));
  if (facts.website) lines.push(facts.website);
  const channels = [
    contact.email ? 'Email: ' + contact.email : '',
    contact.phone ? 'Tel: ' + contact.phone : '',
    contact.whatsapp ? 'WhatsApp: ' + contact.whatsapp : '',
  ].filter(Boolean);
  if (channels.length) lines.push(channels.join(' | '));
  // 只有公司名一行时不算签名——那是把公司名复制到了签名栏，没有意义。
  if (lines.length < 2) return '';
  return clip(lines.join('\n'), LIMITS.signature);
}

/* ------------------------------ 局部修改 ------------------------------ */

/**
 * 用户说「行业改成工业照明」时走的路。
 *
 * 为什么不复用两阶段重跑一遍：重跑会把整份草案重写一次，用户只改了一个字段，
 * 其他 17 个却可能跟着漂——而且认证会因为「上一版有名字、这一版没来源」被清空。
 * 所以这里只问「要改哪几项」，拿到补丁后**在旧草案上打补丁**，
 * 没提到的字段一个字符都不动。
 */
export async function reviseDraft({ orgId = '', userId = '', baseline = {}, instruction = '' }) {
  const current = {};
  for (const [key] of FIELDS) {
    const value = readValue(baseline, key);
    if (Array.isArray(value) ? value.length : value) current[key] = value;
  }
  if (!Object.keys(current).length) return null;
  const content =
    '这是一份已经整理好的公司档案草案。用户要求改动其中一部分。\n\n' +
    '现有草案：\n' +
    JSON.stringify(current, null, 2) +
    '\n\n用户修改要求：' +
    clip(instruction, 600) +
    '\n\n只输出**需要改动的字段**组成的 JSON 对象，键名与现有草案一致（数组字段给完整新数组）。' +
    '没被要求改的字段不要输出。\n' +
    '规则：\n' +
    '1. 不要顺手改别的字段。\n' +
    '2. 新增认证必须在 certificationsDetail 里给出 source（哪个文件/第几页/哪个网址）；给不出来就别加。\n' +
    '3. 不要引入草案里没有的新数字、认证名、客户名、年份。';
  try {
    const { data } = await askJson({
      orgId,
      userId,
      promptId: 'profile.revise',
      content,
      maxTokens: 1600,
    });
    return data && typeof data === 'object' ? data : null;
  } catch {
    console.warn('[profile.revise] 草案修改失败，保留原草案');
    return null;
  }
}

/** 读一个字段的当前值，`contact` 这类复合字段读成对象。 */
function readValue(draft, key) {
  const raw = draft?.[key];
  if (key === 'contact') return raw && typeof raw === 'object' ? raw : {};
  if (Array.isArray(raw)) return raw.map((item) => String(item ?? '')).filter(Boolean);
  if (key === 'certifications' && !raw && Array.isArray(draft?.certificationsDetail)) {
    return draft.certificationsDetail.map((record) => record.name);
  }
  return String(raw ?? '');
}

/**
 * 打补丁。**只认白名单**，且每一项都按写库的真实上限裁剪——
 * 让「超长」在服务端被消化掉，而不是等写库那一步变成 422。
 */
export function applyRevision(baseline = {}, patch = {}) {
  const merged = {};
  for (const [key] of FIELDS) merged[key] = readValue(baseline, key);
  // 认证的富信息（编号/有效期/来源）留在 certificationsDetail 里，补丁不该抹掉它。
  let detail = Array.isArray(baseline.certificationsDetail) ? baseline.certificationsDetail : [];
  let evidence = Array.isArray(baseline.evidence) ? baseline.evidence.slice() : [];
  let inferred = Array.isArray(baseline.inferred) ? baseline.inferred.slice() : [];
  const touched = [];

  for (const row of FIELDS) {
    const key = row[0];
    const label = row[1];
    if (!(key in patch)) continue;
    if (key === 'contact') {
      const next = {};
      const raw = patch.contact && typeof patch.contact === 'object' ? patch.contact : {};
      // 模型两种写法都会用：`name` 与列名 `contactName`。
      const source = { ...raw, contactName: raw.contactName || raw.name };
      for (const [sub, max] of CONTACT_KEYS) {
        const value = clip(source[sub], max);
        if (value) next[sub] = value;
      }
      if (next.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) delete next.email;
      merged.contact = { ...merged.contact, ...next };
      touched.push(label);
      continue;
    }
    if (key === 'certifications') {
      // 补丁里的认证同样要有来源：能对上旧记录的沿用旧来源，对不上的丢掉。
      const records = certRecords(
        (Array.isArray(patch.certifications) ? patch.certifications : []).map((item) => {
          const name = clip(item && typeof item === 'object' ? item.name || item.title : item, 80);
          const known = detail.find(
            (record) => record.name.toLowerCase() === String(name).toLowerCase(),
          );
          if (item && typeof item === 'object' && (item.source || item.sourceUrl)) return item;
          return known ? { ...known } : { name };
        }),
      );
      const joined = joinCertifications(records);
      merged.certifications = joined.kept.map((record) => record.name);
      detail = joined.kept;
      touched.push(label);
      continue;
    }
    if (key === 'signature') {
      // 签名由字段拼装，不接受模型直接改（会顺手塞一句没来源的 "20 years experience"）。
      // 用户真想自己写，去设置页改。
      continue;
    }
    if (
      key === 'products' ||
      key === 'markets' ||
      key === 'buyerPersonas' ||
      key === 'applications'
    ) {
      const count =
        key === 'products'
          ? MAX_PRODUCTS
          : key === 'markets'
            ? MAX_MARKETS
            : key === 'buyerPersonas'
              ? MAX_PERSONAS
              : MAX_APPLICATIONS;
      const each = key === 'markets' ? 100 : 240;
      const next = strList(patch[key], count, each);
      if (next.length) {
        merged[key] = next;
        touched.push(label);
      }
      continue;
    }
    const max = LIMITS[key] || 400;
    const next = clip(patch[key], max);
    if (next) {
      merged[key] = next;
      touched.push(label);
    }
    // 用户亲手给了值，就不再算「推断补写」。
    inferred = inferred.filter((entry) => entry !== key);
  }

  if (patch.evidence)
    evidence = [...evidence, ...evidenceList(patch.evidence)].slice(0, MAX_EVIDENCE);

  const joinedContact = merged.contact || {};
  const facts = {
    name: merged.name,
    website: merged.website,
    contact: joinedContact,
    certifications: detail,
  };
  const signature = buildSignature({
    company: merged.name,
    facts,
    marketing: { brandPositioning: merged.brandPositioning },
  });

  return {
    ...merged,
    certificationsDetail: detail,
    signature: signature || merged.signature || '',
    evidence,
    inferred,
    phases: baseline.phases || null,
    warnings: Array.isArray(baseline.warnings) ? baseline.warnings : [],
    missingFields: Array.isArray(baseline.missingFields) ? baseline.missingFields : [],
    revised: [...new Set(touched)],
  };
}

/* ------------------------------ 组装 ------------------------------ */

/**
 * 把两段结果拼成一份「与旧格式兼容、但多了 4 个字段」的草案。
 *
 * 兼容很重要：配置引导（`onboardingTurn`）和 `applyDraft` 都还在读
 * `draft.certifications.join('、')` 这种老形状，改形状会静默写不进库。
 * 新增的东西一律放在新键上（`certificationsDetail`、`phases`、`contact`）。
 */
export function assembleDraft({
  facts,
  evidence,
  marketing,
  marketingResult,
  url = '',
  company = '',
}) {
  /**
   * 这里**再**跑一次 `certRecords`，不是多余：
   * 「必须有来源」是写库前的最后一道闸，不能只依赖第一阶段那一次过滤。
   * 任何绕过 `extractFacts` 直接调 `assembleDraft` 的路径（测试、将来的新入口）
   * 都必须过同一道闸门，否则一条无主认证就能悄悄进档案。
   */
  const joined = joinCertifications(certRecords(facts.certifications || []));
  const signature = buildSignature({ company: company || facts.name, facts, marketing });
  return {
    name: facts.name || '',
    website: facts.website || url || '',
    industry: facts.industry || '',
    founded: facts.founded || '',
    categories: facts.categories || '',
    products: facts.products || [],
    markets: facts.markets || [],
    // 老形状：字符串数组。已按 2.0 的可编辑容量裁过。
    certifications: joined.kept.map((record) => record.name),
    // 新形状：带编号 / 有效期 / 来源，给界面看，也给证据用。
    certificationsDetail: joined.kept,
    contact: facts.contact || {},
    description: marketing.description || '',
    strengths: marketing.strengths || '',
    buyerPersonas: marketing.buyerPersonas || [],
    applications: marketing.applications || [],
    differentiators: marketing.differentiators || '',
    brandPositioning: marketing.brandPositioning || '',
    deliveryCapabilities: marketing.deliveryCapabilities || '',
    contentExclusions: marketing.contentExclusions || '',
    signature,
    evidence: [...(evidence || []), ...(marketingResult?.evidence || [])].slice(0, MAX_EVIDENCE),
    inferred: marketingResult?.inferred || [],
    warnings: [...(marketingResult?.warnings || [])].slice(0, 8),
    missingFields: [],
    /**
     * 阶段信息给界面用：用户有权知道「那些营销字段是编的还是抽的」。
     * `dropped` 是「认证太多没写进去」的条数——这个数字必须显示，
     * 否则用户会以为档案里的认证就是资料里的全部。
     */
    phases: {
      facts: {
        ok: Boolean(
          facts && (facts.products?.length || facts.certifications?.length || facts.name),
        ),
        certifications: joined.kept.length,
        droppedCertifications: Math.max(
          0,
          (facts.certifications || []).length - joined.kept.length,
        ),
        products: (facts.products || []).length,
        markets: (facts.markets || []).length,
        evidence: (evidence || []).length,
      },
      marketing: {
        ok: Boolean(marketingResult),
        fields: Object.values(marketing || {}).filter((value) =>
          Array.isArray(value) ? value.length : Boolean(value),
        ).length,
        inferred: (marketingResult?.inferred || []).length,
      },
    },
  };
}
