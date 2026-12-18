/**
 * robots.txt 的最小实现（RFC 9309 的常用子集）。
 *
 * 为什么要自己做：以前自建抓取直接打首页和内页，从没问过 robots。托管场景一天能抓几十上百个站，
 * 撞上 `Disallow: /` 的站是实打实的合规风险；被 Cloudflare 挡还能说是误伤，明写禁止再抓就没借口了。
 *
 * 口径：
 *  - 只认 `User-agent` 组里的 `Disallow` / `Allow`，`Crawl-delay` / `Sitemap` 忽略（我们不按站点限速，靠并发控制）；
 *  - 匹配规则按标准来：最长匹配优先，长度相同 Allow 胜；支持 `*` 通配和 `$` 结尾锚定；
 *  - 取不到（404 / 超时 / 连不上 / 不是 robots 格式）**一律放行** —— 拿不到规则就当成没有规则，
 *    否则一次网络抖动会让整批官网静默失联，比违规更难查；
 *  - 两级缓存：进程内 Map（一级，命中零成本）+ 调用方注入的持久存储（二级，落 `crawl_cache` 的 kind='robots'）。
 *    只有一级的话，多实例部署或者一次发布重启就把缓存清空了，每个站都要重新拉一遍。
 *  - 只有「明确的事实」才进缓存：2xx 有内容的规则，或 404/410 明确没有这个文件。
 *    超时 / 连不上 / 403 / 5xx 都不写缓存 —— 那可能是对方临时抽风，缓存下来会让整批站点静默失联。
 */

export type RobotsGroup = { agents: string[]; disallow: string[]; allow: string[] };

export type RobotsRules = { groups: RobotsGroup[] };

export const ROBOTS_TTL_MS = 60 * 60_000;

/** robots.txt 的原始响应（`text` 截断到 120KB 足够，真实文件很少超过 10KB） */
export type RobotsFetch = { status: number; text: string };

/**
 * 二级缓存。由调用方注入（`self-crawl.ts` 用租户作用域的 crawl_cache 实现），
 * 这样 robots.ts 本身不依赖数据库，单测可以直接塞一个内存 Map 进去。
 * `expiresAt` 是毫秒时间戳，已过期的行由这里判断，实现方不用自己过滤。
 */
export type RobotsStore = {
  get(origin: string): Promise<{ text: string; expiresAt: number } | null>;
  set?(origin: string, text: string, expiresAt: number): Promise<void>;
};

/** 解析 robots.txt。不是 robots 格式（比如返回了首页 HTML）时得到的 groups 为空 = 全部放行。 */
export function parseRobots(text: string): RobotsRules {
  const groups: RobotsGroup[] = [];
  let cur: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const val = m[2]!.trim();
    if (key === "user-agent") {
      // 连续多个 User-agent 属于同一组；遇到其它指令后再出现 User-agent 才是新组
      if (!cur || !lastWasAgent) {
        cur = { agents: [], disallow: [], allow: [] };
        groups.push(cur);
      }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === "disallow") cur.disallow.push(val);
    else if (key === "allow") cur.allow.push(val);
  }
  return { groups };
}

/** 原文 → 规则。空文本 / 解析不出任何组（比如返回的是首页 HTML）→ null，等于全部放行。 */
function rulesFromText(text: string): RobotsRules | null {
  if (!text.trim()) return null;
  const parsed = parseRobots(text);
  return parsed.groups.length ? parsed : null;
}

function pathMatches(pattern: string, pathname: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  const anchored = p.endsWith("$");
  const body = anchored ? p.slice(0, -1) : p;
  const rx = new RegExp(`^${body.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*")}${anchored ? "$" : ""}`);
  return rx.test(pathname);
}

/**
 * 这个路径能不能抓。`agents` 是我们自己的 bot 标识（按具体度优先），最后才退回 `*`。
 * 拿不到规则 → true（放行）。
 */
export function robotsAllows(rules: RobotsRules | null | undefined, pathname: string, agents: string[] = []): boolean {
  if (!rules || !rules.groups.length) return true;
  const wanted = [...agents.map((a) => a.toLowerCase()), "*"];
  let group: RobotsGroup | undefined;
  for (const agent of wanted) {
    group = rules.groups.find((g) => g.agents.includes(agent));
    if (group) break;
  }
  if (!group) return true;
  // 最长匹配优先；同长度 Allow 胜（所以 Allow 先算，Disallow 只用严格大于覆盖）
  let best = -1;
  let allowed = true;
  for (const list of [group.allow, group.disallow]) {
    const ok = list === group.allow;
    for (const pattern of list) {
      if (!pathMatches(pattern, pathname)) continue;
      if (pattern.trim().length > best) {
        best = pattern.trim().length;
        allowed = ok;
      }
    }
  }
  return best < 0 ? true : allowed;
}

type CacheEntry = { at: number; rules: RobotsRules | null };
const cache = new Map<string, CacheEntry>();

export function clearRobotsCache() {
  cache.clear();
}

/**
 * 值不值得记下来。
 *  - 2xx 且有内容 → 有规则，记；
 *  - 404 / 410 → 明确没有这个文件，记一条空文本，省掉以后的重复请求；
 *  - 其余（超时 status=0、403、429、5xx、2xx 但空 body）→ 不记，下次重新问。
 */
function cacheable(status: number, text: string): boolean {
  if (status === 404 || status === 410) return true;
  return status >= 200 && status < 300 && !!text.trim();
}

async function readStore(store: RobotsStore | undefined, origin: string, now: number): Promise<{ text: string } | null> {
  if (!store) return null;
  try {
    const row = await store.get(origin);
    if (!row) return null;
    if (row.expiresAt && row.expiresAt <= now) return null;
    return { text: String(row.text ?? "") };
  } catch {
    // 二级缓存只是省事手段：读不出来就当没命中，绝不影响抓取
    return null;
  }
}

async function writeStore(store: RobotsStore | undefined, origin: string, text: string, expiresAt: number) {
  if (!store?.set) return;
  try {
    await store.set(origin, text, expiresAt);
  } catch {
    /* 写不进去不影响本次抓取 */
  }
}

/**
 * 取某台主机的规则。`fetcher` 由调用方注入（复用同一套 UA 和超时），返回 status + 文本。
 * 返回 null = 拿不到规则 = 全部放行。
 *
 * 查找顺序：进程内 Map → 注入的持久存储 → 真的发请求。
 */
export async function robotsFor(
  origin: string,
  fetcher: (url: string) => Promise<RobotsFetch>,
  opts: { ttlMs?: number; now?: () => number; store?: RobotsStore } = {},
): Promise<RobotsRules | null> {
  const ttl = opts.ttlMs ?? ROBOTS_TTL_MS;
  const now = opts.now ?? Date.now;
  const key = origin;
  const hit = cache.get(key);
  if (hit && now() - hit.at < ttl) return hit.rules;

  // 二级：落库的规则（别的实例写的、或者上次进程留下的）
  const stored = await readStore(opts.store, key, now());
  if (stored) {
    const rules = rulesFromText(stored.text);
    cache.set(key, { at: now(), rules });
    return rules;
  }

  let status = 0;
  let text = "";
  try {
    const r = await fetcher(`${origin.replace(/\/+$/, "")}/robots.txt`);
    status = Number(r?.status) || 0;
    text = String(r?.text ?? "").slice(0, 120_000);
  } catch {
    // 抛异常 == 拿不到规则 == 放行，而且不缓存（下次还要问）
    return null;
  }
  if (!cacheable(status, text)) return null;

  const rules = status >= 200 && status < 300 ? rulesFromText(text) : null;
  cache.set(key, { at: now(), rules });
  await writeStore(opts.store, key, status >= 200 && status < 300 ? text : "", now() + ttl);
  return rules;
}
