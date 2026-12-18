"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  Building2,
  Plus,
  Sparkles,
  X,
  Check,
  CircleCheck,
  CircleDot,
  Clock3,
  Coins,
  Gauge,
  Globe,
  Hourglass,
  ListChecks,
  Pause,
  PenLine,
  Play,
  Rocket,
  Save,
  Send,
  ShieldCheck,
  SkipForward,
  TriangleAlert,
  Zap,
  type LucideIcon,
} from "lucide-react";
import CampaignDetail from "./CampaignDetail";
import { readCache, writeCache } from "../components/client-cache";
import type { MarketPlan } from "@/lib/market-plan";
import { ALL_PRODUCT_LINES, ALL_PRODUCT_LINES_VALUE, CUSTOM_PRODUCT_LINES, productCandidates } from "@/lib/product-lines";
import { eventInFeed, FEED_FILTERS, newestFirst } from "@/lib/autopilot/feed";
import { completedCopy, doneChipLabel } from "@/lib/autopilot/end-copy";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Chip,
  EmptyState,
  Field,
  Input,
  Notice,
  Textarea,
  PageHeader,
  Progress,
  Select,
  Spinner,
  CAMPAIGN_STATUS,
  cx,
  statusOf,
  toneOf,
} from "../components/ui";

type Campaign = {
  id: string; status: string; countries: string[]; buyerTypes: string[];
  budgetMode: string; budgetValue: number; pace: string; automation: string;
  /** 本任务只推哪条产品线（0044）；空串 = 全部产品线 */
  product?: string;
  /** 补邮箱降级原因码（0050）：非空表示 Hunter 额度用尽、改走网页兜底，产出要人工确认 */
  emailDegradeReason?: string;
  smtpId: string; dailyCap: number; createdAt: string;
  /** 第一次启动的时间；草稿态还没启动就是空前（卡片上退回显示创建时间） */
  startedAt?: string | null;
  summary?: { leads: number; researched?: number; endCode?: string | null; qualified: number; pending: number; queued: number; sent: number; replied: number; note: string; outcome?: { accepted: number; human: number } };
};
type Preflight = {
  units: number; estimatedCredits: number; balance: number;
  /** estimatePlan 的原始口径：三种模式的主语不同，预检查要按它换说法 */
  estimate?: { mode: "reserve" | "fixed" | "goal"; spendable: number; capCredits: number; goalQualifiedLeads: number; reserveCredits: number };
  autoSend?: { need: number; have: number; unlocked: boolean; message: string };
  output?: { letters: number; companies: [number, number]; yieldPct: number; minutes: number; days: number; basis: "history" | "default" }; warnings: string[]; blocks?: string[]; ready: boolean;
  suggestedMailboxId?: string;
};
type LiveEvent = { type: string; payload: Record<string, unknown>; at: string; campaignId: string; seq?: number };
type Unit = { id: string; country: string; buyerType: string; status: string };

const REGIONS: Record<string, string[]> = {
  北美: ["美国", "加拿大", "墨西哥"],
  西欧: ["德国", "英国", "法国", "荷兰", "意大利", "西班牙"],
  中东: ["沙特", "阿联酋", "卡塔尔", "科威特", "以色列", "土耳其"],
  东南亚: ["越南", "泰国", "马来西亚", "印度尼西亚", "菲律宾", "新加坡"],
  拉美: ["巴西", "智利", "哥伦比亚", "秘鲁", "阿根廷"],
};
const COUNTRIES = [
  "美国", "加拿大", "墨西哥", "德国", "英国", "法国", "荷兰", "意大利", "西班牙", "波兰",
  "沙特", "阿联酋", "卡塔尔", "科威特", "以色列", "土耳其", "埃及",
  "越南", "泰国", "马来西亚", "印度尼西亚", "菲律宾", "新加坡", "印度", "日本", "韩国", "澳大利亚",
  "巴西", "智利", "哥伦比亚", "秘鲁", "阿根廷", "南非", "尼日利亚",
];
const MAX_COUNTRIES = 12;
/** 用户最多勾 8 类（接口 zod 同样是 .max(8)）；AI 一次最多给 6 类候选，见 lib/buyer-suggest.ts */
const MAX_BUYERS = 8;
/** 新建任务时默认勾选前几类：勾太多会撞国家 × 客户类型的 48 个单元上限 */
const DEFAULT_BUYERS = 3;
type BuyerSuggestion = { type: string; reason: string };
const MODES = [
  { id: "keep_balance", label: "保留余额运行" },
  { id: "fixed_credits", label: "固定积分预算" },
  { id: "qualified_leads", label: "合格线索目标" },
];

/**
 * 三种预算模式下面那个数字是**三个不同量纲**（保留积分 / 任务积分 / 合格线索条数），
 * 所以标签、提示、默认值必须跟着换 —— 否则「填 100」在三种模式里是三个意思：
 *   保留余额 100 = 账上留 100 不动（越多越省）；
 *   固定预算 100 = 本任务最多花 100 积分；
 *   合格线索 100 = 要攒 100 条合格线索（约 1000 积分）。
 */
const CREDIT_PER_LETTER = 10; // 与 lib/autopilot/budget.ts 的 CREDIT_PER_LEAD 对齐，这里只用于界面提示
const BUDGET_FIELDS: Record<string, { label: string; hint: (value: number, balance: number) => string }> = {
  keep_balance: {
    label: "账户保留积分",
    hint: (value, balance) => `留这么多积分不动，其余用于本任务。当前余额 ${balance}，预计可用 ${Math.max(0, balance - value)}`,
  },
  fixed_credits: {
    label: "任务预算（积分）",
    hint: () => `本任务最多花这么多。只管写信（每封 ${CREDIT_PER_LETTER} 积分），找客户、补邮箱、找负责人的采集费按实际花费另扣（$1 = 100 积分）`,
  },
  qualified_leads: {
    label: "目标合格线索（条）",
    hint: (value) => `攒够 ${value} 条达到合格线的线索就停，预计约 ${value * CREDIT_PER_LETTER} 积分`,
  },
};
/** 三种模式下同一个 budgetValue 的单位不同，列表/详情里必须带单位说 */
const BUDGET_DEFAULT: Record<string, number> = { keep_balance: 200, fixed_credits: 200, qualified_leads: 50 };
function budgetSummary(mode: string, value: number) {
  if (mode === "keep_balance" || mode === "reserve") return `保留 ${value} 积分`;
  if (mode === "qualified_leads" || mode === "goal") return `目标 ${value} 条`;
  return `预算 ${value} 积分`;
}

/**
 * 卡片上的紧凑时间：`11-22 10:50`。
 * 卡片宽度有限，带年份的完整时间会换行；同一年的任务看月日就够了，跨年的回退到带年份。
 */
function shortTime(iso: string | null | undefined) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  const md = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return d.getFullYear() === new Date().getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}-${md} ${hm}`;
}

export default function Autopilot() {
  const [countries, setCountries] = useState<string[]>(["沙特"]);
  const [buyers, setBuyers] = useState<string[]>([]);
  /** AI 按品牌资料推荐的客户类型；用户改过选择后，切换品牌也不再覆盖 */
  const [suggest, setSuggest] = useState<{ companyName: string; product: string; suggestions: BuyerSuggestion[]; source: string } | null>(null);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [buyersTouched, setBuyersTouched] = useState(false);
  const [extraBuyers, setExtraBuyers] = useState<string[]>([]);
  const [newBuyer, setNewBuyer] = useState("");
  const [newCountry, setNewCountry] = useState("");
  const [keywords, setKeywords] = useState("");
  const [excluded, setExcluded] = useState("");
  const [firstRoundMaps, setFirstRoundMaps] = useState(false);
  const [mode, setMode] = useState("fixed_credits");
  // 每个模式各记一份：切到「合格线索目标」时不会被 200 积分那个数当成 200 条
  const [budgets, setBudgets] = useState<Record<string, number>>(() => ({ ...BUDGET_DEFAULT }));
  const budget = budgets[mode] ?? BUDGET_DEFAULT.fixed_credits!;
  const setBudget = (value: number) => setBudgets((prev) => ({ ...prev, [mode]: value }));
  const [pace, setPace] = useState("balanced");
  const [automation, setAutomation] = useState("draft_only");
  const [smtpId, setSmtpId] = useState("");
  const [smtp, setSmtp] = useState<{ id: string; email: string; companyIds?: string[]; paused?: boolean }[]>([]);
  const [brands, setBrands] = useState<{ id: string; name: string; senderName?: string; senderTitle?: string; product?: string; mainCategories?: string }[]>([]);
  const [companyId, setCompanyId] = useState("");
  /**
   * 本任务只推哪一条产品线（品类）。**必须选**（可以先选「全部产品线」）。
   * 空串 = 还没选 —— 没选之前不推荐客户类型、也不让创建任务：
   * 客户类型是「按这条产品线该找谁」推出来的，没有品类的推荐等于瞎猜。
   * 单选而不是多选：国家 × 客户类型已经能到 48 个单元，再乘品类会瞬间打满上限、预算翻倍。
   */
  const [productChoice, setProductChoice] = useState("");
  const [customProduct, setCustomProduct] = useState("");
  const brand = brands.find((b) => b.id === companyId);
  /** 下拉候选：公司「主要产品线」+ 主打品类，按行/逗号/顿号拆开去重 */
  const productOptions = productCandidates(brand?.product, brand?.mainCategories);
  const customFilled = productChoice !== CUSTOM_PRODUCT_LINES || customProduct.trim().length > 0;
  /** 品类是否已经选定（含「全部产品线」，以及自定义且填了字） */
  const productChosen = Boolean(productChoice) && customFilled;
  /** 真正提交给后端的品类；空串表示沿用公司档案的全部产品线 */
  const taskProduct = productChoice === CUSTOM_PRODUCT_LINES ? customProduct.trim() : productChoice === ALL_PRODUCT_LINES_VALUE ? "" : productChoice;
  const [marketPlan, setMarketPlan] = useState<MarketPlan | null>(null);
  const [applyingPlan, setApplyingPlan] = useState(false);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketCountry, setMarketCountry] = useState("");
  const [marketBuyer, setMarketBuyer] = useState("");
  const researchCountry = countries.includes(marketCountry) ? marketCountry : countries[0];
  const researchBuyer = buyers.includes(marketBuyer) ? marketBuyer : buyers[0];
  const activePlan = marketPlan && marketPlan.companyId === companyId && countries.includes(marketPlan.country) && buyers.includes(marketPlan.buyerType) ? marketPlan : null;
  const [pool, setPool] = useState<string[]>([]);
  const [dailyCap, setDailyCap] = useState(20);
  const [scoreThreshold, setScoreThreshold] = useState(70);
  const [feed, setFeed] = useState("全部");
  const [pre, setPre] = useState<Preflight | null>(null);
  const sendLocked = Boolean(pre?.autoSend && !pre.autoSend.unlocked);
  useEffect(() => {
    if (sendLocked && automation === "full") setAutomation("draft_only");
  }, [sendLocked, automation]);
  const [campaigns, setCampaigns] = useState<Campaign[]>(() => readCache<Campaign[]>("campaigns") ?? []);
  const [active, setActive] = useState<Campaign | null>(null);
  /** 托管页三个视图：任务列表 / 新建 / 任务详情（地址栏 ?id= 或 ?new=1，刷新后停在原处） */
  const [view, setViewState] = useState<"list" | "new" | "detail">("list");
  const setView = useCallback((v: "list" | "new" | "detail", id?: string) => {
    setViewState(v);
    try {
      const url = new URL(location.href);
      url.searchParams.delete("id");
      url.searchParams.delete("new");
      if (v === "detail" && id) url.searchParams.set("id", id);
      if (v === "new") url.searchParams.set("new", "1");
      history.replaceState(null, "", url.toString());
    } catch {
      /* ignore */
    }
  }, []);
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [msg, setMsg] = useState("");
  const esRef = useRef<EventSource | null>(null);

  const toggle = (arr: string[], v: string, set: (x: string[]) => void, max = 99) =>
    set(arr.includes(v) ? arr.filter((x) => x !== v) : arr.length >= max ? arr : [...arr, v]);

  /**
   * 客户类型按「品牌 + 选定的产品线」推荐：
   * · 没选品类不请求 —— 不知道推哪条产品线时推出来的客户类型是瞎猜；
   * · 品类换了重新推荐（缓存指纹里带产品线，不会把喂食器的推荐拿去给饮水器用）；
   * · 自定义输入防抖 400ms，免得每敲一个字打一次模型。
   */
  useEffect(() => {
    if (!companyId || !productChosen) {
      setSuggest(null);
      setSuggestLoading(false);
      return;
    }
    let stop = false;
    const timer = setTimeout(() => {
      setSuggestLoading(true);
      const q = new URLSearchParams({ companyId });
      if (taskProduct) q.set("product", taskProduct);
      fetch(`/api/autopilot/buyer-types?${q}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (stop || !d) return;
          setSuggest(d);
          if (!buyersTouched) setBuyers((d.suggestions as BuyerSuggestion[]).slice(0, DEFAULT_BUYERS).map((x) => x.type));
        })
        .catch(() => {})
        .finally(() => !stop && setSuggestLoading(false));
    }, 400);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, productChosen, taskProduct]);

  const addCountry = (name: string) => {
    const v = name.trim();
    if (!v || countries.includes(v) || countries.length >= MAX_COUNTRIES) return;
    setCountries([...countries, v]);
  };
  const addBuyer = (name: string) => {
    // 以前截到 20 字，把「宠物连锁零售采购（Pet retail」这类描述从括号中间切断，
    // 残缺括号一路传到检索层（Hunter 直接 400）。这里只做防滥用的宽松上限，正常描述（<40 字）不受影响。
    const v = name.trim().slice(0, 80);
    if (!v || buyers.includes(v) || buyers.length >= MAX_BUYERS) return;
    setBuyersTouched(true);
    if (!(suggest?.suggestions ?? []).some((x) => x.type === v) && !extraBuyers.includes(v)) setExtraBuyers([...extraBuyers, v]);
    setBuyers([...buyers, v]);
  };

  const loadCampaigns = useCallback(async () => {
    const r = await fetch("/api/autopilot/campaigns", { cache: "no-store" });
    const list = r.ok ? ((await r.json()).campaigns ?? []) : [];
    setCampaigns(list);
    if (r.ok) writeCache("campaigns", list);
    return list as Campaign[];
  }, []);

  // 任务列表：有任务在跑时每 6 秒自动更新一次数字，不用手动刷新
  const anyRunning = campaigns.some((c) => c.status === "running");
  useEffect(() => {
    if (view !== "list" || !anyRunning) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void loadCampaigns();
    }, 6000);
    return () => clearInterval(timer);
  }, [view, anyRunning, loadCampaigns]);

  // 首次进入：地址栏带 ?id= 就打开那个任务，带 ?new=1 或还没有任务就进新建页，否则看任务列表
  useEffect(() => {
    void loadCampaigns().then((list) => {
      const q = new URLSearchParams(location.search);
      const id = q.get("id");
      const hit = id ? list.find((c) => c.id === id) : undefined;
      if (hit) {
        setActive(hit);
        setViewState("detail");
      } else if (q.get("new") === "1" || list.length === 0) {
        setViewState("new");
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    fetch("/api/settings", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        const accounts = (d.smtpAccounts ?? []) as { id: string; email: string; companyIds?: string[]; paused?: boolean }[];
        setSmtp(accounts);
        setBrands(((d.companies ?? []) as { id: string; name: string; senderName?: string; senderTitle?: string; product?: string; mainCategories?: string }[]).map((c) => ({ id: c.id, name: c.name, senderName: c.senderName, senderTitle: c.senderTitle, product: c.product, mainCategories: c.mainCategories })));
        setSmtpId((prev) => prev || (accounts.length === 1 ? accounts[0].id : ""));
        setPool((prev) => (prev.length ? prev : accounts.length === 1 ? [accounts[0].id] : []));
      })
      .catch(() => {});
  }, [loadCampaigns]);

  // 条件变化 250ms 后拉预检查
  useEffect(() => {
    const timer = setTimeout(() => {
      const q = new URLSearchParams({
        countries: countries.join(","),
        buyerTypes: buyers.join(","),
        budgetValue: String(budget),
        budgetMode: mode,
        pace,
        automation,
        smtpId: pool[0] || smtpId,
        smtpIds: JSON.stringify(pool),
        dailyCap: String(dailyCap),
        companyId,
      });
      fetch(`/api/autopilot/preflight?${q}`, { cache: "no-store" })
        .then((r) => r.json())
        .then((d: Preflight) => {
          setPre(d);
        })
        .catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [countries, buyers, budget, mode, pace, automation, smtpId, pool, dailyCap, companyId]);

  useEffect(() => {
    esRef.current?.close();
    if (!active) return;
    let closed = false;
    let es: EventSource | null = null;
    void (async () => {
      const hist = await fetch(`/api/autopilot/campaigns/${active.id}/events?after=0`, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
      if (closed) return;
      const past = (hist?.events ?? []) as LiveEvent[];
      setEvents(past);
      const detail = await fetch(`/api/autopilot/campaigns/${active.id}`, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
      if (!closed) setUnits(detail?.units ?? []);
      const after = past.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
      es = new EventSource(`/api/autopilot/stream?campaigns=${active.id}&after=${after}`);
      esRef.current = es;
      es.onmessage = (e) => {
        try {
          const ev = JSON.parse(e.data) as LiveEvent;
          if (ev.type === "ping" || ev.type === "hello" || ev.type === "ready") return;
          setEvents((p) => (ev.seq && p.some((x) => x.seq === ev.seq) ? p : [...p.slice(-199), ev]));
          if (ev.type === "skipped") {
            void fetch(`/api/autopilot/campaigns/${active.id}`, { cache: "no-store" }).then((r) => r.json()).then((d) => setUnits(d.units ?? []));
          }
        } catch {
          /* ignore */
        }
      };
    })();
    return () => {
      closed = true;
      es?.close();
    };
  }, [active]);

  async function researchMarket() {
    if (!companyId || !researchCountry || !researchBuyer) return;
    setMarketLoading(true);
    setApplyingPlan(false);
    try {
      const response = await fetch("/api/autopilot/market-plan", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId, country: researchCountry, buyerType: researchBuyer }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "市场调查失败");
      setMarketPlan(result.plan);
    } catch (error) {
      setMsg(error instanceof Error ? error.message : "市场调查失败");
    } finally {
      setMarketLoading(false);
    }
  }

  async function create(start: boolean) {
    // 品类是必选：没选品类就落库，等于把「没选」和「全部产品线」混成同一个值，事后分不清
    if (!productChosen) {
      setMsg("先选定产品线（品类）：客户类型要按它推荐");
      return;
    }
    const r = await fetch("/api/autopilot/campaigns", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        countries, buyerTypes: buyers, budgetMode: mode, budgetValue: budget,
        firstRoundMaps,
        product: taskProduct,
        pace, automation, smtpId: pool[0] || smtpId, smtpIds: pool, companyId: companyId || undefined, dailyCap, keywords, excluded, excludeDomains: excluded.split(/\s+/).map((x) => x.trim()).filter(Boolean), scoreThreshold,
        ...(applyingPlan && activePlan ? { marketPlan: activePlan } : {}),
      }),
    });
    const d = await r.json();
    if (!r.ok) { setMsg(d.error || "创建失败"); return; }
    setFirstRoundMaps(false);
    if (start) {
      const started = await fetch(`/api/autopilot/campaigns/${d.id}/actions`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "start" }),
      });
      setMsg(started.ok ? "已启动，任务会在后台持续运行" : (await started.json()).error || "启动失败");
    } else {
      setMsg("已创建");
    }
    const list = await loadCampaigns();
    const mine = list.find((c) => c.id === d.id);
    if (mine) {
      setActive(mine);
      setEvents([]);
      setView("detail", mine.id);
    }
  }

  async function act(id: string, action: string, extra?: { unitId?: string }) {
    const response = await fetch(`/api/autopilot/campaigns/${id}/actions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...extra }),
    });
    if (!response.ok) setMsg((await response.json()).error || "操作失败");
    loadCampaigns();
    if (active?.id === id) {
      const detail = await fetch(`/api/autopilot/campaigns/${id}`, { cache: "no-store" }).then((r) => r.json());
      setUnits(detail.units ?? []);
      if (detail.campaign) setActive({ ...active, ...detail.campaign });
    }
  }

  const unitCount = countries.length * buyers.length;
  const steps = [
    { n: 1, label: "产品线与市场", done: productChosen && countries.length > 0 && buyers.length > 0 },
    { n: 2, label: "预算节奏", done: budget > 0 },
    { n: 3, label: "自动化", done: automation === "draft_only" || pool.length > 0 },
  ];
  const doneCount = steps.filter((x) => x.done).length;

  // 详情页右栏的“AI 动态”：最近 4 条有意义的事件，时间线样式
  const recentCard = active ? (
    <div>
      <p className="mb-3 text-[13px] font-medium text-neutral-900">AI 动态</p>
      {events.filter((e) => e.type !== "waiting").length === 0 ? (
        <p className="text-xs text-neutral-500">{active.status === "running" ? "正在准备，第一条动态马上出现…" : "还没有动态"}</p>
      ) : (
        <ol className="space-y-4 border-l border-[var(--border)] pl-3.5 text-[13px] leading-snug">
          {events.filter((e) => e.type !== "waiting").slice(-4).reverse().map((e, i) => {
            const meta = eventMeta(e, active.summary?.endCode);
            const dot = e.type === "lead_drafted" ? "bg-teal-600" : e.type === "email_queued" || e.type === "completed" ? "bg-green-500" : e.type === "unqualified" || e.type === "prospect_failed" ? "bg-red-500" : "bg-neutral-300";
            return (
              <li key={e.seq ?? i} className="relative animate-fade-in">
                <span className={cx("absolute top-1.5 -left-[18px] size-[7px] rounded-full ring-[3px] ring-background", dot)} aria-hidden />
                <p className="text-neutral-900">{meta.label}</p>
                <p className="mt-0.5 truncate text-xs text-neutral-500">{[meta.detail || eventDetail(e.payload), new Date(e.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })].filter(Boolean).join(" · ")}</p>
              </li>
            );
          })}
        </ol>
      )}
      <button type="button" onClick={() => document.querySelector<HTMLButtonElement>('[role="tab"][data-tab="动态"]')?.click()} className="mt-3 text-xs text-teal-700 hover:underline">全部动态 →</button>
    </div>
  ) : null;

  const eventsCard = active ? (
            <Card>
              <CardHeader icon={<Activity />} title="实时事件" description={`${active.countries.join(" / ")} · ${active.buyerTypes.join(" / ")}`} />
              {units.length > 0 && (
                <ul className="divide-y divide-neutral-100 border-b border-neutral-100">
                  {units.map((u) => (
                    <li key={u.id} className="flex items-center gap-2 px-3 py-1.5 text-xs">
                      <span className="min-w-0 flex-1 truncate">{u.country} · {u.buyerType}</span>
                      <Badge tone={u.status === "skipped" ? "neutral" : "teal"}>{u.status === "skipped" ? "已跳过" : "进行中"}</Badge>
                      {u.status !== "skipped" && active.status === "running" && (
                        <Button size="xs" variant="ghost" icon={<SkipForward className="size-3" />} onClick={() => act(active.id, "skip", { unitId: u.id })}>跳过</Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap gap-1 px-3 pt-2">
                {FEED_FILTERS.map((name) => (
                  <button key={name} type="button" onClick={() => setFeed(name)} className={cx("rounded-full px-2 py-0.5 text-[11px]", feed === name ? "bg-neutral-900 text-white" : "bg-neutral-100 text-neutral-600")}>{name}</button>
                ))}
              </div>
              <ul className="max-h-72 space-y-0.5 overflow-y-auto p-2">
                {events.length === 0 && <li className="px-2 py-4"><Spinner label="等待事件…" /></li>}
                {/* 最新的在最上面：事件按 seq 递增追加，这里统一倒序（见 lib/autopilot/feed.ts） */}
                {newestFirst(events.filter((e) => eventInFeed(e.type, feed))).map((e, i) => {
                  const meta = eventMeta(e, active.summary?.endCode);
                  return (
                    <li key={e.seq ?? i} className="flex items-start gap-2.5 rounded-lg px-2 py-1.5 animate-fade-in hover:bg-neutral-50">
                      <span className={cx("mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full", meta.color)}>
                        <meta.Icon className="size-3" aria-hidden />
                      </span>
                      <div className="min-w-0 flex-1 text-xs">
                        <p className="font-medium text-neutral-800">{meta.label}</p>
                        <p className={e.type === "round_summary" ? "whitespace-pre-wrap leading-relaxed text-neutral-700" : "truncate text-neutral-500"}>{meta.detail || eventDetail(e.payload)}</p>
                      </div>
                      <span className="shrink-0 text-[11px] text-neutral-400 tabular-nums">{new Date(e.at).toLocaleTimeString("zh-CN")}</span>
                    </li>
                  );
                })}
              </ul>
            </Card>
  ) : null;

  const openCampaign = (c: Campaign) => {
    setActive(c);
    setEvents([]);
    setView("detail", c.id);
  };

  if (view === "detail" && active) {
    return (
      <div className="mx-auto max-w-[1280px] px-5 py-6 lg:px-10 lg:py-7">
        <CampaignDetail
          key={active.id}
          id={active.id}
          brands={brands}
          status={active.status}
          side={eventsCard}
          recent={recentCard}
          onBack={() => { setView("list"); void loadCampaigns(); }}
          onNew={() => setView("new")}
          onChanged={() => void loadCampaigns().then((list) => {
            const mine = list.find((c) => c.id === active.id);
            if (mine) setActive(mine);
          })}
        />
      </div>
    );
  }

  if (view === "list") {
    return (
      <div className="space-y-5 p-6">
        <PageHeader
          title="托管模式"
          description="每个任务会在后台持续找客户、背调、写信。点任务看进度和待确认的信。"
          actions={<Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setView("new")}>新建托管</Button>}
        />
        {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}
        {campaigns.length === 0 ? (
          <Card><EmptyState icon={<Rocket />} title="还没有托管任务" description="新建一个任务，选好国家和客户类型就能开始" action={<Button variant="primary" onClick={() => setView("new")}>新建托管</Button>} /></Card>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {campaigns.map((c) => {
              const sm = c.summary;
              const base = statusOf(CAMPAIGN_STATUS, c.status);
              // 「已完成」再细分一层：达标收工 / 预算用完 / 手动停止 —— 三种原因要用户做的事完全不同
              const doneLabel = c.status === "done" ? doneChipLabel(sm?.endCode) : null;
              const st = doneLabel ? { ...base, label: doneLabel } : base;
              return (
                <Card key={c.id} className={cx("cursor-pointer transition hover:shadow-md", sm && sm.pending > 0 && "border-l-4 border-l-amber-400")} onClick={() => openCampaign(c)}>
                  <div className="space-y-3 p-4">
                    <div className="flex items-start gap-2">
                      <p className="min-w-0 flex-1 font-semibold text-neutral-900">{c.countries.join(" / ")} · {c.buyerTypes.join(" / ")}</p>
                      {/* 降级不是暂停：任务还在跑，只是补到的邮箱要人点确认。挂在卡片上，用户不进详情也能看见 */}
                      {c.emailDegradeReason && c.status === "running" && <Badge tone="amber">网页兜底·待确认</Badge>}
                      <Badge tone={st.tone} dot>{st.label}</Badge>
                    </div>
                    {/* 任务什么时候开始的：卡片上直接看得到，不用点进详情比对两个任务谁先跑 */}
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500">
                      <span className="inline-flex items-center gap-1 whitespace-nowrap">
                        <Clock3 className="size-3" aria-hidden />
                        {(c.startedAt ? "开始 " : "创建 ") + shortTime(c.startedAt || c.createdAt)}
                      </span>
                      {sm?.note && <span className="min-w-0 truncate">· {sm.note}</span>}
                    </p>
                    {sm && (
                      <dl className="grid grid-cols-5 gap-1 text-center">
                        {[["找到", sm.leads], ["合格", sm.qualified], ["待确认", sm.pending], ["已接收", sm.outcome?.accepted ?? sm.sent], ["已归属真人回复", sm.outcome?.human ?? sm.replied]].map(([k, v]) => (
                          <div key={String(k)} title={k === "找到" ? "这个任务名下的线索数，和任务详情、线索页同一口径" : undefined} className={cx("rounded-lg py-1.5", k === "待确认" && Number(v) > 0 ? "bg-amber-50" : "bg-neutral-50")}>
                            <dt className="text-[11px] text-neutral-500">{k}</dt>
                            <dd className="font-semibold tabular-nums text-neutral-900">{v}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    <div className="flex items-center gap-2 text-xs text-neutral-500">
                      <span className="truncate">
                        {budgetSummary(c.budgetMode, c.budgetValue)} · {c.pace === "sprint" ? "冲刺" : "均衡"}
                        {" · "}品类 {c.product?.trim() || ALL_PRODUCT_LINES}
                      </span>
                      <span className="ml-auto flex gap-1" onClick={(e) => e.stopPropagation()}>
                        {c.status === "running" ? (
                          <Button size="xs" variant="ghost" icon={<Pause className="size-3" />} onClick={() => act(c.id, "pause")}>暂停</Button>
                        ) : c.status === "paused" ? (
                          <Button size="xs" variant="ghost" className="text-teal-700" icon={<Play className="size-3" />} onClick={() => act(c.id, "resume")}>继续</Button>
                        ) : c.status === "draft" ? (
                          <Button size="xs" variant="ghost" className="text-teal-700" icon={<Play className="size-3" />} onClick={() => act(c.id, "start")}>启动</Button>
                        ) : null}
                        {sm && sm.pending > 0 ? <Button size="xs" variant="primary" onClick={() => openCampaign(c)}>去确认 {sm.pending} 封</Button> : <Button size="xs" onClick={() => openCampaign(c)}>查看</Button>}
                      </span>
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-5 p-6">
      {campaigns.length > 0 && (
        <button type="button" onClick={() => setView("list")} className="flex items-center gap-1 text-sm text-neutral-500 hover:text-teal-700">
          <ArrowLeft className="size-4" aria-hidden />全部托管任务
        </button>
      )}
      <PageHeader
        title="新建托管"
        description="设定目标市场，系统会持续为线索写开发信、按预算与节奏推进，直到预算用完。随时可暂停。"
      />

      {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

      {/* 步骤进度 */}
      <Card className="px-5 py-4">
        <ol className="flex items-center gap-3">
          {steps.map((st, i) => (
            <li key={st.n} className="flex flex-1 items-center gap-3">
              <span className={cx(
                "flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                st.done ? "bg-teal-600 text-on-brand" : "border border-neutral-300 bg-surface text-neutral-500",
              )}>
                {st.done ? <Check className="size-4" aria-hidden /> : st.n}
              </span>
              <span className={cx("text-sm whitespace-nowrap", st.done ? "font-medium text-neutral-900" : "text-neutral-500")}>{st.label}</span>
              {i < steps.length - 1 && <span className={cx("h-px flex-1", st.done ? "bg-teal-500" : "bg-neutral-200")} aria-hidden />}
            </li>
          ))}
        </ol>
        <Progress className="mt-4" value={(doneCount / steps.length) * 100} />
      </Card>

      <div className="grid items-start gap-5 lg:grid-cols-[1fr_360px]">
        <div className="space-y-4">
          <Card>
            <CardHeader icon={<Globe />} title="1 · 开发哪里的什么客户" description="系统会自动选择最省钱的找客户方式；采集按实际花费扣积分" />
            <div className="space-y-5 p-4">
              <Field label="以哪个品牌开发" hint="写信和判断客户是否匹配都用这个品牌的资料，可在「公司管理」里修改">
                <Select
                  value={companyId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setCompanyId(id);
                    // 换了品牌，品类候选整套都变了：品类和按品类推的客户类型一起清掉，等重新选
                    setProductChoice("");
                    setCustomProduct("");
                    setSuggest(null);
                    setBuyers([]);
                    setBuyersTouched(false);
                    const mine = smtp.filter((x) => !x.paused && (!id || (x.companyIds ?? []).includes(id))).map((x) => x.id);
                    setPool(mine);
                    setSmtpId(mine[0] || "");
                  }}
                >
                  <option value="">请选择任务品牌</option>
                  {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </Select>
              </Field>

              <Field
                label="产品线（品类）"
                hint={
                  !brand
                    ? "先选品牌：候选来自公司档案里的「产品」和「主打品类」"
                    : productChosen
                      ? "单选。这一轮的城市计划、搜索词、关键词、背调评分和写信都只按它来；客户类型也按它推荐。要同时推两条，就开两个任务。"
                      : "必选。选完之后才会按这条产品线推荐客户类型 —— 没选品类推出来的客户类型只是瞎猜。"
                }
              >
                <div className="space-y-2">
                  <Select
                    value={productChoice}
                    disabled={!brand}
                    onChange={(e) => {
                      const v = e.target.value;
                      setProductChoice(v);
                      if (v !== CUSTOM_PRODUCT_LINES) setCustomProduct("");
                      // 换了产品线，之前按旧产品线推的客户类型就不对了，清掉等重新推荐
                      if (!buyersTouched) setBuyers([]);
                    }}
                  >
                    <option value="" disabled>请选择产品线</option>
                    <option value={ALL_PRODUCT_LINES_VALUE}>{ALL_PRODUCT_LINES}（不细分）</option>
                    {productOptions.map((line) => <option key={line} value={line}>{line}</option>)}
                    <option value={CUSTOM_PRODUCT_LINES}>自定义…</option>
                  </Select>
                  {productChoice === CUSTOM_PRODUCT_LINES && (
                    <Input
                      value={customProduct}
                      maxLength={200}
                      autoFocus
                      placeholder="只推这一条，例如：宠物饮水机"
                      onChange={(e) => setCustomProduct(e.target.value)}
                    />
                  )}
                  {brand && productOptions.length === 0 && productChoice !== CUSTOM_PRODUCT_LINES && (
                    <p className="text-xs text-amber-700">这家公司的档案里还没填产品线，可以先选「全部产品线（不细分）」，或自定义一条。</p>
                  )}
                </div>
              </Field>

              {brand ? (
                <div className="flex gap-2 rounded-lg border border-dashed border-teal-300 bg-teal-50/60 px-3 py-2.5 text-sm text-neutral-700">
                  <Sparkles className="mt-0.5 size-4 shrink-0 text-teal-600" aria-hidden />
                  <p>
                    将按「<b className="text-neutral-900">{brand.name}</b>」的产品判断客户是否匹配：
                    {productChosen ? (
                      <span className="text-neutral-600">{(taskProduct || ALL_PRODUCT_LINES).slice(0, 120)}</span>
                    ) : (
                      <span className="text-neutral-500">选类目中…</span>
                    )}
                  </p>
                </div>
              ) : brands.length === 0 ? (
                <Notice tone="error">还没有公司资料：先到「公司管理」填写产品和介绍，系统才能判断哪些客户匹配。</Notice>
              ) : null}

              <div>
                <p className="mb-2 text-xs font-medium text-neutral-700">
                  目标国家 / 地区 <span className="font-normal text-neutral-400">（必选，最多 {MAX_COUNTRIES} 个，已选 {countries.length}）</span>
                </p>
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {Object.entries(REGIONS).map(([name, list]) => (
                    <button
                      key={name}
                      type="button"
                      onClick={() => setCountries((cur) => [...cur, ...list.filter((c) => !cur.includes(c))].slice(0, MAX_COUNTRIES))}
                      className="rounded-md bg-sky-50 px-2 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100"
                    >
                      + {name}
                    </button>
                  ))}
                  {countries.length > 0 && (
                    <button type="button" onClick={() => setCountries([])} className="rounded-md px-2 py-1 text-xs text-neutral-500 hover:bg-neutral-100">清空</button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {[...COUNTRIES, ...countries.filter((c) => !COUNTRIES.includes(c))].map((c) => (
                    <Chip key={c} selected={countries.includes(c)} onClick={() => toggle(countries, c, setCountries, MAX_COUNTRIES)}>{c}</Chip>
                  ))}
                </div>
                <div className="mt-2 flex max-w-sm gap-2">
                  <Input
                    value={newCountry}
                    onChange={(e) => setNewCountry(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addCountry(newCountry); setNewCountry(""); } }}
                    placeholder="其他国家，回车添加"
                  />
                  <Button size="sm" icon={<Plus className="size-4" />} onClick={() => { addCountry(newCountry); setNewCountry(""); }} aria-label="添加国家" />
                </div>
              </div>

              <div>
                <p className="mb-2 text-xs font-medium text-neutral-700">
                  客户类型
                  <span className="font-normal text-neutral-400">
                    {!productChosen
                      ? "（先在上面选定产品线，再按它推荐该找哪类客户）"
                      : `（最多 ${MAX_BUYERS} 类，已选 ${buyers.length}；${suggestLoading ? "正在按这条产品线推荐…" : suggest?.source === "fallback" ? "通用推荐：模型没给出结果，可先手填公司资料再刷新" : `按「${(suggest?.product || taskProduct || brand?.name || "品牌").slice(0, 30)}」推荐，可改`}）`}
                  </span>
                </p>
                {!productChosen && (
                  <p className="rounded-lg border border-dashed border-neutral-300 bg-neutral-50 px-3 py-2.5 text-xs text-neutral-500">
                    选好产品线后，会自动按这条产品线推荐客户类型，并勾上前 {DEFAULT_BUYERS} 类。
                  </p>
                )}
                <ul className="space-y-1.5">
                  {[...(suggest?.suggestions ?? []), ...extraBuyers.map((type) => ({ type, reason: "你自己添加的" }))].map((x) => {
                    const on = buyers.includes(x.type);
                    return (
                      <li key={x.type}>
                        <button
                          type="button"
                          onClick={() => { setBuyersTouched(true); toggle(buyers, x.type, setBuyers, MAX_BUYERS); }}
                          className={cx(
                            "flex w-full items-start gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors",
                            on ? "border-teal-500 bg-teal-50/70" : "border-neutral-200 hover:bg-neutral-50",
                          )}
                        >
                          <span className={cx("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border", on ? "border-teal-600 bg-teal-600 text-on-brand" : "border-neutral-300")}>
                            {on && <Check className="size-3" aria-hidden />}
                          </span>
                          <span className="font-medium text-neutral-900">{x.type}</span>
                          {x.reason && <span className="text-xs text-neutral-500">— {x.reason}</span>}
                          {extraBuyers.includes(x.type) && (
                            <X
                              className="ml-auto size-3.5 text-neutral-400 hover:text-red-600"
                              aria-label="移除"
                              onClick={(e) => { e.stopPropagation(); setExtraBuyers(extraBuyers.filter((b) => b !== x.type)); setBuyers(buyers.filter((b) => b !== x.type)); }}
                            />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <div className="mt-2 flex max-w-sm gap-2">
                  <Input
                    value={newBuyer}
                    onChange={(e) => setNewBuyer(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addBuyer(newBuyer); setNewBuyer(""); } }}
                    placeholder="添加其他客户类型，例如 酒店开业采购公司"
                  />
                  <Button size="sm" icon={<Plus className="size-4" />} onClick={() => { addBuyer(newBuyer); setNewBuyer(""); }} aria-label="添加客户类型" />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="产品关键词（可选）" hint="逗号分隔；留空就用公司资料里的产品">
                  <Input value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="例如 hotel bed linen, towels" />
                </Field>
                <Field label="排除名单（可选）" hint="竞争对手、已有客户的域名，每行一个；客户看板里已有的公司会自动跳过">
                  <Textarea rows={2} value={excluded} onChange={(e) => setExcluded(e.target.value)} placeholder="competitor.com" />
                </Field>
              </div>

              <div className="space-y-2">
                {countries.length > 0 && buyers.length > 0 && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Field label="调查哪个国家">
                      <Select value={researchCountry} onChange={(e) => { setMarketCountry(e.target.value); setApplyingPlan(false); }}>
                        {countries.map((country) => <option key={country}>{country}</option>)}
                      </Select>
                    </Field>
                    <Field label="调查哪类买家">
                      <Select value={researchBuyer} onChange={(e) => { setMarketBuyer(e.target.value); setApplyingPlan(false); }}>
                        {buyers.map((buyer) => <option key={buyer}>{buyer}</option>)}
                      </Select>
                    </Field>
                  </div>
                )}
                <Button size="sm" disabled={!companyId || !researchCountry || !researchBuyer || marketLoading} onClick={() => void researchMarket()}>
                  {marketLoading ? "正在查找市场资料…" : "调查目标市场"}
                </Button>
                {activePlan && (
                  <div className="space-y-2 text-sm">
                    <p>{activePlan.country} · {activePlan.buyerType}</p>
                    <Field label="城市计划">
                      <Textarea rows={2} value={activePlan.cities.join("\n")} onChange={(e) => setMarketPlan({ ...activePlan, cities: e.target.value.split("\n").slice(0, 120) })} />
                    </Field>
                    <Field label="首轮搜索词">
                      <Textarea rows={2} value={activePlan.keywords.join("\n")} onChange={(e) => setMarketPlan({ ...activePlan, keywords: e.target.value.split("\n").slice(0, 12) })} />
                    </Field>
                    {activePlan.evidence.map((item, index) => (
                      <p key={`${item.url}-${index}`}><a className="underline" href={item.url} target="_blank" rel="noreferrer">{item.topic} · {item.title || item.url}</a> · {item.excerpt}</p>
                    ))}
                    {activePlan.gaps.length > 0 && <p>{activePlan.gaps.join("、")}</p>}
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={applyingPlan} onChange={(e) => setApplyingPlan(e.target.checked)} />
                      将城市和首轮搜索词用于新任务
                    </label>
                  </div>
                )}
              </div>

              <label className="flex items-start gap-2 text-sm text-neutral-700">
                <input type="checkbox" className="mt-1" checked={firstRoundMaps} onChange={(e) => setFirstRoundMaps(e.target.checked)} />
                <span>
                  首轮固定跑地图
                  <span className="mt-0.5 block text-xs text-neutral-500">
                    适合找本地经销商、门店或补电话。每个国家与买家类型的组合首轮都尝试一次地图采集，按实际用量计费。
                  </span>
                </span>
              </label>

              <p className="flex items-center gap-1.5 text-sm text-neutral-600">
                <Building2 className="size-4 text-neutral-400" aria-hidden />
                将开发：<b className="text-neutral-900">{countries.length ? countries.join("、") : "（未选国家）"}</b>
                × <b className="text-neutral-900 tabular-nums">{buyers.length}</b> 类客户
                · 品类 <b className="text-neutral-900">{taskProduct || ALL_PRODUCT_LINES}</b>
                {unitCount > 48 && <span className="text-red-600">（组合超过 48 个，请少选几个）</span>}
              </p>
            </div>
          </Card>

          <Card>
            <CardHeader icon={<Coins />} title="2 · 预算与节奏" description="每生成一封开发信约扣 10 积分（采集按实际花费另扣），以积分明细为准" />
            <div className="space-y-4 p-4">
              <div className="flex flex-wrap gap-1.5">
                {MODES.map((m) => (
                  <Chip key={m.id} selected={mode === m.id} onClick={() => setMode(m.id)}>{m.label}</Chip>
                ))}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={BUDGET_FIELDS[mode]?.label ?? "积分预算"} hint={BUDGET_FIELDS[mode]?.hint(budget, pre?.balance ?? 0)}>
                  <Input type="number" min={1} max={mode === "qualified_leads" ? 500 : 100000} value={budget} onChange={(e) => setBudget(Number(e.target.value))} className="tabular-nums" />
                </Field>
                <Field label="节奏">
                  <Select value={pace} onChange={(e) => setPace(e.target.value)}>
                    <option value="balanced">均衡</option>
                    <option value="sprint">冲刺</option>
                  </Select>
                </Field>
              </div>
            </div>
          </Card>

          <Card>
            <CardHeader icon={<Zap />} title="3 · 自动化与规则" description="写信待确认：AI 写好、你确认后才发。全自动发信不用确认，受每邮箱日上限约束" />
            <div className="space-y-4 p-4">
              <div className="flex flex-wrap gap-1.5">
                <Chip selected={automation === "draft_only"} onClick={() => setAutomation("draft_only")}>写信待确认（推荐）</Chip>
                <Chip selected={automation === "full"} disabled={sendLocked} onClick={() => setAutomation("full")}>
                  全自动发信{sendLocked ? ` · 确认满 ${pre?.autoSend?.need} 封后解锁` : ""}
                </Chip>
              </div>
              {sendLocked && (
                <p className="text-xs text-neutral-500">
                  已确认 {pre?.autoSend?.have} / {pre?.autoSend?.need} 封。先用“写信待确认”跑一段，看过 AI 写的信再放手让它自动发。
                </p>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={`发信邮箱池（已选 ${pool.length} 个，轮流发）`} className="sm:col-span-2">
                  <div className="flex flex-wrap gap-3 pt-1 text-sm">
                    {smtp.length === 0 && <span className="text-xs text-neutral-400">先在「公司管理 · 邮箱配置」添加发信邮箱</span>}
                    {smtp.map((x) => (
                      <label key={x.id} className={`flex items-center gap-1.5 ${x.paused ? "text-neutral-400" : ""}`}>
                        <input
                          type="checkbox"
                          disabled={x.paused}
                          checked={pool.includes(x.id)}
                          onChange={(e) => {
                            const next = e.target.checked ? [...pool, x.id] : pool.filter((id) => id !== x.id);
                            setPool(next);
                            setSmtpId(next[0] || "");
                          }}
                        />
                        {x.email}{x.paused ? "（已停用）" : ""}
                      </label>
                    ))}
                  </div>
                </Field>
                <Field label="每邮箱日上限">
                  <Input type="number" min={1} max={200} value={dailyCap} onChange={(e) => setDailyCap(Number(e.target.value))} className="tabular-nums" />
                </Field>
                <Field label="合格线" hint="AI 按证据把客户分成 A/B/C 档：A 85–100、B 70–84、C 69 以下。默认 70 = 写 A+B 档；改成 85 = 只写 A 档。">
                  <Input type="number" min={0} max={100} value={scoreThreshold} onChange={(e) => setScoreThreshold(Number(e.target.value))} className="tabular-nums" />
                </Field>
              </div>
            </div>
          </Card>
        </div>

        <aside className="space-y-4 lg:sticky lg:top-6">
          <Card>
            <CardHeader icon={<ShieldCheck />} title="预检查" description="不产生任何费用" />
            <div className="space-y-3 p-4">
              {pre ? (
                <>
                  <dl className="grid grid-cols-3 gap-2 text-center">
                    {[["市场单元", pre.units], [mode === "keep_balance" ? "预计可用" : "预计消耗", pre.estimatedCredits], ["当前余额", pre.balance]].map(([k, v]) => (
                      <div key={k} className="rounded-lg bg-neutral-50 py-2">
                        <dt className="text-[11px] text-neutral-500">{k}</dt>
                        <dd className="text-base font-semibold text-neutral-900 tabular-nums">{v}</dd>
                      </div>
                    ))}
                  </dl>
                  {pre.output && (pre.output.letters > 0 || mode === "qualified_leads") && (
                    <div className="rounded-lg border border-teal-100 bg-teal-50/60 px-3 py-2 text-xs leading-relaxed text-teal-900">
                      {/* 三种模式的主语不同：保留余额说的是「还能花多少」，合格线索目标说的是「差多少条」 */}
                      {mode === "qualified_leads" ? (
                        <p className="text-sm font-medium">
                          目标 {pre.estimate?.goalQualifiedLeads ?? budget} 条合格线索，预估约 {pre.estimatedCredits} 积分
                        </p>
                      ) : mode === "keep_balance" ? (
                        <p className="text-sm font-medium">预计可用 {pre.estimate?.spendable ?? pre.estimatedCredits} 积分，能写约 {pre.output.letters} 封</p>
                      ) : (
                        <p className="text-sm font-medium">任务预算 {pre.estimate?.capCredits ?? pre.estimatedCredits} 积分，能写约 {pre.output.letters} 封</p>
                      )}
                      <p>
                        要背调约 {pre.output.companies[0]}–{pre.output.companies[1]} 家公司（约 {pre.output.yieldPct}% 能写成信）
                        {pre.output.days > 1 ? `，按每日上限约分 ${pre.output.days} 天跑完` : `，大约 ${pre.output.minutes < 90 ? `${pre.output.minutes} 分钟` : `${Math.round(pre.output.minutes / 6) / 10} 小时`}`}。
                      </p>
                      <p className="text-teal-700/80">
                        {mode === "qualified_leads"
                          ? `按每封 ${CREDIT_PER_LETTER} 积分估算，实际按写出的信扣；背调没写成信的公司不占预算。`
                          : `任务预算按写出的信扣，每封 ${CREDIT_PER_LETTER} 积分；背调没写成信的公司不占预算。`}
                        {pre.output.basis === "history" ? "按你过去任务的实际数据估算。" : "按经验值估算，跑几轮后改用你自己的数据。"}
                      </p>
                    </div>
                  )}
                  <ul className="space-y-1.5">
                    {(pre.blocks ?? []).map((w) => (
                      <li key={w} className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-800">
                        <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-red-600" aria-hidden />{w}
                      </li>
                    ))}
                    {pre.warnings.map((w) => (
                      <li key={w} className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">
                        <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600" aria-hidden />{w}
                      </li>
                    ))}
                    {pre.ready && (
                      <li className="flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 px-2.5 py-1.5 text-xs text-green-800">
                        <CircleCheck className="size-3.5 text-green-600" aria-hidden />前置条件齐全，可以启动
                      </li>
                    )}
                  </ul>
                </>
              ) : (
                <Spinner label="计算中…" />
              )}
              {!productChosen && (
                <p className="text-xs text-amber-700">先在「1 · 开发哪里的什么客户」里选定产品线（品类），才能保存或启动 —— 客户类型要按它推荐。</p>
              )}
              <div className="flex gap-2 pt-1">
                <Button className="flex-1" icon={<Save className="size-4" />} onClick={() => create(false)} disabled={!productChosen}>保存草稿</Button>
                <Button variant="primary" className="flex-1" icon={<Rocket className="size-4" />} onClick={() => create(true)} disabled={!pre?.ready || !productChosen}>
                  启动托管
                </Button>
              </div>
            </div>
          </Card>

        </aside>
      </div>
    </div>
  );
}

const EVENT: Record<string, { Icon: LucideIcon; label: string; color: string }> = {
  started: { Icon: Play, label: "任务已启动", color: "bg-teal-100 text-teal-700" },
  paused: { Icon: Pause, label: "任务已暂停", color: "bg-amber-100 text-amber-700" },
  generation_failed: { Icon: TriangleAlert, label: "开发信生成失败", color: "bg-amber-100 text-amber-700" },
  draft_rewritten: { Icon: PenLine, label: "开发信已重写，待确认", color: "bg-sky-100 text-sky-700" },
  lead_drafted: { Icon: PenLine, label: "已生成开发信草稿", color: "bg-sky-100 text-sky-700" },
  email_queued: { Icon: Send, label: "开发信已排队发送", color: "bg-green-100 text-green-700" },
  waiting: { Icon: Hourglass, label: "等待新线索", color: "bg-neutral-100 text-neutral-600" },
  daily_cap: { Icon: Gauge, label: "已达每日发送上限", color: "bg-amber-100 text-amber-700" },
  completed: { Icon: CircleCheck, label: "任务已完成", color: "bg-green-100 text-green-700" },
  skipped: { Icon: SkipForward, label: "已跳过市场单元", color: "bg-neutral-100 text-neutral-600" },
  resumed: { Icon: Play, label: "任务已继续", color: "bg-teal-100 text-teal-700" },
  stopped: { Icon: Pause, label: "任务已停止", color: "bg-neutral-100 text-neutral-600" },
  needs_info: { Icon: TriangleAlert, label: "草稿含占位，未发送", color: "bg-amber-100 text-amber-700" },
  prospect_started: { Icon: Globe, label: "已按市场单元拓客", color: "bg-sky-100 text-sky-700" },
  market_plan_applied: { Icon: ListChecks, label: "已应用市场调查计划", color: "bg-sky-100 text-sky-700" },
  prospect_skipped: { Icon: Hourglass, label: "未拓客", color: "bg-neutral-100 text-neutral-600" },
  prospect_failed: { Icon: TriangleAlert, label: "拓客未启动", color: "bg-amber-100 text-amber-700" },
  duplicate_skipped: { Icon: SkipForward, label: "重复公司已跳过", color: "bg-neutral-100 text-neutral-600" },
  researched: { Icon: ListChecks, label: "已写背调", color: "bg-violet-100 text-violet-700" },
  unqualified: { Icon: TriangleAlert, label: "不合格，未写信", color: "bg-amber-100 text-amber-700" },
  round_summary: { Icon: Activity, label: "本轮小结", color: "bg-teal-100 text-teal-700" },
  // 以前这些事件在动态里显示英文原名（例如 lead_enriched）
  lead_enriched: { Icon: ListChecks, label: "已补资料（负责人、邮箱、电话）", color: "bg-violet-100 text-violet-700" },
  need_contact: { Icon: Hourglass, label: "合格，先补邮箱", color: "bg-neutral-100 text-neutral-600" },
  contact_lookup_started: { Icon: Globe, label: "在补联系方式", color: "bg-sky-100 text-sky-700" },
  contact_lookup_failed: { Icon: TriangleAlert, label: "补联系方式未启动", color: "bg-amber-100 text-amber-700" },
  contact_route: { Icon: SkipForward, label: "查不到邮箱，改走电话/WhatsApp", color: "bg-neutral-100 text-neutral-600" },
  // 补邮箱的主路/兜底三种结果分开显示（0050）：只记一条“主路失败”，用户会以为兜底也挂了
  email_primary_failed: { Icon: TriangleAlert, label: "主路补邮箱失败，已启用兜底", color: "bg-amber-100 text-amber-700" },
  email_fallback_ok: { Icon: Globe, label: "网页兜底补到邮箱，待人工确认", color: "bg-sky-100 text-sky-700" },
  email_fallback_failed: { Icon: TriangleAlert, label: "主路与兜底都没补到，稍后重试", color: "bg-amber-100 text-amber-700" },
  email_degraded: { Icon: Zap, label: "已降级到网页兜底", color: "bg-amber-100 text-amber-700" },
  email_recovered: { Icon: CircleCheck, label: "补邮箱已恢复主路", color: "bg-green-100 text-green-700" },
  owned_elsewhere: { Icon: SkipForward, label: "归其他品牌跟进", color: "bg-neutral-100 text-neutral-600" },
  need_person: { Icon: Hourglass, label: "合格，先找负责人再写信", color: "bg-neutral-100 text-neutral-600" },
  person_lookup_started: { Icon: Globe, label: "在 LinkedIn 找负责人", color: "bg-sky-100 text-sky-700" },
  person_lookup_failed: { Icon: TriangleAlert, label: "找负责人未启动", color: "bg-amber-100 text-amber-700" },
  person_found: { Icon: CircleCheck, label: "找到负责人", color: "bg-green-100 text-green-700" },
  person_not_found: { Icon: SkipForward, label: "没找到负责人，按公司团队称呼", color: "bg-neutral-100 text-neutral-600" },
  draft_unpaid: { Icon: SkipForward, label: "预算用完，这封没扣积分、已撤销", color: "bg-neutral-100 text-neutral-600" },
  failure_streak: { Icon: TriangleAlert, label: "本轮零进展且失败", color: "bg-amber-100 text-amber-700" },
};

/**
 * 事件在动态里的展示信息。
 *
 * `completed` 的文案按结束原因分（原因在事件 payload 里；老数据用任务自己的 `endCode` 兜底），
 * 具体判断放在 `lib/autopilot/end-copy.ts`，有单测钉着 —— 这里只管配图标和颜色。
 */
function eventMeta(e: LiveEvent, endCode?: string | null): { Icon: LucideIcon; label: string; color: string; detail: string } {
  if (e.type === "completed") {
    const reason = typeof e.payload?.reason === "string" ? e.payload.reason : "";
    const copy = completedCopy(reason, endCode);
    return { Icon: CircleCheck, label: copy.label, color: "bg-green-100 text-green-700", detail: copy.detail };
  }
  const meta = EVENT[e.type] ?? { Icon: CircleDot, label: e.type, color: "text-neutral-500 bg-neutral-100" };
  return { ...meta, detail: "" };
}

function eventDetail(p: Record<string, unknown>) {
  if (typeof p.plain === "string" && p.plain) return p.plain;
  if (p.channel === "ai_web" && typeof p.added === "number") {
    return [p.country, p.buyerType, p.reason || `候选 ${p.count ?? 0} 家，新增 ${p.added} 家`].filter(Boolean).join(" · ");
  }
  if (typeof p.company === "string") return `${p.company}${typeof p.name === "string" && p.name ? ` · ${p.name}` : ""}${typeof p.email === "string" ? ` · ${p.email}` : ""}`;
  if (typeof p.country === "string" && typeof p.buyerType === "string") return `${p.country} · ${p.buyerType}`;
  if (typeof p.summary === "string") return p.summary;
  if (typeof p.reason === "string") return p.reason;
  if (typeof p.note === "string") return p.note;
  if (typeof p.cap === "number") return `上限 ${p.cap} 封/天`;
  if (typeof p.drafted === "number") return `共生成 ${p.drafted} 封`;
  if (p.by === "user") return "由你手动操作";
  return "";
}
