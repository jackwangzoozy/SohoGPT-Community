"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  BookOpen,
  Brain,
  Building2,
  ChartLine,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  LoaderCircle,
  Mail,
  Paperclip,
  Plus,
  Search,
  Send,
  Sparkles,
  Square,
  Target,
  Users,

  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useMe } from "./components/AppShell";
import { companyQuery, useCurrentCompany } from "./components/company-context";
import { readCache, writeCache } from "./components/client-cache";
import Markdown from "./components/Markdown";
import { notifyConversationsChanged, onIntent, takeIntent } from "./components/intents";
import { Badge, Button, Kbd, Modal, Notice, cx } from "./components/ui";
import { SKILLS } from "@/lib/skills";
import { PLACEHOLDER_COMPANY_NAME } from "@/lib/company-placeholder";
import { MAX_BUFFERED_BYTES, MAX_FILE_BYTES, formatBytes } from "@/lib/files-limits";

import type { Card } from "@/lib/chat-progress";

type Msg = { id: string; role: "user" | "assistant"; content: string; createdAt?: string; meta?: { thinking?: string; interrupted?: boolean; spent?: number } };
type Conv = { id: string; title: string; skill: string; companyId: string; createdAt: string };
type FileRow = { id: string; name: string; size: number };
type Step = { callId: string; name: string; args: string; ok?: boolean; result?: unknown; error?: string; pending?: boolean; awaiting?: boolean };
type ConfirmReq = {
  callId: string;
  name: string;
  label: string;
  args: string;
  risk: "write" | "paid";
  note: string;
  expiresAt: string;
};
type Pending = {
  message: string;
  conversationId: string | null;
  fileIds: string[];
  skillId: string;
  companyId: string;
  deepMode: boolean;
  /** 这次是「配置公司档案」的引导对话：服务端据此切到问答式建档节奏 */
  onboard?: boolean;
  /** 这一次是「点按钮进入建档」：服务端只报现状 + 提问，不把这句当成素材 */
  onboardStart?: boolean;
};

export default function ChatPage() {
  return <Chat />;
}

function Chat() {
  const me = useMe();
  const { companies, currentCompanyId, setCurrentCompanyId, refreshCompanies } = useCurrentCompany();
  // 消息先用上次的数据渲染，切回首页不闪（见 components/client-cache.ts）
  const [activeId, setActiveId] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  /** 默认不指定技能（和 sohogpt 一样：先听你说要干什么），选了才带上技能的提示词 */
  const [skillId, setSkillId] = useState("");
  const [companyId, setCompanyId] = useState(currentCompanyId);
  /** 首页任务卡：选中哪张就展开对应的「补充任务信息」 */
  const [taskKey, setTaskKey] = useState<TaskKey | null>(null);
  const [deepMode, setDeepMode] = useState(false);
  /**
   * 「配置公司档案」模式：和 sohogpt 的 ui.onboarding 同一个用途。
   * 一旦点进这个流程，后面每一句都送进建档案状态机，直到服务端说 done（档案已写入）才退出。
   */
  const [onboarding, setOnboarding] = useState(false);
  /** 「添加第一家公司」正在建占位公司 + 开对话，防连点 */
  const [creatingCompany, setCreatingCompany] = useState(false);
  /** 深度模式首次开启的确认弹窗；已点过「不再提示」就不再弹 */
  const [deepAsk, setDeepAsk] = useState(false);
  /** 输入区的小弹层：@ 我方公司 / / 技能，同时只开一个 */
  const [pop, setPop] = useState<"company" | "skill" | null>(null);
  const [files, setFiles] = useState<FileRow[]>([]);
  const [attached, setAttached] = useState<string[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [thinking, setThinking] = useState("");
  const [steps, setSteps] = useState<Step[]>([]);
  const [err, setErr] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadConvs = useCallback(async () => {
    const r = await fetch("/api/conversations", { cache: "no-store" });
    if (r.ok) {
      const list: Conv[] = (await r.json()).conversations ?? [];
      writeCache("convs", list);
      notifyConversationsChanged();
    }
  }, []);

  useEffect(() => {
    loadConvs();
  }, [loadConvs]);

  /**
   * 「当前公司」一变（含首屏从 localStorage 异步恢复）就回填给新对话。
   *
   * 这里**故意不跟 activeId**：newConv() 自己已经按点击来源显式设好 companyId，
   * 如果这个 effect 还挂在 activeId 上，那么「从某个对话点『普通对话 +』」时
   * activeId 从有值变成 null 会再触发一次 setCompanyId(currentCompanyId)，
   * 把刚设好的空串覆盖成当前公司 —— 消息带着 companyId 发出去，服务端就按项目对话处理
   * （注入【我方公司档案】、允许 save_company、对话也归到公司节点下），
   * 「普通对话 +」等于白点。改用 ref 读当前值，避免把 activeId 放进依赖。
   */
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  useEffect(() => {
    if (!activeIdRef.current) setCompanyId(currentCompanyId);
  }, [currentCompanyId]);

  useEffect(() => {
    if (!currentCompanyId) { setFiles([]); return; }
    const query = companyQuery(currentCompanyId);
    fetch(`/api/files${query ? `?${query}` : ""}`).then((r) => r.json()).then((d) => setFiles(d.files ?? [])).catch(() => {});
  }, [currentCompanyId]);

  // 滚动：只有你本来就停在最底部时才跟着新内容往下走；往上翻看旧回复时不再被拽回去（0053）
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stickRef.current = near;
    setAtBottom(near);
  }, []);
  const toBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = true;
    setAtBottom(true);
    el.scrollTop = el.scrollHeight;
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    // 直接设 scrollTop，不用 smooth：逐字输出时 smooth 动画一个接一个，会卡、会和手指抢滚动
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [msgs, thinking, steps]);

  const view = useRef(0);
  const storageKey = me?.email ? "douhe.chat.resume." + me.email : null;
  const remember = useCallback(
    (target: { conversationId?: string; runId?: string } | null) => {
      if (!storageKey) return;
      try {
        if (target) sessionStorage.setItem(storageKey, JSON.stringify(target));
        else sessionStorage.removeItem(storageKey);
      } catch {
        /* storage may be disabled */
      }
    },
    [storageKey],
  );
  const run = useRef<string | null>(null);
  const [card, setCard] = useState<Card | null>(null);
  const [unstable, setUnstable] = useState(false);
  const [poll, setPoll] = useState<{ runId?: string; conversationId?: string } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  function leaveView() {
    view.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    run.current = null;
    setPoll(null);
    setCard(null);
    setUnstable(false);
    setStreaming(false);
    setSteps([]);
    setConfirmReq(null);
    setErr("");
    return view.current;
  }
  useEffect(
    () => () => {
      view.current++;
      abortRef.current?.abort();
    },
    [],
  );

  async function openConv(id: string) {
    const generation = leaveView();
    remember({ conversationId: id });
    setActiveId(id);
    // 切到别的对话就不再是「配置公司档案」模式
    setOnboarding(false);
    // 上次看过的这轮对话先摆上，再拉最新（新消息仍以服务端为准覆盖）
    setMsgs(readCache<Msg[]>(`msgs:${id}`) ?? []);
    setThinking("");
    const r = await fetch(`/api/conversations?id=${id}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (r?.ok) {
      const d = await r.json();
      if (view.current !== generation) return;
      const boundCompanyId = String(d.conversation?.companyId || "");
      setCompanyId(boundCompanyId);
      if (boundCompanyId) setCurrentCompanyId(boundCompanyId);
      const list: Msg[] = d.messages ?? [];
      setMsgs(list);
      writeCache(`msgs:${id}`, list);
    }
    if (view.current === generation) setPoll({ conversationId: id });
  }

  // Recovery only issues GETs. A late response from a previous view cannot overwrite this one.
  useEffect(() => {
    if (!poll) return;
    let disposed = false,
      timer: ReturnType<typeof setTimeout>;
    const generation = view.current;
    const current = () => !disposed && generation === view.current;
    const controller = new AbortController();
    const get = (url: string) =>
      fetch(url, { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) });
    let missing = 0;
    const check = async () => {
      try {
        const r = await get("/api/chat/progress?" + new URLSearchParams(poll));
        if (!r.ok) throw new Error();
        const { run: state } = await r.json();
        if (!current()) return;
        if (!state) {
          if (!poll.runId || ++missing >= 10) {
            setStreaming(false);
            setPoll(null);
            setUnstable(false);
            if (poll.runId) setErr("未查到这次任务，请打开对话核对记录。");
            return;
          }
        } else {
          remember({ conversationId: state.conversationId });
          run.current = state.runId;
          setActiveId(state.conversationId);
          if (state.completed) {
            const res = await get("/api/conversations?id=" + encodeURIComponent(state.conversationId));
            if (!res.ok) throw new Error();
            const d = await res.json();
            if (!current()) return;
            setMsgs(d.messages ?? []);
            setStreaming(false);
            setPoll(null);
            setUnstable(false);
            setCard(null);
            setThinking("");
            setAttached([]);
            setErr(state.detail || "");
            void loadConvs();
            return;
          }
          setStreaming(true);
          setCard(state.progress);
        }
      } catch {
        if (current()) setUnstable(true);
      }
      if (current()) timer = setTimeout(check, 3000);
    };
    void check();
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [poll, loadConvs, remember]);

  async function upload(file: File) {
    if (file.size > MAX_FILE_BYTES) {
      setErr(`「${file.name}」有 ${formatBytes(file.size)}，单个文件不得超过 ${formatBytes(MAX_FILE_BYTES)}`);
      return;
    }
    /**
     * 归属就按这条对话自己的 companyId 走，不要回退到 currentCompanyId。
     *
     * 普通对话 companyId 是空串，如果这里回退成「当前公司」，文件会挂到那家公司名下；
     * 而普通对话发消息时服务端只认「未归属」的文件（见 /api/chat 的附件校验），
     * 于是刚传上去的文件立刻被判「附件不属于当前公司」。
     */
    const cid = companyId;
    /**
     * 大文件必须走直传：multipart 那条路会把整个文件读进服务端内存，所以硬上限是 32MB，
     * 以前直接把 42MB 的 PDF 顶回来一句「这个接口单次最多 32MB」—— 而资源库早就支持直传了，
     * 同一个文件在两个入口一个能传一个不能，纯属两条代码各写各的。
     */
    if (file.size > MAX_BUFFERED_BYTES) {
      const r = await fetch("/api/files?direct=1", {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(file.name),
          "x-file-mime": file.type || "application/octet-stream",
          "x-company-id": cid,
        },
        body: file,
      });
      const d = await r.json();
      if (!r.ok) {
        setErr(d.error || "上传失败");
        return;
      }
      setFiles((p) => [{ id: d.id, name: d.name, size: d.size }, ...p]);
      setAttached((p) => [...p, d.id]);
      return;
    }
    const fd = new FormData();
    fd.append("file", file);
    fd.append("companyId", cid);
    const r = await fetch("/api/files", { method: "POST", body: fd });
    const d = await r.json();
    if (!r.ok) {
      setErr(d.error || "上传失败");
      return;
    }
    setFiles((p) => [{ id: d.id, name: d.name, size: d.size }, ...p]);
    setAttached((p) => [...p, d.id]);
  }

  /** 待确认的工具调用（write / paid） */
  const [confirmReq, setConfirmReq] = useState<ConfirmReq | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  async function stop() {
    if (!run.current) return;
    try {
      const r = await fetch("/api/chat/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: run.current }),
      });
      if (!r.ok) throw new Error();
    } catch {
      setErr("停止请求未送达，请在网络恢复后再试。");
    }
  }

  async function answerConfirm(approved: boolean) {
    if (!confirmReq || confirmBusy) return;
    setConfirmBusy(true);
    try {
      const r = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolConfirm: confirmReq.callId, approved }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        setErr(d.error || "确认失败");
      }
    } catch {
      setErr("网络异常，确认未送达");
    } finally {
      setConfirmBusy(false);
      setConfirmReq(null);
    }
  }

  /** 打开深度模式，按上一轮的需求接着做（0071） */
  function startDeep() {
    setDeepMode(true);
    void send({ message: "已打开深度模式，请按上面的需求开始。", conversationId: activeId, fileIds: [], skillId, companyId, deepMode: true });
  }

  /**
   * 「添加第一家公司」：不跳设置页，直接进入对话式建档（对齐 sohogpt 首页的「配置公司档案」）。
   *
   * 建档状态机是按公司存的（companies.onboarding_step / onboarding_data），没有公司就
   * 没地方落进度，所以先建一条占位公司、再把对话绑上去 —— 第一步 AI 就会问企业名称，
   * 确认写入时用真实名称覆盖占位名。
   */
  async function startFirstCompany() {
    if (creatingCompany) return;
    setCreatingCompany(true);
    setErr("");
    try {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "company.save", name: PLACEHOLDER_COMPANY_NAME }),
      });
      const d = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!r.ok || !d.id) {
        setErr(d.error || "创建公司失败，请重试");
        return;
      }
      const id = String(d.id);
      setCurrentCompanyId(id);
      await refreshCompanies();
      newConv(id);
      setOnboarding(true);
      void send({
        message: "配置公司档案",
        conversationId: null,
        fileIds: [],
        skillId: "",
        companyId: id,
        deepMode: false,
        onboard: true,
        onboardStart: true,
      });
    } catch {
      setErr("网络异常，没能开始配置");
    } finally {
      setCreatingCompany(false);
    }
  }

  /**
   * 「配置公司档案」：和 sohogpt 一样在对话里完成，不跳设置页。
   *
   * 参考产品的做法是先往对话里塞一句「配置公司档案」，再由服务端按
   * 「报现状 → 只问 1–2 个问题 → 出草案 → 用户确认后写入」的节奏推下去。
   * 跳设置页反而更差：用户面对六个空输入框，不知道从哪填起。
   */
  function startOnboard() {
    // 用「本条对话绑定的公司」，不是侧栏当前公司：按钮只在绑了公司时出现，
    // 传 currentCompany.id 一旦和绑定公司不一致，服务端会以 409「这个对话属于另一家公司」拒掉。
    if (!boundCompany) {
      setErr("这条对话没有绑定公司：请先在左侧「项目对话」里选一家公司。");
      return;
    }
    setTaskKey(null);
    setOnboarding(true);
    void send({
      message: "配置公司档案",
      conversationId: activeId,
      fileIds: [],
      skillId: "",
      companyId: boundCompany.id,
      deepMode: false,
      onboard: true,
      onboardStart: true,
    });
  }

  /**
   * 深度模式开关。第一次开要先看费用提醒：
   * 它会真的多花钱（多轮采集 + 查邮箱），不能像普通开关一样点一下就生效。
   */
  function toggleDeep() {
    if (deepMode) {
      setDeepMode(false);
      return;
    }
    let acked = false;
    try {
      acked = localStorage.getItem(DEEP_ACK_KEY) === "1";
    } catch {
      acked = false;
    }
    if (acked) setDeepMode(true);
    else setDeepAsk(true);
  }

  async function send(intent?: Pending) {
    const message = intent ? intent.message : input.trim() || (attached.length
      ? onboarding ? "请根据附件整理公司档案草案。" : "请阅读附件并按当前对话任务处理。"
      : "");
    if (!message || streaming) return;
    setErr("");

    if (!intent) setInput("");
    setThinking("");
    setSteps([]);
    setStreaming(true);
    // 发新消息时回到底部跟着看
    stickRef.current = true;
    setAtBottom(true);

    const req: Pending = intent ?? {
      message,
      conversationId: activeId,
      fileIds: attached,
      skillId,
      companyId,
      deepMode,
    };
    const generation = ++view.current;
    const runId = crypto.randomUUID();
    run.current = runId;
    remember({ runId });
    setPoll(null);
    setCard(null);
    setUnstable(false);
    let finished = false;
    const ac = new AbortController();
    abortRef.current = ac;

    let watchdog: ReturnType<typeof setTimeout>;
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (view.current !== generation || finished) return;
        // Switch the view even if abort never settles a broken reader.
        view.current++;
        abortRef.current = null;
        setConfirmReq(null);
        setThinking("");
        setUnstable(true);
        setPoll({ runId });
        ac.abort();
      }, 30_000);
    };
    arm();
    const localId = crypto.randomUUID();
    setMsgs((p) => [...p, { id: localId, role: "user", content: message, createdAt: new Date().toISOString() }]);
    const botId = crypto.randomUUID();
    /**
     * 建档按钮进来时先占位一句「正在检查并整理公司档案…」（参考产品也是先 push 一条 pending 消息）。
     * 真实文字一到就整段替换掉，不是拼在后面。
     */
    let hint = req.onboardStart === true || onboarding ? ONBOARD_HINT : "";
    setMsgs((p) => [...p, { id: botId, role: "assistant", content: hint, createdAt: new Date().toISOString() }]);

    const update = (fn: (m: Msg) => Msg) =>
      setMsgs((p) => p.map((m) => (m.id === botId ? fn(m) : m)));
    // 逐字输出先攒着，每 60ms 刷一次界面：每个字都重新排版整段 Markdown 会让页面发卡
    let pendingText = "";
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flushText = () => {
      flushTimer = null;
      if(view.current!==generation)return;
      if (!pendingText) return;
      const chunk = pendingText;
      pendingText = "";
      update((m) => ({ ...m, content: m.content + chunk }));
    };

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runId, conversationId: req.conversationId ?? undefined,
          message,
          skillId: req.skillId,
          skillName: SKILLS.find((s) => s.id === req.skillId)?.name,
          fileIds: req.fileIds,
          companyId: req.companyId || undefined,
          deepMode: req.deepMode,
          onboard: req.onboard === true || onboarding,
          onboardStart: req.onboardStart === true,
        }),
        signal: ac.signal,
      });

      if(view.current!==generation || res.status===409)return;
      if (!res.ok || !res.body) {
        const d = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        setErr(d.error || "请求失败");
        // 服务端明确拒绝（参数/积分/未登录），不是断线，不提供重试；去掉空的占位气泡
        setMsgs((p) => p.filter((m) => m.id !== botId));
        finished = true;
        return;
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const raw = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = raw.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(line.slice(5).trim());
          } catch {
            continue;
          }
          if(view.current!==generation)return;
          arm();
          if(ev.type==="tool_progress")setCard(ev.progress as Card);
          if (ev.type === "start" && typeof ev.conversationId === "string") {
            remember({conversationId:ev.conversationId});
            setActiveId(ev.conversationId);
            loadConvs();
          } else if (ev.type === "text") {
            // 第一段真实文字到了：把占位那句整段换掉，不要拼在它后面
            if (hint) {
              hint = "";
              setMsgs((p) => p.map((m) => (m.id === botId ? { ...m, content: "" } : m)));
            }
            pendingText += String(ev.value);
            if (!flushTimer) flushTimer = setTimeout(flushText, 60);
          } else if (ev.type === "confirm_tool") {
            setConfirmReq({
              callId: String(ev.callId),
              name: String(ev.name),
              label: String(ev.label ?? ev.name),
              args: String(ev.args ?? "{}"),
              risk: ev.risk === "paid" ? "paid" : "write",
              note: String(ev.note ?? ""),
              expiresAt: String(ev.expiresAt),
            });
            setSteps((p) => p.map((s) => (s.callId === ev.callId ? { ...s, awaiting: true } : s)));
          } else if (ev.type === "tool_call") {
            setSteps((p) => [...p, { callId: String(ev.callId), name: String(ev.name), args: String(ev.args), pending: true }]);
          } else if (ev.type === "tool_result") {
            setConfirmReq((c) => (c?.callId === ev.callId ? null : c));
            // 档案被 AI 写进库之后，左侧栏公司名、首页大标题要跟着变
            if (ev.name === "save_company" && ev.ok) void refreshCompanies();
            setSteps((p) =>
              p.map((s) =>
                s.callId === ev.callId
                  ? { ...s, ok: Boolean(ev.ok), result: ev.result, error: (ev.error as string) ?? undefined, pending: false, awaiting: false }
                  : s,
              ),
            );
          } else if (ev.type === "thinking") {
            setThinking((t) => t + String(ev.value));
          } else if (ev.type === "credits") {
            // 顶部横栏已按参考图删掉，「本条扣了多少」写在回复下面；余额去个人中心看
            if (typeof ev.spent === "number") update((m) => ({ ...m, meta: { ...m.meta, spent: Number(ev.spent) } }));
          } else if (ev.type === "done") {
            if(ev.stopped)setErr("任务已停止");
            finished = true;
            // 建档流程走完（档案已写入）：退出建档模式，并让左侧栏/大标题刷新成新档案
            if (ev.onboarding === true) {
              setOnboarding(false);
              void refreshCompanies();
            }
            loadConvs();
          } else if (ev.type === "error") {
            setErr(String(ev.message));
          }
        }
      }
    } catch {
      /* fetch / 读取中断：在 finally 里统一处理 */
    } finally {
      // 把最后攒着没刷的字先放上去
      if (flushTimer) clearTimeout(flushTimer);
      flushText();
      clearTimeout(watchdog!);
      if(view.current===generation){
        abortRef.current=null; setConfirmReq(null); setThinking("");
        if(finished){
          setAttached([]);setCard(null);setStreaming(false);
        } else {
          setUnstable(true);
          setPoll({runId});
        }
      }
    }
  }

  function newConv(nextCompanyId = currentCompanyId) {
    remember(null);
    leaveView();
    setActiveId(null);
    setCompanyId(nextCompanyId);
    setMsgs([]);
    setThinking("");
    // 新对话不再属于上一轮建档流程（服务端那家公司的进度还在，重新点「配置公司档案」会接着走）
    setOnboarding(false);
  }

  // 命令面板 / 侧栏发来的「新对话 / 打开某个对话 / 开始配置公司」
  const openRef = useRef<(id: string) => void>(() => {});
  openRef.current = (id: string) => id ? void openConv(id) : newConv();
  /** 侧栏「添加第一家公司」也走同一条建档流程，用 ref 避开 effect 的依赖顺序 */
  const onboardRef = useRef<() => void>(() => {});
  onboardRef.current = () => void startFirstCompany();
  useEffect(() => {
    const consume = () => {
      const i = takeIntent(["new-chat", "open-chat", "onboard-company"]);
      if (!i) return;
      if (i.type === "open-chat") openRef.current(i.id);
      else if (i.type === "onboard-company") onboardRef.current();
      else newConv(i.companyId ?? "");
    };
    consume();
    return onIntent(consume);
  });

  const restored = useRef("");
  useEffect(() => {
    if (!storageKey || restored.current === storageKey || activeId || poll || run.current) return;
    restored.current = storageKey;
    try {
      const target = JSON.parse(sessionStorage.getItem(storageKey) || "null");
      if (typeof target?.conversationId === "string") openRef.current(target.conversationId);
      else if (typeof target?.runId === "string") {
        run.current = target.runId;
        setStreaming(true);
        setPoll({ runId: target.runId });
      }
    } catch {
      /* no saved view */
    }
  }, [storageKey, activeId, poll]);

  const skill = SKILLS.find((s) => s.id === skillId);
  /** 首页用 HOME_SKILL_CARDS 的中文名（与 sohogpt 一致），服务端用 SKILLS 的 name */
  const skillLabel = HOME_SKILL_CARDS.find((s) => s.id === skillId)?.label || skill?.name || "";
  const taskCard = taskKey ? TASK_CARDS.find((c) => c.key === taskKey) ?? null : null;
  const lastBotId = [...msgs].reverse().find((m) => m.role === "assistant")?.id;
  /**
   * 「这条对话绑定的公司」—— 首页所有「我的公司」文案都认它，不认侧栏的当前公司。
   *
   * 侧栏那个是导航过滤器（你现在在看哪家），对话绑定的才是 AI 承认的上下文：
   * 普通对话 companyId 是空串，服务端这轮根本没注入档案，模型还会反问「贵司主营什么」。
   * 如果欢迎区照样写「DEMOFEED 随时待命 / 我会沿用 DEMOFEED 的公司资料」，
   * 就变成 UI 和模型互相打脸。所以未绑定时一律走通用文案。
   *
   * 首页初始态 companyId = 当前公司，所以首页看到的效果不变；只有明确点「普通对话 +」
   * 或者在新对话里选「未选择公司」时才会落到通用文案。
   */
  const boundCompany = companies.find((c) => c.id === companyId) ?? null;

  return (
    <div className="flex h-full">
      {/*
       * 画布：sohogpt 的 .main-home 是「暖白底 + 右上角薄荷光晕」，侧栏比画布更亮。
       * 顶部原来那条「新对话 / 积分」横栏已按参考图删掉——对话标题看左侧栏就够了。
       * 宽度上限 1600 + 水平居中 = .content{max-width:1600px;margin:auto}；
       * 超过 1600 的屏幕上它会先从两侧各让出一段留白，再叠加下面那层 P，几何才和参考一致。
       */}
      <div className="home-canvas mx-auto flex w-full min-w-0 max-w-[1600px] flex-1 flex-col">
        <div ref={scrollRef} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {/*
           * 两层，照着 sohogpt 的 .main-home 覆盖写（这是最终生效的那一段，前面的都会被它盖掉）：
           *   外层 = .main-home .b-chat-scroll，内距 28px clamp(28px,5vw,88px)
           *   内层 = .main-home .chat-welcome，max-width 1100 且 **margin-right:auto 左对齐**
           * 关键点是这两个 P 和输入框的左右外边距是同一个 clamp，所以左边缘严格对齐；
           * 欢迎区左对齐（不是居中）才对得上参考图里「左边一条线、右边留白」的样子。
           */}
          <div className="home-scroll">
            <div className="space-y-7">
            {msgs.length === 0 && (
              <div className="mr-auto mt-[clamp(12px,2vh,26px)] w-full max-w-[1100px]">
                {/* ① 随时待命：公司名取「本条对话绑定的公司」；普通对话没有绑定就只说工作台 */}
                <div className="mb-5 flex flex-wrap items-start justify-between gap-3.5 md:mb-[clamp(22px,3vh,34px)] md:items-center">
                  <p className="inline-flex h-[30px] items-center gap-2 rounded-full border border-home-line bg-home-surface px-3 text-[12px] leading-[18px] font-[750] text-[#102331] dark:text-neutral-900">
                    <span className="size-[7px] shrink-0 rounded-full bg-[#56a37a]" aria-hidden />
                    <span className="truncate">{boundCompany?.name || "外贸 AI 工作台"}</span>
                    <span className="text-[11px] font-medium text-[#8a979b]">随时待命</span>
                  </p>
                  {me ? (
                    <span
                      className={cx(
                        "inline-flex h-[30px] items-center gap-[6px] rounded-full border px-[10px] text-[11px] leading-[18px] font-bold",
                        me.aiConfigured
                          ? "border-[#b7e0c9] bg-[#e6f5ec] text-[#1f6b45]"
                          : "border-[#f0d8ae] bg-[#fff6e6] text-[#8b5927]",
                      )}
                      title={
                        me.aiConfigured
                          ? `服务端已配置模型密钥${me.aiModelName ? `，当前模型 ${me.aiModelName}` : ""}`
                          : "服务端未检测到模型密钥（DEEPSEEK_API_KEY / AI_API_KEY），对话无法调用真实模型"
                      }
                    >
                      <span
                        className={cx(
                          "size-[7px] shrink-0 rounded-full",
                          me.aiConfigured ? "bg-[#2f9e63] shadow-[0_0_0_3px_rgba(47,158,99,0.18)]" : "bg-[#c99a45] shadow-[0_0_0_3px_rgba(201,154,69,0.18)]",
                        )}
                        aria-hidden
                      />
                      {me.aiConfigured ? "AI 已配置" : "AI 服务待接入"}
                    </span>
                  ) : null}
                </div>

                {/* ② 标题随绑定公司变：绑了就说「想为 XX 开发什么客户」，没绑就说通用句 */}
                <h1 className="mb-2.5 max-w-[900px] text-[clamp(28px,9vw,36px)] leading-[1.16] font-semibold tracking-[-0.03em] text-[#102331] [text-wrap:balance] md:text-[clamp(32px,3.2vw,46px)] md:leading-[1.12] dark:text-neutral-900">
                  {boundCompany?.name ? `想为 ${boundCompany.name} 开发什么客户？` : "今天想推进哪项外贸工作？"}
                </h1>
                <p className="mb-[22px] text-[13px] leading-[1.75] text-[#667780] md:mb-7 md:text-[13.5px]">
                  {boundCompany?.name
                    ? `我会沿用 ${boundCompany.name} 的公司资料与产品定位，帮助你锁定合适客户、完成背调并推进开发信。`
                    : "告诉我目标，或从一项具体任务开始。找到的客户、邮件草稿和产品资料都可继续使用。"}
                </p>

                {/* ③ 四张任务卡：点了先展开补充信息，填完再填入输入框 */}
                <div className="grid grid-cols-1 gap-[14px] [@media(min-width:721px)]:grid-cols-2">
                  {TASK_CARDS.map((card) => {
                    const active = taskKey === card.key;
                    return (
                      <button
                        key={card.key}
                        type="button"
                        onClick={() => setTaskKey(active ? null : card.key)}
                        aria-pressed={active}
                        className={cx(
                          "group flex min-h-[68px] items-center gap-[13px] rounded-xl border bg-home-surface px-4 py-3.5 text-left transition-[border-color,box-shadow] duration-150 md:min-h-[72px]",
                          active
                            ? "border-teal-400 shadow-[0_0_0_1px_var(--color-teal-400)]"
                            : "border-home-line hover:border-[#d5ded7] hover:shadow-[0_8px_20px_rgba(16,35,49,0.055)]",
                        )}
                      >
                        <span className={cx("flex size-10 shrink-0 items-center justify-center rounded-[10px]", card.iconBox)}>
                          <card.icon className="size-[19px]" strokeWidth={1.9} aria-hidden />
                        </span>
                        <span className="min-w-0 flex-1">
                          <strong className="block text-[14px] leading-[1.35] font-semibold text-[#1f3a45] dark:text-neutral-900">{card.title}</strong>
                          <span className="mt-0.5 block truncate text-[12px] leading-[1.4] text-[#667780] dark:text-neutral-500">{card.sub}</span>
                        </span>
                        {active ? (
                          <Check className="size-4 shrink-0 text-teal-600" aria-hidden />
                        ) : (
                          <ArrowUpRight className="size-4 shrink-0 text-neutral-300 transition-colors group-hover:text-neutral-500" aria-hidden />
                        )}
                      </button>
                    );
                  })}
                </div>

                {taskCard && (
                  <TaskPanel
                    key={taskCard.key}
                    card={taskCard}
                    onClose={() => setTaskKey(null)}
                    onFill={(text) => {
                      setInput(text);
                      setSkillId(taskCard.skillId);
                      setTaskKey(null);
                    }}
                  />
                )}

                {/*
                  ④ 工作资料：只有绑了公司才给「配置公司档案」；一家公司都没有才给「添加第一家公司」。
                  普通对话（companyId 为空）里两个都不给 —— 「配置公司档案」会带 companyId 进请求，
                  一点就把这条普通对话绑成项目对话；「添加第一家公司」则在已经有公司的时候是个错误暗示。
                  所以普通对话里这一行只留「使用指南」。
                */}
                <div className="mt-5 flex flex-wrap items-center gap-2">
                  <span className="text-[11px] text-[#9aa6ad]">工作资料</span>
                  {boundCompany ? (
                    <button
                      type="button"
                      onClick={startOnboard}
                      title="在对话里补齐公司档案：AI 先报现状，再问你 1–2 个问题，整理成草案，确认后才写入"
                      className="inline-flex h-[30px] items-center gap-1.5 rounded-full border border-[#e3e8e3] bg-home-surface px-[13px] text-[12.5px] text-[#33424a] transition-colors hover:border-[#c9d6cd] hover:bg-[#fbfdfb]"
                    >
                      <Building2 className="size-3.5 text-[#6b7a82]" aria-hidden />
                      配置公司档案
                    </button>
                  ) : companies.length === 0 ? (
                    <button
                      type="button"
                      onClick={startFirstCompany}
                      disabled={creatingCompany}
                      title="在对话里建立第一家公司：AI 先问名称和主营，整理成草案，确认后才写入"
                      className="inline-flex h-[30px] items-center gap-1.5 rounded-full border border-[#e3e8e3] bg-home-surface px-[13px] text-[12.5px] text-[#33424a] transition-colors hover:border-[#c9d6cd] hover:bg-[#fbfdfb] disabled:opacity-60"
                    >
                      <Building2 className="size-3.5 text-[#6b7a82]" aria-hidden />
                      {creatingCompany ? "正在准备…" : "添加第一家公司"}
                    </button>
                  ) : null}
                  <Link
                    href="/docs"
                    className="inline-flex h-[30px] items-center gap-1.5 rounded-full border border-[#e3e8e3] bg-home-surface px-[13px] text-[12.5px] text-[#33424a] transition-colors hover:border-[#c9d6cd] hover:bg-[#fbfdfb]"
                  >
                    <BookOpen className="size-3.5 text-[#6b7a82]" aria-hidden />
                    使用指南
                  </Link>
                </div>

                {/* ⑤ 七项技能：默认展开，数量取自技能表本身，不手写「7」 */}
                <details className="group mt-[22px] border-t border-[#edf0eb] pt-[17px] text-left dark:border-[var(--border-soft)]" open>
                  {/* 参考里 summary 是 inline-flex，行盒下沿会多带几像素，实测整块 22px；
                      这里直接用 flex + 固定 22px，跨环境稳定，不受行高影响 */}
                  <summary className="flex h-[22px] cursor-pointer list-none items-center gap-1.5 text-[11px] font-bold text-[#7b8a90] select-none hover:text-[#102331]">
                    浏览全部 {SKILLS.length} 项技能
                    <ChevronUp className="size-[13px] transition-transform group-[:not([open])]:rotate-180" aria-hidden />
                  </summary>
                  <div className="mt-3.5 grid grid-cols-1 gap-2.5 text-left [@media(min-width:561px)]:grid-cols-2 [@media(min-width:901px)]:grid-cols-3">
                    {HOME_SKILL_CARDS.map((s) => (
                      <button
                        key={s.id}
                        onClick={() => setSkillId(s.id)}
                        aria-pressed={skillId === s.id}
                        title={s.description}
                        className={cx(
                          "flex min-h-[60px] items-center gap-[11px] rounded-xl border bg-home-surface px-3 py-2.5 text-left transition-[border-color,box-shadow] duration-150 hover:border-[#d5ded7] hover:shadow-[0_6px_16px_rgba(16,35,49,0.06)]",
                          skillId === s.id ? "border-teal-400 shadow-[0_0_0_1px_var(--color-teal-400)]" : "border-home-line",
                        )}
                      >
                        <span className={cx("flex size-[34px] shrink-0 items-center justify-center rounded-[9px]", s.iconBox)}>
                          <s.icon className="size-[17px]" strokeWidth={1.9} aria-hidden />
                        </span>
                        <span className="min-w-0">
                          <strong className="block text-[13px] leading-[1.35] font-semibold text-[#1f3a45] dark:text-neutral-900">{s.label}</strong>
                          <span className="mt-0.5 block truncate text-[11.5px] leading-[1.4] text-[#7b8a90] dark:text-neutral-500">{s.description}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </details>
              </div>
            )}

            {/* 消息区整行铺满内容宽度：右边缘必须和下方输入框右边缘落在同一条线上。
                阅读宽度只压在 AI 正文上（max-w-980），用户的短气泡才不会停在半空。 */}
            <div className="space-y-7">
            {msgs.map((m) =>
              m.role === "user" ? (
                <div key={m.id} className="flex items-start justify-end gap-2.5">
                  {/* 气泡在左、头像在右（头像贴内容区右边缘 = 下方输入框右边缘）。
                      气泡和它下面的「标签 · 时间 + 复制」要右对齐到同一条线，所以两者装进同一个右对齐的列。 */}
                  <div className="flex max-w-[min(78%,720px)] flex-col items-end gap-1.5">
                    {/* 气泡取 sohogpt 的 .from-user .message-body：#edf5ff 底 + #cee0f4 边 + 13px 蓝字。
                        原来用 bg-neutral-100，在暖白画布上几乎看不出来（两者只差几个色阶）。 */}
                    <div className="max-w-full rounded-[13px] border border-[#cee0f4] bg-[#edf5ff] px-4 py-[11px] text-[13px] leading-[1.85] whitespace-pre-wrap text-[#2367ad] dark:border-[var(--border)] dark:bg-[var(--surface-alt)] dark:text-neutral-900">
                      {m.content}
                    </div>
                    <MsgMeta label="我的提问" time={m.createdAt} text={m.content} />
                  </div>
                  <span className="chat-avatar chat-avatar-me mt-0.5" aria-hidden>我</span>
                </div>
              ) : (
                <div key={m.id} className="mr-auto flex max-w-[980px] items-start gap-2.5">
                  <span className="chat-avatar chat-avatar-ai mt-0.5" aria-hidden>AI</span>
                  {/* AI 回复不套气泡，按 Markdown 排版 */}
                  <div className="min-w-0 flex-1 pt-0.5">
                    <Markdown text={m.content} />
                    {streaming && m.id === lastBotId && (
                      <span className="mt-1 inline-block h-4 w-[2px] animate-caret bg-teal-600" aria-hidden />
                    )}
                    {!m.content && !streaming && <span className="text-neutral-400">（空回复）</span>}
                    {/* 还在流式输出时不显示时间和复制 —— 那时候复制到的会是一段半截文字 */}
                    {m.content && !(streaming && m.id === lastBotId) && (
                      <MsgMeta label="模型回复" time={m.createdAt} text={m.content} className="mt-1.5" />
                    )}
                    {/* 0072：这条回复实际扣的积分，按账户余额前后差算，和积分明细一致 */}
                    {typeof m.meta?.spent === "number" && m.meta.spent > 0 && !(streaming && m.id === lastBotId) && (
                      <p className="mt-2 text-xs text-neutral-400">本条回复共扣 {m.meta.spent} 积分（含对话、找公司、查邮箱、采集），明细见个人中心</p>
                    )}
                    {/* 0071：AI 说要开深度模式时，一键打开并接着做，不用用户重新输入需求 */}
                    {!streaming && !deepMode && m.id === lastBotId && /深度模式/.test(m.content) && (
                      <div className="mt-3">
                        <Button size="sm" variant="primary" onClick={startDeep}>打开深度模式并开始</Button>
                      </div>
                    )}
                  </div>
                </div>
              ),
            )}

            {unstable && <p role="status" className="mr-auto max-w-[980px] rounded-lg bg-amber-50 p-3 text-sm text-amber-800">网络不稳，任务在后台继续，结果出来会自动显示</p>}
            {streaming && card ? (
              <section aria-label="任务进度" className="mr-auto max-w-[980px] rounded-xl border border-neutral-200 p-4 text-sm">
                <div className="flex items-center gap-2 font-medium"><LoaderCircle className="size-4 animate-spin" />{card.stage}</div>
                <p className="mt-2 text-neutral-600">已找到 {card.companies.length} 家 · 已核实 {card.verified}/{card.companies.length} · 已用时 {card.elapsed} 秒</p>
                <ul className="mt-2 space-y-1">{card.companies.map(c=><li key={c.website || c.name}>{c.name} <span className="break-all text-neutral-500">{c.website}</span></li>)}</ul>
                <button className="mt-2 text-red-700" onClick={stop}>停止任务</button>
              </section>
            ) : streaming && steps.some(st=>st.pending) ? <p role="status" className="mr-auto max-w-[980px]">{stepStatus(steps.filter(st=>st.pending).at(-1)!.name)}</p> : null}

            {thinking && (
              <details className="group mr-auto max-w-[980px] rounded-xl px-3 py-2 text-xs text-neutral-500 shadow-[0_0_0_1px_var(--border)]">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium text-neutral-600 select-none">
                  <Brain className="size-3.5" aria-hidden />
                  思考过程
                  <ChevronDown className="ml-auto size-3.5 transition-transform group-open:rotate-180" aria-hidden />
                </summary>
                <pre className="mt-2 max-h-60 overflow-auto font-sans leading-relaxed whitespace-pre-wrap">{thinking}</pre>
              </details>
            )}
            </div>
            <div ref={endRef} />
            </div>
          </div>
          {!atBottom && (
            <div className="pointer-events-none sticky bottom-4 flex justify-center">
              <button type="button" onClick={toBottom} className="pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full bg-surface px-3 text-xs font-medium text-neutral-700 shadow-[0_0_0_1px_var(--border),0_6px_16px_-6px_rgba(10,15,28,0.2)] hover:text-neutral-900">
                <ChevronDown className="size-3.5" aria-hidden />{streaming ? "回到最新回复" : "回到底部"}
              </button>
            </div>
          )}
        </div>

        {/*
         * ③ Composer：几何完全照 sohogpt 的 .main-home .b-compose / .b-compose / .compose-v2
         *   左右外边距 = clamp(28px,5vw,88px)（和上面 .b-chat-scroll 的内距是同一个 P，所以输入框左边缘与板块左边缘对齐）
         *   下外边距 18px（≤720 时 12px）、边框 #e5e2da、圆角 15px、内距 14px 16px 10px
         */}
        <div className="home-compose shrink-0">
          <div className="space-y-2">
            {err && <Notice tone="error" onClose={() => setErr("")}>{err}</Notice>}

            <div className="rounded-[15px] border border-[#e5e2da] bg-white px-4 pt-3.5 pb-2.5 shadow-[0_12px_30px_rgba(27,37,45,0.065)] transition focus-within:border-[#c9c6bc] focus-within:shadow-[0_12px_30px_rgba(27,37,45,0.09)] dark:border-[var(--border)] dark:bg-surface dark:shadow-[0_12px_30px_rgba(0,0,0,0.35)]">
              {/* 参考里 .compose-selected 是常驻的 19px 空行（min-height:19px），
                  只有选了技能才填内容。留着这一行，输入框的整体高度才和参考一致。 */}
              {skillId ? (
                <div className="flex min-h-[19px] flex-wrap items-center gap-2 pl-[5px]">
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#fdf1d9] px-2 py-0.5 text-[11px] font-bold text-[#a9761b]">
                    {skillLabel}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSkillId("")}
                    className="text-[12px] font-bold text-brand hover:underline"
                  >
                    取消技能
                  </button>
                </div>
              ) : (
                <div className="h-[19px] pl-[5px]" aria-hidden />
              )}
              {attached.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pl-[5px] pb-1">
                  {attached.map((id) => {
                    const f = files.find((x) => x.id === id);
                    return (
                      <span key={id} className="inline-flex h-6 max-w-56 items-center gap-1 rounded-md bg-neutral-100 pr-1 pl-2 text-xs text-neutral-700">
                        <FileText className="size-3.5 shrink-0 text-neutral-500" aria-hidden />
                        <span className="truncate">{f?.name ?? id}</span>
                        <button className="rounded p-0.5 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700" onClick={() => setAttached((p) => p.filter((x) => x !== id))} aria-label={`移除附件 ${f?.name ?? ""}`}>
                          <X className="size-3" />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
              <div className="relative">
                <textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                  rows={2}
                  placeholder="试试：在美国地区亚马逊调研一下手机充电宝的热销 SKU 及差评痛点"
                  aria-label="输入消息"
                  className="block max-h-[175px] min-h-[64px] w-full resize-y bg-transparent px-[5px] pt-[10px] pr-[46px] pb-[5px] text-[13px] leading-[1.75] outline-none placeholder:text-neutral-400 focus-visible:outline-none"
                />
                {/* 发送键悬浮在输入区右下角，和 sohogpt 一致；生成中变成停止 */}
                <div className="absolute right-3.5 bottom-3">
                  {streaming ? (
                    <Button size="sm" variant="danger" icon={<Square className="size-3.5 fill-current" />} onClick={stop}>
                      停止
                    </Button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => send()}
                      disabled={!input.trim() && !attached.length}
                      aria-label="发送"
                      title="发送（Enter）"
                      className="flex size-10 items-center justify-center rounded-[12px] bg-brand text-white transition-colors hover:bg-brand-strong disabled:cursor-not-allowed disabled:bg-neutral-200 disabled:text-neutral-400"
                    >
                      <Send className="size-[18px]" />
                    </button>
                  )}
                </div>
              </div>

              {/* 底部工具条：左芯片 / 右入口，和 sohogpt 的 compose-toolbar 对齐 */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-[10px] border-t border-[#f0f0ec] pt-[9px] dark:border-[var(--border-soft)]">
                <input
                  ref={fileRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) upload(f);
                    e.target.value = "";
                  }}
                />
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={toggleDeep}
                    aria-pressed={deepMode}
                    title={
                      deepMode
                        ? "已开启：发送后会把已启用的采集渠道跑一遍（会扣积分）"
                        : "开启后按已启用的采集渠道联网找公司、查联系人，消耗会明显更高"
                    }
                    className="compose-chip"
                  >
                    <Target aria-hidden />
                    深度模式 · 全渠道挖掘
                  </button>
                  <button type="button" onClick={() => fileRef.current?.click()} className="compose-chip">
                    <FileText aria-hidden />
                    文件
                  </button>

                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setPop(pop === "company" ? null : "company")}
                      aria-expanded={pop === "company"}
                      disabled={Boolean(activeId)}
                      title={activeId ? "对话已绑定公司，新对话才能更换" : "选择本轮沿用哪家的公司资料"}
                      className="compose-chip disabled:opacity-50"
                    >
                      <Building2 aria-hidden />
                      {/* 绑了公司就把名字写出来，一眼看出这轮用的是谁的资料；没绑就保持中性 */}
                      <span className="max-w-[9rem] truncate">{boundCompany ? `@ ${boundCompany.name}` : "@ 我方公司"}</span>
                    </button>
                    {pop === "company" && (
                      <div className="absolute bottom-9 left-0 z-20 max-h-64 w-56 overflow-auto rounded-xl bg-surface p-1 shadow-[0_0_0_1px_var(--border),0_12px_28px_-8px_rgba(10,15,28,0.24)]">
                        <button
                          type="button"
                          onClick={() => { setCompanyId(""); setPop(null); }}
                          className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-neutral-600 hover:bg-neutral-50"
                        >
                          未选择公司
                        </button>
                        {companies.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => { setCompanyId(c.id); setCurrentCompanyId(c.id); setPop(null); }}
                            className={cx(
                              "block w-full truncate rounded-lg px-2.5 py-1.5 text-left text-[12.5px] hover:bg-neutral-50",
                              companyId === c.id ? "font-medium text-teal-700" : "text-neutral-700",
                            )}
                          >
                            {c.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setPop(pop === "skill" ? null : "skill")}
                      aria-expanded={pop === "skill"}
                      className="compose-chip"
                    >
                      / 技能
                    </button>
                    {pop === "skill" && (
                      <div className="absolute bottom-9 left-0 z-20 max-h-72 w-56 overflow-auto rounded-xl bg-surface p-1 shadow-[0_0_0_1px_var(--border),0_12px_28px_-8px_rgba(10,15,28,0.24)]">
                        {HOME_SKILL_CARDS.map((s) => (
                          <button
                            key={s.id}
                            type="button"
                            title={s.description}
                            onClick={() => { setSkillId(s.id); setPop(null); }}
                            className={cx(
                              "block w-full truncate rounded-lg px-2.5 py-1.5 text-left text-[12.5px] hover:bg-neutral-50",
                              skillId === s.id ? "font-medium text-teal-700" : "text-neutral-700",
                            )}
                          >
                            {s.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <span className="compose-drop-hint">
                    <Paperclip aria-hidden />
                    粘贴或拖入文件
                  </span>
                  <span className="kbd-hint"><Kbd>Shift</Kbd>+<Kbd>Enter</Kbd>&nbsp;换行</span>
                  <span className="kbd-hint"><Kbd>Enter</Kbd>&nbsp;直接发送消息</span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Link href="/resources" className="compose-chip">
                    <FolderOpen aria-hidden />
                    资源库
                  </Link>
                  <Link href="/docs" className="compose-chip">
                    <BookOpen aria-hidden />
                    指南
                  </Link>
                  {/*
                    跟着当前这条对话的模式走：项目对话里继续开同一家公司的项目对话，
                    普通对话里就还是普通对话。以前固定传 currentCompanyId，
                    从普通对话点「新对话」会莫名变成项目对话。
                  */}
                  <button type="button" onClick={() => newConv(companyId)} className="compose-chip">
                    <Plus aria-hidden />
                    新对话
                  </button>
                </div>
              </div>

              {/* 深度模式已开启的常驻提示 */}
              {deepMode && (
                <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-[#e5f3ea] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#2f7a55] dark:bg-teal-50 dark:text-teal-800">
                  <Target className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span>
                    深度模式已开启：发送后会按「已启用的渠道」跑一遍挖掘，再汇总成结果。
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {confirmReq && <ConfirmDialog req={confirmReq} busy={confirmBusy} onAnswer={answerConfirm} />}

      {deepAsk && (
        <DeepModeDialog
          onCancel={() => setDeepAsk(false)}
          onMuted={() => {
            try {
              localStorage.setItem(DEEP_ACK_KEY, "1");
            } catch {
              /* 隐私模式下只本次生效 */
            }
            setDeepAsk(false);
            setDeepMode(true);
          }}
          onConfirm={() => {
            setDeepAsk(false);
            setDeepMode(true);
          }}
        />
      )}
    </div>
  );
}

const HOME_SKILL_CARDS: { id: string; label: string; description: string; icon: LucideIcon; iconBox: string }[] = [
  { id: "market-research", label: "市场调查", description: "查目标市场的规模、政策与趋势，结论都带来源", icon: ChartLine, iconBox: "bg-[#fdf1d9] text-[#a9761b]" },
  { id: "find-customers", label: "客户搜索", description: "按产品与市场找潜在买家，可存进客户看板", icon: Search, iconBox: "bg-[#e6eefc] text-[#3b6bb8]" },
  { id: "investigate", label: "客户背调", description: "查一家公司的业务、经营背景与采购机会", icon: Users, iconBox: "bg-[#e6f4ea] text-[#2f7d4f]" },
  { id: "write-email", label: "开发信撰写", description: "先评估合作机会，再起草英文开发信与跟进", icon: Mail, iconBox: "bg-[#fce9e9] text-[#b8524f]" },
  { id: "product-catalog", label: "产品图册制作", description: "按产品资料出每页文案与版式说明", icon: Folder, iconBox: "bg-[#ecebfa] text-[#6b5bd2]" },
  { id: "free-image", label: "自由图片创作", description: "按描述产出画面结构与出图指令", icon: Sparkles, iconBox: "bg-[#e3f2f1] text-[#2c7d78]" },
  { id: "trade-challenge", label: "外贸能力挑战", description: "外贸情境逐题出题，答完点评并继续追问", icon: Target, iconBox: "bg-[#e8f3ee] text-[#3e7f68]" },
];

/* ------------------------------------------------------------------------- *
 * 首页四张任务卡（对齐 sohogpt 的 TASK_CARDS）
 *
 * 点卡片不是直接发消息，而是先展开「补充任务信息」让你填产品/市场/客户，
 * 填完点「填入任务」把整句话写进输入框——这样你还能改词再发，
 * 而不是一按就扣积分跑任务。
 * ------------------------------------------------------------------------- */
type TaskKey = "buyers" | "customer" | "email" | "catalog";
type TaskField = { k: string; label: string; ph: string; required?: boolean };
type TaskCardDef = {
  key: TaskKey;
  title: string;
  sub: string;
  icon: LucideIcon;
  iconBox: string;
  fields: TaskField[];
  hint: string;
  /** 填入任务时顺带选中的技能 id */
  skillId: string;
};

const TASK_CARDS: TaskCardDef[] = [
  {
    key: "buyers",
    title: "找匹配买家",
    sub: "拿到有来源、能判断的客户名单",
    icon: Search,
    iconBox: "bg-[#e6f4ea] text-[#2f7d4f]",
    fields: [
      { k: "product", label: "产品名称或品类", ph: "例如：户外 LED 壁灯" },
      { k: "market", label: "目标市场", ph: "例如：德国" },
    ],
    hint: "先填入输入框，你可以继续修改后再发送。",
    skillId: "find-customers",
  },
  {
    key: "customer",
    title: "了解一个客户",
    sub: "查业务背景，判断是否值得跟进",
    icon: Users,
    iconBox: "bg-[#ecebfa] text-[#6b5bd2]",
    fields: [
      { k: "product", label: "产品名称或品类", ph: "例如：户外 LED 壁灯" },
      { k: "company", label: "客户公司或官网", ph: "填写公司名称或网站地址" },
    ],
    hint: "先填入输入框，你可以继续修改后再发送。",
    skillId: "investigate",
  },
  {
    key: "email",
    title: "准备一封开发信",
    sub: "结合客户与产品，生成可修改的草稿",
    icon: Mail,
    iconBox: "bg-[#fce9e9] text-[#b8524f]",
    fields: [
      { k: "product", label: "产品名称或品类", ph: "例如：户外 LED 壁灯" },
      { k: "company", label: "客户公司或官网", ph: "填写公司名称或网站地址" },
    ],
    hint: "先填入输入框，你可以继续修改后再发送。",
    skillId: "write-email",
  },
  {
    key: "catalog",
    title: "做产品资料图",
    sub: "用产品实拍图，制作英文介绍资料",
    icon: Folder,
    iconBox: "bg-[#f3e9fb] text-[#8a5bc4]",
    fields: [
      { k: "product", label: "产品名称或品类", ph: "例如：户外 LED 壁灯" },
      { k: "focus", label: "展示重点（选填）", ph: "例如：产品细节与庭院使用场景", required: false },
    ],
    hint: "填入后添加产品参考图，检查要求再发送。",
    skillId: "product-catalog",
  },
];

/** 任务卡 → 一段可直接发的中文需求。逐字对齐 sohogpt 的 taskPrompt。 */
function taskPrompt(card: TaskCardDef, draft: Record<string, string>) {
  const product = (draft.product || "").trim();
  const market = (draft.market || "").trim();
  const company = (draft.company || "").trim();
  const focus = (draft.focus || "").trim();
  if (card.key === "buyers")
    return `我们的产品是${product}，目标市场是${market}。请先找 5 家匹配的进口商或分销商，列出公司、官网、可用联系方式、匹配理由和来源链接，区分已核实与待核实信息，并保存到客户看板。`;
  if (card.key === "customer")
    return `请调查客户 ${company}，评估其是否适合采购我们的${product}。整理主营业务、采购匹配点、联系人线索与公开来源，列出信息缺口，并建议下一步联系切入点。`;
  if (card.key === "email")
    return `请为客户 ${company} 准备一封推广${product}的英文开发信，附中文对照。结合可核实的客户信息，简洁说明合作价值和下一步邀约。先保存为草稿供我检查。`;
  return `请基于我附加的产品参考图，为${product}制作一页英文产品介绍图。保持产品外观与细节一致，展示重点：${focus || "产品核心卖点"}。只使用已提供的产品信息，不添加未经确认的参数、价格或认证。版式尺寸：竖版 2:3 · 产品介绍。`;
}

/** 「补充任务信息」面板：填完才允许点「填入任务」，避免空需求被发出去。 */
function TaskPanel({ card, onClose, onFill }: { card: TaskCardDef; onClose: () => void; onFill: (text: string) => void }) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const ready = card.fields.filter((f) => f.required !== false).every((f) => (draft[f.k] || "").trim());
  return (
    <div className="mt-2.5 rounded-xl border border-[var(--border)] bg-surface p-3.5">
      <div className="flex items-center justify-between gap-2">
        <strong className="text-[13px] text-neutral-800">补充任务信息</strong>
        <button type="button" onClick={onClose} aria-label="关闭补充信息" className="rounded p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700">
          <X className="size-3.5" />
        </button>
      </div>
      <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {card.fields.map((field) => (
          <label key={field.k} className="block">
            <span className="mb-1 block text-[11px] text-neutral-500">{field.label}</span>
            <input
              value={draft[field.k] || ""}
              onChange={(e) => setDraft((p) => ({ ...p, [field.k]: e.target.value }))}
              placeholder={field.ph}
              aria-required={field.required !== false}
              className="h-9 w-full rounded-lg border border-[var(--border)] bg-surface px-2.5 text-[13px] outline-none placeholder:text-neutral-400 focus:border-neutral-400"
            />
          </label>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-[11px] text-neutral-400">{card.hint}</span>
        <Button size="sm" variant="primary" disabled={!ready} onClick={() => onFill(taskPrompt(card, draft))}>
          填入任务
        </Button>
      </div>
    </div>
  );
}

const DEEP_ACK_KEY = "sohobot-deep-mode-ack";

/** 「配置公司档案」第一轮的占位文案，和 sohogpt 的 pending 消息同一句 */
const ONBOARD_HINT = "正在检查并整理公司档案…";

/** 首次开启深度模式的费用提醒。用户点「不再提示」后才不再弹。 */
function DeepModeDialog({ onCancel, onMuted, onConfirm }: { onCancel: () => void; onMuted: () => void; onConfirm: () => void }) {
  return (
    <Modal
      open
      onClose={onCancel}
      title="开启深度模式？"
      description="深度模式就是把「已启用的渠道」各跑一遍：地图、搜索引擎、官网、LinkedIn、WhatsApp、Facebook、海关数据等，最后合并去重成一张表，并单列每个渠道跑通没跑通。"
      footer={
        <>
          <Button size="sm" onClick={onCancel}>取消</Button>
          <Button size="sm" variant="secondary" onClick={onMuted}>我知道了，不再提示</Button>
          <Button size="sm" variant="primary" onClick={onConfirm}>开启深度模式</Button>
        </>
      }
    >
      <div className="rounded-xl border border-red-200 bg-red-50/70 p-3">
        <p className="text-[13px] font-medium text-red-800">消耗会明显更高</p>
        <p className="mt-1 text-[12.5px] leading-relaxed text-red-700">
          每个已启用的渠道都会真跑一次数据采集，模型与数据调用量随之增加；实际扣除以服务端积分账本为准，发送前不会预扣。本轮用不上的渠道（缺少官网地址、社媒账号等必填参数）会跳过，并在结果里写明缺什么，不会编造结果凑数。外部采集服务未配置时一个渠道都跑不了，只用企业资料。
        </p>
      </div>
    </Modal>
  );
}


/** 工具名 → 给用户看的一句话（工具细节不显示，0053） */
const STEP_STATUS: Record<string, string> = {
  list_leads: "正在查看你的客户库…",
  get_company: "正在读取公司资料…",
  list_channels: "正在规划找客户的渠道…",
  search_actors: "正在挑选数据来源…",
  fetch_actor_details: "正在挑选数据来源…",
  run_channel: "正在联网找公司…",
  call_actor: "正在联网找公司…",
  search_leads: "正在联网找公司…",
  get_actor_run: "正在整理找到的公司…",
  find_emails: "正在查公司的联系邮箱…",
  add_lead: "正在写入客户库…",
  save_draft: "正在保存开发信草稿…",
  save_company: "正在写入公司档案…",
  web_find_companies: "正在联网找公司并核实…",
};
function stepStatus(name: string) {
  return STEP_STATUS[name] ?? "正在处理…";
}

/** 工具参数里可能带数据源 id（含平台命名空间），展示时统一替换，不在界面出现供应商名称 */
const mask = (s: string) => s.replace(/\bapify\b/gi, "官方");

/** 消息时间只显示时:分（跨天的历史消息靠对话顺序区分），04 → 「04:15」这种两位数 */
function msgTime(value?: string) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** 复制：优先用 async 剪贴板；http 内网部署（非安全上下文）没有 navigator.clipboard，退回 execCommand */
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* 落到下面的兜底 */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** 消息下方那行小字：标签 · 时间 + 只带图标的复制按钮（参考图里按钮旁没有「复制」二字） */
function MsgMeta({ label, time, text, className }: { label: string; time?: string; text: string; className?: string }) {
  const t = msgTime(time);
  return (
    <div className={cx("flex items-center gap-1 text-[11.5px] leading-none text-[#9aa6ad]", className)}>
      <span className="tabular-nums">{t ? `${label} · ${t}` : label}</span>
      <CopyButton text={text} />
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label="复制这条消息"
      title={done ? "已复制" : "复制"}
      onClick={async () => {
        if (!(await copyText(text))) return;
        setDone(true);
        setTimeout(() => setDone(false), 1600);
      }}
      className="inline-flex size-6 items-center justify-center rounded-md text-[#9aa6ad] transition-colors hover:bg-black/[0.04] hover:text-[#526174] dark:hover:bg-white/10"
    >
      {done ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </button>
  );
}

/** 工具调用确认弹窗：展示工具名、参数、风险；倒计时结束服务端按拒绝处理 */
function ConfirmDialog({
  req,
  busy,
  onAnswer,
}: {
  req: ConfirmReq;
  busy: boolean;
  onAnswer: (approved: boolean) => void;
}) {
  const [left, setLeft] = useState(() => Math.max(0, Math.round((Date.parse(req.expiresAt) - Date.now()) / 1000)));
  useEffect(() => {
    const t = setInterval(() => setLeft(Math.max(0, Math.round((Date.parse(req.expiresAt) - Date.now()) / 1000))), 500);
    return () => clearInterval(t);
  }, [req.expiresAt]);

  let pretty = req.args;
  try {
    pretty = JSON.stringify(JSON.parse(req.args), null, 2);
  } catch {
    /* 非 JSON 原样展示 */
  }
  const paid = req.risk === "paid";

  return (
    <Modal
      open
      dismissible={false}
      onClose={() => onAnswer(false)}
      title={
        <span className="flex items-center gap-2">
          <Badge tone={paid ? "red" : "amber"}>{paid ? "产生费用" : "写入数据"}</Badge>
          AI 请求执行：{req.label}
        </span>
      }
      description={req.note}
      footer={
        <>
          <span className="mr-auto inline-flex items-center gap-1 text-xs text-neutral-500 tabular-nums">
            <Clock className="size-3.5" aria-hidden />
            {left > 0 ? `${left} 秒后未确认将自动拒绝` : "已超时，视为拒绝"}
          </span>
          <Button size="sm" disabled={busy || left === 0} onClick={() => onAnswer(false)}>
            拒绝
          </Button>
          <Button size="sm" variant={paid ? "destructive" : "primary"} loading={busy} disabled={left === 0} onClick={() => onAnswer(true)} autoFocus>
            允许执行
          </Button>
        </>
      }
    >
      <p className="text-[11px] text-neutral-400">
        工具 <span className="font-mono">{req.name}</span> · 参数
      </p>
      <pre className="mt-1 max-h-56 overflow-auto rounded-lg bg-neutral-50 p-3 font-mono text-xs leading-relaxed text-neutral-700">{mask(pretty)}</pre>
    </Modal>
  );
}
