/** 市场名、ISO 国家码、英文地名。地图检索必须用英文地名，国家码按渠道再决定大小写。 */

export const MARKETS: Record<string, { iso: string; en: string }> = {
  沙特: { iso: "SA", en: "Saudi Arabia" },
  沙特阿拉伯: { iso: "SA", en: "Saudi Arabia" },
  阿联酋: { iso: "AE", en: "United Arab Emirates" },
  英国: { iso: "GB", en: "United Kingdom" },
  德国: { iso: "DE", en: "Germany" },
  美国: { iso: "US", en: "United States" },
  法国: { iso: "FR", en: "France" },
  西班牙: { iso: "ES", en: "Spain" },
  意大利: { iso: "IT", en: "Italy" },
  土耳其: { iso: "TR", en: "Turkey" },
  埃及: { iso: "EG", en: "Egypt" },
  巴西: { iso: "BR", en: "Brazil" },
  印度: { iso: "IN", en: "India" },
  加拿大: { iso: "CA", en: "Canada" },
  墨西哥: { iso: "MX", en: "Mexico" },
  荷兰: { iso: "NL", en: "Netherlands" },
  波兰: { iso: "PL", en: "Poland" },
  卡塔尔: { iso: "QA", en: "Qatar" },
  科威特: { iso: "KW", en: "Kuwait" },
  阿曼: { iso: "OM", en: "Oman" },
  巴林: { iso: "BH", en: "Bahrain" },
  以色列: { iso: "IL", en: "Israel" },
  越南: { iso: "VN", en: "Vietnam" },
  泰国: { iso: "TH", en: "Thailand" },
  马来西亚: { iso: "MY", en: "Malaysia" },
  印度尼西亚: { iso: "ID", en: "Indonesia" },
  印尼: { iso: "ID", en: "Indonesia" },
  菲律宾: { iso: "PH", en: "Philippines" },
  新加坡: { iso: "SG", en: "Singapore" },
  日本: { iso: "JP", en: "Japan" },
  韩国: { iso: "KR", en: "South Korea" },
  澳大利亚: { iso: "AU", en: "Australia" },
  新西兰: { iso: "NZ", en: "New Zealand" },
  智利: { iso: "CL", en: "Chile" },
  哥伦比亚: { iso: "CO", en: "Colombia" },
  秘鲁: { iso: "PE", en: "Peru" },
  阿根廷: { iso: "AR", en: "Argentina" },
  南非: { iso: "ZA", en: "South Africa" },
  尼日利亚: { iso: "NG", en: "Nigeria" },
  摩洛哥: { iso: "MA", en: "Morocco" },
  俄罗斯: { iso: "RU", en: "Russia" },
  "saudi arabia": { iso: "SA", en: "Saudi Arabia" },
  uae: { iso: "AE", en: "United Arab Emirates" },
  "united arab emirates": { iso: "AE", en: "United Arab Emirates" },
  uk: { iso: "GB", en: "United Kingdom" },
  "united kingdom": { iso: "GB", en: "United Kingdom" },
  germany: { iso: "DE", en: "Germany" },
  "united states": { iso: "US", en: "United States" },
  usa: { iso: "US", en: "United States" },
  france: { iso: "FR", en: "France" },
  spain: { iso: "ES", en: "Spain" },
  italy: { iso: "IT", en: "Italy" },
  turkey: { iso: "TR", en: "Turkey" },
  egypt: { iso: "EG", en: "Egypt" },
  brazil: { iso: "BR", en: "Brazil" },
  india: { iso: "IN", en: "India" },
};

/**
 * 发现轮次往下翻时按城市铺开（地图按城市比按全国拿到的结果更多且不重样）。
 *
 * 选城标准（2026-11 按「宠物喂食用品」重写，旧表是酒店布草时代的**旅游城市**逻辑）：
 *   1. 清关口岸 —— 进口商真正提货的地方（Jebel Ali / Hamburg / Long Beach / Santos…）；
 *   2. 区域分销枢纽 —— 州级/大区级批发商仓库所在地（New Jersey、NRW、Lombardy、Gujarat…）；
 *   3. 该品类批发集散地 —— 有宠物用品批发市场或产业集群的城市。
 * 刻意**不再**放纯旅游/会展城市（Las Vegas、Venice、Goa、Hurghada、Antalya 那批），
 * 它们对 B2B 买家的召回几乎全是酒店和零售店，白花地图钱。
 *
 * 覆盖全部 39 个市场（`MARKETS` 里出现过的 ISO）。缺一个国家的后果不是"少几个城市"，
 * 而是 `discoveryParams` 的 `spots=1` —— 只能按词对翻几轮就 `return null`，这个市场直接停止发现。
 */
export const MARKET_CITIES: Record<string, string[]> = {
  // ── 中东 ──
  SA: ["Riyadh", "Jeddah", "Dammam", "Al Khobar", "Buraydah", "Tabuk", "Abha", "Al Ahsa", "Jubail", "Madinah"],
  AE: ["Dubai", "Abu Dhabi", "Sharjah", "Ajman", "Al Ain", "Ras Al Khaimah", "Fujairah"],
  QA: ["Doha", "Al Rayyan", "Al Wakrah", "Mesaieed"],
  KW: ["Kuwait City", "Hawalli", "Al Ahmadi", "Farwaniya", "Shuwaikh"],
  OM: ["Muscat", "Sohar", "Salalah", "Duqm", "Nizwa"],
  BH: ["Manama", "Riffa", "Muharraq", "Hidd"],
  IL: ["Tel Aviv", "Haifa", "Ashdod", "Jerusalem", "Netanya", "Beer Sheva"],

  // ── 欧洲 ──
  GB: ["London", "Manchester", "Birmingham", "Leeds", "Glasgow", "Bristol", "Liverpool", "Newcastle", "Southampton", "Nottingham", "Sheffield", "Cardiff"],
  DE: ["Hamburg", "Bremen", "Berlin", "Munich", "Frankfurt", "Cologne", "Dusseldorf", "Stuttgart", "Nuremberg", "Hanover", "Leipzig", "Mannheim"],
  FR: ["Paris", "Lyon", "Marseille", "Lille", "Bordeaux", "Toulouse", "Nantes", "Strasbourg", "Le Havre", "Rennes"],
  ES: ["Madrid", "Barcelona", "Valencia", "Bilbao", "Seville", "Zaragoza", "Malaga", "Murcia", "Alicante", "Las Palmas"],
  IT: ["Milan", "Rome", "Turin", "Bologna", "Florence", "Naples", "Genoa", "Verona", "Padua", "Bari"],
  NL: ["Amsterdam", "Rotterdam", "The Hague", "Utrecht", "Eindhoven", "Tilburg", "Venlo"],
  PL: ["Warsaw", "Krakow", "Wroclaw", "Poznan", "Gdansk", "Lodz", "Katowice"],
  TR: ["Istanbul", "Ankara", "Izmir", "Bursa", "Antalya", "Konya", "Adana", "Gaziantep", "Kayseri", "Mersin"],
  RU: ["Moscow", "Saint Petersburg", "Yekaterinburg", "Novosibirsk", "Kazan", "Nizhny Novgorod"],

  // ── 美洲 ──
  US: ["New Jersey", "New York", "Los Angeles", "Long Beach", "Miami", "Chicago", "Dallas", "Houston", "Atlanta", "Seattle", "Boston", "Philadelphia", "Phoenix", "Denver", "Charlotte", "Nashville", "Minneapolis", "St. Louis", "Kansas City", "Detroit"],
  CA: ["Toronto", "Vancouver", "Montreal", "Calgary", "Edmonton", "Ottawa", "Winnipeg", "Mississauga"],
  MX: ["Mexico City", "Guadalajara", "Monterrey", "Puebla", "Tijuana", "Queretaro", "Merida", "Leon"],
  BR: ["Sao Paulo", "Rio de Janeiro", "Curitiba", "Belo Horizonte", "Porto Alegre", "Salvador", "Recife", "Santos", "Fortaleza", "Campinas"],
  CL: ["Santiago", "Valparaiso", "Concepcion", "Antofagasta", "Iquique"],
  CO: ["Bogota", "Medellin", "Cali", "Barranquilla", "Cartagena", "Bucaramanga"],
  PE: ["Lima", "Callao", "Arequipa", "Trujillo", "Chiclayo"],
  AR: ["Buenos Aires", "Cordoba", "Rosario", "Mendoza", "La Plata", "Salta"],

  // ── 亚洲 ──
  IN: ["Mumbai", "Delhi", "Bengaluru", "Chennai", "Hyderabad", "Ahmedabad", "Kolkata", "Pune", "Surat", "Jaipur", "Kochi", "Ludhiana"],
  VN: ["Ho Chi Minh City", "Hanoi", "Da Nang", "Hai Phong", "Can Tho", "Binh Duong"],
  TH: ["Bangkok", "Chonburi", "Nonthaburi", "Chiang Mai", "Phuket", "Khon Kaen"],
  MY: ["Kuala Lumpur", "Penang", "Johor Bahru", "Shah Alam", "Ipoh", "Kuching", "Kota Kinabalu"],
  ID: ["Jakarta", "Surabaya", "Bandung", "Medan", "Semarang", "Tangerang", "Bekasi"],
  PH: ["Manila", "Quezon City", "Cebu", "Davao", "Subic", "Batangas"],
  SG: ["Singapore"],
  JP: ["Tokyo", "Osaka", "Yokohama", "Nagoya", "Kobe", "Fukuoka", "Sapporo"],
  KR: ["Seoul", "Busan", "Incheon", "Daegu", "Gwangju", "Daejeon"],

  // ── 大洋洲 ──
  AU: ["Sydney", "Melbourne", "Brisbane", "Perth", "Adelaide", "Gold Coast"],
  NZ: ["Auckland", "Wellington", "Christchurch", "Hamilton"],

  // ── 非洲 ──
  EG: ["Cairo", "Alexandria", "Giza", "Port Said", "Suez", "Damietta", "Tanta", "Mansoura"],
  ZA: ["Johannesburg", "Cape Town", "Durban", "Pretoria", "Port Elizabeth", "Bloemfontein"],
  NG: ["Lagos", "Abuja", "Kano", "Port Harcourt", "Ibadan", "Aba"],
  MA: ["Casablanca", "Rabat", "Marrakech", "Tangier", "Agadir", "Fes"],
};

const MARKETS_BY_ENGLISH_NAME = new Map(Object.values(MARKETS).map((market) => [market.en.toLowerCase(), market]));

export function countryIso(country: string) {
  const key = country.trim();
  const mapped = MARKETS[key] || MARKETS[key.toLowerCase()] || MARKETS_BY_ENGLISH_NAME.get(key.toLowerCase());
  if (mapped) return mapped.iso;
  return /^[a-z]{2}$/i.test(key) ? key.toUpperCase() : "";
}

/** 地图、领英、Facebook 的地区字段用英文国名，不再把「沙特」原样送进去。 */
export function countryLocation(country: string) {
  const key = country.trim();
  const mapped = MARKETS[key] || MARKETS[key.toLowerCase()];
  if (mapped) return mapped.en;
  if (/^[a-z]{2}$/i.test(key)) {
    const hit = Object.values(MARKETS).find((m) => m.iso === key.toUpperCase());
    if (hit) return hit.en;
  }
  return key;
}

export function sameCountry(a: string, b: string) {
  if (!a.trim() || !b.trim()) return !a.trim() && !b.trim();
  const ia = countryIso(a);
  const ib = countryIso(b);
  if (ia && ib) return ia === ib;
  const la = countryLocation(a).toLowerCase();
  const lb = countryLocation(b).toLowerCase();
  return Boolean(la && lb && la === lb);
}

/**
 * 任务里「渠道组合」能勾的渠道 —— 2026-11-29 按 12 步链路收成四条：
 *   地图（第 3 步）、网页搜索（第 5 步）、官网邮箱（第 10 步）、官网正文（第 6 步）。
 *
 * 旧的 linkedin / facebook / whatsapp 三条外围采集渠道已整体下线：它们原本用来
 * 「大面积发现 + 补联系方式」，但补联系方式现在只剩官网公开邮箱与 Tavily 两档，
 * 发现只走地图与网页搜索。删掉之后，老任务里存着的这三个 id 会被 `parseChannelMix`
 * 静默丢弃（不在 CHANNEL_IDS 里 = 不认识），活动自动落回默认组合，不会报错。
 *
 * ⚠️ 注意区分：这里删的是「用户能勾的采集渠道」，**不是** `lib/actors/catalog.ts` 里的
 * actor 渠道。第 7 步（memo23 领英员工搜索）和第 8 步（bluesky profileUrls 按人换邮箱）
 * 的 run 仍然把 channel 记成 `linkedin`，这两步一个字都不能动。
 */
export const CHANNEL_IDS = ["maps", "search", "contacts", "content"] as const;
export type MixChannel = (typeof CHANNEL_IDS)[number];

/** 发现阶段只跑地图 + 网页搜索（海关是固定步骤，不在渠道组合里）。 */
export const DISCOVERY_CHANNELS: MixChannel[] = ["maps", "search"];

export const DEFAULT_MIX: MixChannel[] = ["maps", "search", "contacts", "content"];

export const CHANNEL_LABELS: Record<MixChannel, string> = {
  maps: "Google 地图",
  search: "网页搜索",
  contacts: "官网邮箱",
  content: "官网正文",
};

export function parseChannelMix(raw: unknown): MixChannel[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(raw) as unknown;
            return Array.isArray(parsed) ? parsed : raw.split(/[,，\s]+/);
          } catch {
            return raw.split(/[,，\s]+/);
          }
        })()
      : [];
  const out: MixChannel[] = [];
  for (const item of list) {
    const id = String(item ?? "").trim() as MixChannel;
    if (CHANNEL_IDS.includes(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 空配置用默认组合；存过组合就完全照办，不做任何自动追加。
 *
 * 旧实现会在「选中的组合恰好等于 DEFAULT_MIX」时往里追加 TikTok（按条计费），
 * 用户看到的就是默认那几个勾，却每轮都多花一笔。TikTok 渠道已整体下线，
 * 老活动里存的 `"tiktok"` 会被 parseChannelMix 静默丢掉（不在 CHANNEL_IDS 里）。
 */
export function resolveChannelMix(selected: unknown): MixChannel[] {
  const clean = parseChannelMix(selected);
  return clean.length ? clean : [...DEFAULT_MIX];
}
