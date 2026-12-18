"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AtSign, Building2, FileText, Globe, Inbox, KeyRound, Plus, PlugZap, Save, Send, Server, Sparkles, Trash2, Upload,
} from "lucide-react";
import { mailPreset } from "@/lib/mail-presets";
import { companyCompleteness } from "@/lib/company-completeness";
import { emptyCommercialPolicy, type CommercialPolicy } from "@/lib/commercial-policy";
import WarmupForm from "./WarmupForm";
import MailGuide from "./MailGuide";
import ProductCatalogField from "./ProductCatalogField";
import type { ProductFact } from "@/lib/product-catalog";
import IntakeModal, { type IntakeResponse } from "./IntakeModal";
import { readCache, writeCache } from "../components/client-cache";
import { useCurrentCompany } from "../components/company-context";
import { Badge, Button, Card, CardHeader, Field, Input, Notice, PageHeader, Select, Textarea, cx, toneOf } from "../components/ui";

/**
 * 公司档案。字段顺序、宽窄、标签、占位符照 SohoGPT 的公司档案表单来。
 *
 * 签名是「文本 + 图片」一个控件（对齐 sohogpt 的 signatureField）：客户收到的就是
 * 正文 → 签名文字 → 签名图片，拆成两块反而让人搞不清图片会不会跟着发出去。
 * 图片只提交 files 表的资源 id，字节留在资源库。
 */
type Company = {
  id: string; name: string; product: string; description: string;
  advantage: string; website: string; signature: string; signatureImageId: string; tone: string; whatsapp: string;
  foundedYear: number | null; mainCategories: string; senderName: string; senderTitle: string; senderEmail: string;
  industry: string; markets: string[]; certifications: string; profileSource: string;
  buyerPersonas: string[]; applications: string[]; differentiators: string;
  brandPositioning: string; deliveryCapabilities: string; contentExclusions: string; profileEvidence: string[];
  commercialPolicy: Partial<CommercialPolicy>;
  productCatalog: ProductFact[];
};
type Smtp = {
  id: string; name: string; email: string; host: string; port: number;
  user: string; secretEnv: string; companyIds: string[]; dailyLimit: number; configured?: boolean;
  skipWarmup?: boolean; overrideDailyLimit?: number;
  warmupDay?: number | null; effectiveLimit?: number;
  paused?: boolean; pauseReason?: string;
  /** 只在填写时存在，保存后清空；服务端永不返回 */
  secret?: string; alsoImap?: boolean;
};
type Imap = {
  id: string; name: string; email: string; host: string; port: number;
  user: string; secretEnv: string; companyIds: string[]; configured?: boolean; secret?: string;
};

const emptyCompany = (): Company => ({
  id: "", name: "", product: "", description: "", advantage: "", website: "", signature: "", signatureImageId: "", tone: "", whatsapp: "",
  foundedYear: null, mainCategories: "", senderName: "", senderTitle: "", senderEmail: "",
  industry: "", markets: [], certifications: "", profileSource: "",
  buyerPersonas: [], applications: [], differentiators: "",
  brandPositioning: "", deliveryCapabilities: "", contentExclusions: "", profileEvidence: [],
  commercialPolicy: emptyCommercialPolicy(),
  productCatalog: [],
});
const emptySmtp = (): Smtp => ({ id: "", name: "", email: "", host: "", port: 465, user: "", secretEnv: "", companyIds: [], dailyLimit: 50, secret: "", alsoImap: true });
const emptyImap = (): Imap => ({ id: "", name: "", email: "", host: "", port: 993, user: "", secretEnv: "", companyIds: [], secret: "" });

/** 旧缓存 / 老数据可能缺字段，补齐后再进组件，免得 `.join` 之类炸掉 */
const asCompany = (row: Partial<Company>): Company => ({ ...emptyCompany(), ...row });

type SettingsCache = { companies: Company[]; smtp: Smtp[]; imap: Imap[] };

/** 列表型字段在页面上是文本框：进入时一行一条，出去时按行/逗号切回数组 */
const lines = (value: string) => value.split("\n");
const picked = (value: string) => value.split(/[、,，;；]+/);

const SIGN_TYPES = ["image/png", "image/jpeg", "image/webp"];
const SIGN_MAX = 1024 * 1024;

/** 邮件签名：一个文本域 + 一张签名图，图的移除按钮就在图边上（跟 sohogpt 一致） */
function SignatureField({ value, onChange }: { value: Company; onChange: (patch: Partial<Company>) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const upload = async (file: File | null | undefined) => {
    if (!file) return;
    if (!SIGN_TYPES.includes(file.type)) {
      setError("签名图片只支持 PNG / JPG / WEBP。");
      return;
    }
    if (file.size > SIGN_MAX) {
      setError("签名图片不能超过 1 MB，压缩一下再传。");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch("/api/files", { method: "POST", body: form });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || "图片上传失败。");
        return;
      }
      onChange({ signatureImageId: String(data.id || "") });
    } catch {
      setError("图片上传失败，检查一下网络。");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  return (
    <div className="sm:col-span-2">
      <span className="mb-1.5 block text-xs font-medium text-neutral-700">邮件签名（文本 + 图片）</span>
      <div className="rounded-xl border border-[var(--border)] bg-white p-2.5">
        <Textarea
          rows={4}
          value={value.signature}
          onChange={(e) => onChange({ signature: e.target.value })}
          placeholder={"Best regards,\nSales Team\nyou@client023.test"}
        />
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={(e) => upload(e.target.files?.[0])}
        />
        {value.signatureImageId && (
          <figure className="mt-2.5 rounded-lg border border-[var(--border)] bg-[#fbfaf7] p-2">
            {/* 走 /api/files/[id] 直接读库里的原图，不经过 next/image 的尺寸推断 */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`/api/files/${value.signatureImageId}`} alt="签名图片" className="max-h-24 w-auto rounded" />
            <figcaption className="mt-1.5 flex items-center gap-2 text-[11px] text-neutral-500">
              <span>签名图片 · 会排在签名文字后面</span>
              <button type="button" onClick={() => onChange({ signatureImageId: "" })} className="text-red-600 hover:underline">
                移除
              </button>
            </figcaption>
          </figure>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button size="xs" icon={<Upload className="size-3.5" />} onClick={() => input.current?.click()} disabled={busy}>
            {busy ? "上传中…" : value.signatureImageId ? "替换签名图片" : "插入签名图片"}
          </Button>
          <span className="text-[11px] text-neutral-500">PNG / JPG / WEBP，≤ 1 MB；只有文字也照样能发信。</span>
        </div>
        {error && <p className="mt-1.5 text-[11px] text-red-600">{error}</p>}
      </div>
    </div>
  );
}

function CompanyFields({ value, onChange }: { value: Company; onChange: (patch: Partial<Company>) => void }) {
  return (
    <div className="grid gap-4 p-4 sm:grid-cols-2">
      <Field label="公司名称 *">
        <Input value={value.name} maxLength={160} onChange={(e) => onChange({ name: e.target.value })} placeholder="公司名称" />
      </Field>
      <Field label="网址">
        <Input icon={<Globe />} value={value.website} onChange={(e) => onChange({ website: e.target.value })} placeholder="https://..." />
      </Field>
      <Field label="所属行业">
        <Input value={value.industry} onChange={(e) => onChange({ industry: e.target.value })} placeholder="例如：宠物用品" />
      </Field>
      <Field label="目标市场">
        <Input value={value.markets.join("、")} onChange={(e) => onChange({ markets: picked(e.target.value) })} placeholder="例如：美国、英国、德国" />
      </Field>
      <Field label="公司介绍" className="sm:col-span-2">
        <Textarea rows={3} value={value.description} onChange={(e) => onChange({ description: e.target.value })} placeholder="简要介绍…" />
      </Field>
      <Field label="产品信息" className="sm:col-span-2">
        <Textarea rows={3} value={value.product} onChange={(e) => onChange({ product: e.target.value })} placeholder="主要产品线，每行一个" />
      </Field>
      <Field label="核心优势">
        <Input value={value.advantage} onChange={(e) => onChange({ advantage: e.target.value })} placeholder="核心优势…" />
      </Field>
      <Field label="资质认证">
        <Input value={value.certifications} onChange={(e) => onChange({ certifications: e.target.value })} placeholder="ISO9001、CE…" />
      </Field>
      <Field label="信息来源 / 优势证据" className="sm:col-span-2">
        <Input value={value.profileSource} onChange={(e) => onChange({ profileSource: e.target.value })} placeholder="官网页面或资料名称，用于核实档案内容" />
      </Field>
      <Field label="理想客户画像" className="sm:col-span-2">
        <Textarea rows={3} value={value.buyerPersonas.join("\n")} onChange={(e) => onChange({ buyerPersonas: lines(e.target.value) })} placeholder="每行一种客户类型，例如：美国宠物用品进口商" />
      </Field>
      <Field label="产品应用场景" className="sm:col-span-2">
        <Textarea rows={3} value={value.applications.join("\n")} onChange={(e) => onChange({ applications: lines(e.target.value) })} placeholder="每行一个应用场景" />
      </Field>
      <Field label="差异化卖点" hint="只填可核实、能对客户讲的差异点" className="sm:col-span-2">
        <Textarea rows={3} value={value.differentiators} onChange={(e) => onChange({ differentiators: e.target.value })} placeholder="只填写可核实、可用于客户沟通的差异点" />
      </Field>
      <Field label="写信口吻" hint="只影响措辞和称呼；产品、卖点和结尾请求由客户经营信息与任务范围决定。口吻偏好不当作事实。" className="sm:col-span-2">
        <Textarea rows={2} value={value.tone} onChange={(e) => onChange({ tone: e.target.value })} placeholder="例如：克制的工程师口吻，不用形容词；不寒暄，直接给结论" />
      </Field>
      <Field label="品牌定位">
        <Input value={value.brandPositioning} onChange={(e) => onChange({ brandPositioning: e.target.value })} placeholder="面向谁，解决什么问题" />
      </Field>
      <Field label="交付能力">
        <Input value={value.deliveryCapabilities} onChange={(e) => onChange({ deliveryCapabilities: e.target.value })} placeholder="仅填写已核实的产能、MOQ或交期" />
      </Field>
      <Field label="禁止使用 / 待核实表述" hint="写开发信时绝对不能声称的内容" className="sm:col-span-2">
        <Textarea rows={2} value={value.contentExclusions} onChange={(e) => onChange({ contentExclusions: e.target.value })} placeholder="例如：未经确认不得声称某项认证或客户案例" />
      </Field>
      <Field label="逐字段证据" className="sm:col-span-2">
        <Textarea rows={3} value={value.profileEvidence.join("\n")} onChange={(e) => onChange({ profileEvidence: lines(e.target.value) })} placeholder="每行一条：字段｜网页或文件｜原文摘录" />
      </Field>
      <div className="sm:col-span-2 rounded-xl border border-[var(--border)] p-3">
        <p className="text-sm font-medium">商业承诺</p>
        <p className="mt-1 text-xs text-neutral-500">禁止项适用于首封、跟进和回复，人工确认也不能绕过。未设置不代表已授权承诺。</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label="企业身份">
            <Select value={value.commercialPolicy.sellerRole ?? "unspecified"} onChange={e => onChange({ commercialPolicy: { ...value.commercialPolicy, sellerRole: e.target.value as CommercialPolicy["sellerRole"] } })}>
              <option value="unspecified">未设置</option><option value="platform">B2B 平台</option><option value="trading_company">贸易商</option><option value="manufacturer">制造商</option>
            </Select>
          </Field>
          {([["freeSamples", "免费样品"], ["freeShipping", "免运费"], ["sampleCredit", "样品费抵扣或退还"], ["discounts", "特殊折扣"], ["exclusivity", "独家权利"]] as const).map(([key, label]) => (
            <Field key={key} label={label}>
              <Select value={value.commercialPolicy[key] ?? "unspecified"} onChange={e => onChange({ commercialPolicy: { ...value.commercialPolicy, [key]: e.target.value } })}>
                <option value="unspecified">未设置</option><option value="forbid">禁止承诺</option>
              </Select>
            </Field>
          ))}
        </div>
      </div>
      <SignatureField value={value} onChange={onChange} />
      <ProductCatalogField value={value.productCatalog} companyName={value.name} currentPolicy={value.commercialPolicy} onChange={productCatalog => onChange({ productCatalog })} onPolicyChange={commercialPolicy => onChange({ commercialPolicy })} />
    </div>
  );
}

function CompanyCard({
  index, value, isCurrent, canDelete, onSave, onDelete, onCancel,
}: {
  index: number; value: Company; isCurrent: boolean; canDelete: boolean;
  onSave: (company: Company) => Promise<boolean>; onDelete?: () => void; onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<Company>(value);
  const [busy, setBusy] = useState(false);
  const isNew = !value.id;

  return (
    <Card>
      <div className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-2.5">
        <p className="text-[13px] font-semibold text-neutral-900">{isNew ? "新公司" : `公司 #${index + 1}`}</p>
        {isCurrent && <Badge tone="green">当前公司</Badge>}
        <span className="ml-auto flex items-center gap-2">
          {isNew && onCancel && <Button size="xs" variant="ghost" onClick={onCancel}>取消</Button>}
          <Button
            size="xs"
            variant="primary"
            icon={<Save className="size-3.5" />}
            disabled={busy}
            onClick={async () => { setBusy(true); await onSave(draft).finally(() => setBusy(false)); }}
          >
            {isNew ? "保存公司" : "保存"}
          </Button>
          {canDelete && onDelete && (
            <Button size="xs" variant="ghost" className="text-red-600 hover:bg-red-50" icon={<Trash2 className="size-3.5" />} onClick={onDelete}>
              删除
            </Button>
          )}
        </span>
      </div>
      <CompanyFields value={draft} onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))} />
    </Card>
  );
}

/* ── 邮箱账号卡 ──────────────────────────────────────────────────────────────
 * 对齐 sohogpt 的 mailbox-config-form：一个账号一张卡，卡片底下是「添加账号」。
 * 以前这里是「一张共享表单 + 下面一个列表」，加了第二个账号就得先点编辑才知道
 * 现在是改谁；卡片的写法让每个账号的服务器、授权码、绑定公司都长在它自己身上。
 */
type MailNote = { tone: "ok" | "bad"; text: string } | null;

function MailCardFrame({
  title, badge, note, canDelete, onDelete, onCancel, children, actions,
}: {
  title: ReactNode; badge?: ReactNode; note?: ReactNode; canDelete: boolean;
  onDelete?: () => void; onCancel?: () => void; children: ReactNode; actions: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-[var(--border)] bg-white">
      <div className="flex items-center gap-2 border-b border-[var(--border)] px-3.5 py-2">
        <p className="text-[13px] font-semibold text-neutral-900">{title}</p>
        {badge}
        <span className="ml-auto flex items-center gap-1.5">
          {onCancel && <Button size="xs" variant="ghost" onClick={onCancel}>取消</Button>}
          {canDelete && onDelete && (
            <Button size="xs" variant="ghost" className="text-red-600 hover:bg-red-50" icon={<Trash2 className="size-3.5" />} onClick={onDelete}>
              删除
            </Button>
          )}
        </span>
      </div>
      <div className="grid gap-3 p-3.5 sm:grid-cols-2">{children}</div>
      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-3.5 py-2.5">{actions}</div>
      {note}
    </div>
  );
}

/**
 * 绑定公司（可多选）。
 *
 * 对齐 sohogpt 的 `.company-choice-list`：不是一排裸复选框，而是一个个带边框的小胶囊
 * （勾选框 + 楼宇图标 + 公司名）。裸复选框在多公司账号下会挤成一团、也看不出点的是哪家。
 */
function CompanyChoices({ companies, value, onChange }: { companies: Company[]; value: string[]; onChange: (next: string[]) => void }) {
  if (companies.length === 0) return <span className="text-xs text-neutral-400">先在「公司管理」里添加公司</span>;
  return (
    <div className="flex flex-wrap gap-[7px] pt-0.5">
      {companies.map((co) => {
        const checked = value.includes(co.id);
        return (
          <label
            key={co.id}
            className={cx(
              "inline-flex w-max max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-[7px] text-[11px] transition-colors",
              checked
                ? "border-[#bfdccd] bg-[#f2faf6] text-[#2f7a59]"
                : "border-[#dfe5e1] bg-[#fafcfb] text-[#4e6058] hover:border-[#cbd6d0]",
            )}
          >
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => onChange(e.target.checked ? [...value, co.id] : value.filter((x) => x !== co.id))}
              className="size-3.5 shrink-0 accent-[#0f5c46]"
            />
            <Building2 className="size-3.5 shrink-0 text-[#7d8f86]" aria-hidden />
            <span className="truncate">{co.name || "未命名公司"}</span>
          </label>
        );
      })}
    </div>
  );
}

function SmtpCard({
  index, box, companies, onSave, onPause, onDelete, onCancel,
}: {
  index: number; box: Smtp; companies: Company[];
  onSave: (next: Smtp) => Promise<boolean>; onPause?: () => Promise<unknown>; onDelete?: () => void; onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<Smtp>(box);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [to, setTo] = useState(box.email);
  const [note, setNote] = useState<MailNote>(null);
  const isNew = !box.id;
  const preset = mailPreset(draft.email);
  const hasSecret = Boolean(draft.id && draft.configured);

  const sendTest = async () => {
    setBusy(true);
    setNote({ tone: "ok", text: "正在连服务器发测试邮件…" });
    const r = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "smtp.test", id: draft.id, to }),
    });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    setNote(
      r.ok
        ? d.redirected
          ? { tone: "ok", text: `服务器处于 redirect 模式，测试邮件实际发给了 ${d.to}。去那个信箱确认。` }
          : { tone: "ok", text: `测试邮件已发到 ${d.to}，去收件箱（含垃圾箱）看一眼，收到就说明授权码和 SMTP 都对。` }
        : { tone: "bad", text: d.error || "测试邮件没发出去" },
    );
  };

  return (
    <MailCardFrame
      title={`发件 #${index + 1}`}
      badge={
        <span className="flex items-center gap-1.5">
          {box.paused && <Badge tone="red" dot>已停用</Badge>}
          <Badge tone={hasSecret ? "green" : "amber"} dot>{hasSecret ? "已配置授权码" : "缺授权码"}</Badge>
        </span>
      }
      canDelete={Boolean(box.id)}
      onDelete={onDelete}
      onCancel={isNew ? onCancel : undefined}
      actions={
        <>
          <Button
            variant="primary"
            icon={<Save className="size-4" />}
            disabled={busy}
            onClick={async () => { setBusy(true); await onSave(draft).finally(() => setBusy(false)); }}
          >
            保存发信邮箱
          </Button>
          <Button
            icon={<Send className="size-4" />}
            disabled={busy || !box.id}
            title={box.id ? "用这个账号给自己发一封测试邮件" : "先保存，再发测试邮件"}
            onClick={() => { setNote(null); setTesting((v) => !v); }}
          >
            发送测试邮件
          </Button>
          {box.id && onPause && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => { setBusy(true); void onPause().finally(() => setBusy(false)); }}>
              {box.paused ? "恢复这个账号" : "暂停这个账号"}
            </Button>
          )}
        </>
      }
      note={
        <>
          {testing && (
            <div className="flex flex-wrap items-end gap-2 border-t border-[var(--border)] bg-[#fbfaf7] px-3.5 py-2.5">
              <Field label="收件人" className="min-w-56 flex-1">
                <Input value={to} onChange={(e) => setTo(e.target.value)} placeholder={box.email || "you@client023.test"} />
              </Field>
              <Button size="sm" variant="primary" disabled={busy} onClick={sendTest}>发送</Button>
            </div>
          )}
          {note && (
            <p className={cx("mx-3.5 mb-2.5 rounded-lg px-2.5 py-1.5 text-[12px] leading-relaxed", note.tone === "ok" ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-700")}>
              {note.text}
            </p>
          )}
          {box.paused && box.pauseReason && (
            <p className="mx-3.5 mb-2.5 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800">停用原因：{box.pauseReason}</p>
          )}
          {box.effectiveLimit != null && box.warmupDay ? (
            <p className="mx-3.5 mb-2.5 text-[11px] text-neutral-500">
              预热第 {box.warmupDay}/14 天，按预热曲线今天实际最多发 {box.effectiveLimit} 封（设置值 {box.dailyLimit}）。
            </p>
          ) : box.effectiveLimit != null && !box.skipWarmup && box.effectiveLimit < box.dailyLimit ? (
            <p className="mx-3.5 mb-2.5 text-[11px] text-neutral-500">
              已过预热期，稳定期每天最多发 {box.effectiveLimit} 封；设置值 {box.dailyLimit} 不会突破这个上限。
            </p>
          ) : null}
        </>
      }
    >
      <Field label="备注名称">
        <Input value={draft.name} maxLength={80} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder={`邮箱 ${index + 1}`} />
      </Field>
      <Field label="发件邮箱" hint={preset ? `${preset.label}：服务器已自动填好` : undefined}>
        <Input
          type="email"
          icon={<AtSign />}
          value={draft.email}
          onChange={(e) => {
            const email = e.target.value;
            const pre = mailPreset(email);
            const follow = !draft.user || draft.user === draft.email;
            setDraft({ ...draft, email, user: follow ? email : draft.user, ...(pre ? { host: pre.smtpHost, port: pre.smtpPort } : {}) });
          }}
          placeholder="you@client023.test"
        />
      </Field>
      <Field label="SMTP 服务器">
        <Input icon={<Server />} value={draft.host} onChange={(e) => setDraft({ ...draft, host: e.target.value })} placeholder="smtp.client023.test" />
      </Field>
      <Field label="端口">
        <Select value={draft.port} onChange={(e) => setDraft({ ...draft, port: Number(e.target.value) })}>
          <option value={465}>465 / SSL</option>
          <option value={587}>587 / STARTTLS</option>
        </Select>
      </Field>
      <Field label="登录账号">
        <Input value={draft.user} onChange={(e) => setDraft({ ...draft, user: e.target.value })} placeholder="一般与发件邮箱相同" />
      </Field>
      <Field label="每日上限">
        <Input type="number" min={1} max={500} className="tabular-nums" value={draft.dailyLimit} onChange={(e) => setDraft({ ...draft, dailyLimit: Number(e.target.value) })} />
      </Field>
      <Field label="密码 / 授权码" hint={preset ? `获取方式：${preset.help}` : "在邮箱网页版开启 SMTP 后生成，不是登录密码"} className="sm:col-span-2">
        <Input
          type="password"
          icon={<KeyRound />}
          value={draft.secret ?? ""}
          onChange={(e) => setDraft({ ...draft, secret: e.target.value })}
          placeholder={hasSecret ? "已保存，留空表示不修改" : "邮箱后台生成的授权码"}
          autoComplete="new-password"
        />
      </Field>
      {/* 不用 Field：Field 本身就是 <label>，里面再放 <label> 的胶囊会把点击行为搞乱 */}
      <div className="sm:col-span-2">
        <span className="mb-1.5 block text-xs font-medium text-neutral-700">绑定公司（可多选）</span>
        <CompanyChoices companies={companies} value={draft.companyIds} onChange={(companyIds) => setDraft({ ...draft, companyIds })} />
        <span className="mt-1 block text-xs text-neutral-500">托管任务按公司挑邮箱池；用这个邮箱写信时用相应公司的资料</span>
      </div>
      <label className="flex items-center gap-2 text-[13px] text-neutral-700 sm:col-span-2">
        <input type="checkbox" checked={Boolean(draft.alsoImap)} onChange={(e) => setDraft({ ...draft, alsoImap: e.target.checked })} />
        同时用这个邮箱收信（同步客户回信和退信，推荐勾选）
      </label>
    </MailCardFrame>
  );
}

function ImapCard({
  index, box, companies, onSave, onDelete, onCancel,
}: {
  index: number; box: Imap; companies: Company[];
  onSave: (next: Imap) => Promise<boolean>; onDelete?: () => void; onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<Imap>(box);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<MailNote>(null);
  const isNew = !box.id;
  const preset = mailPreset(draft.email);
  const hasSecret = Boolean(draft.id && draft.configured);

  const verifyConnection = async () => {
    setBusy(true);
    setNote({ tone: "ok", text: "正在登录 IMAP 并打开收件箱…" });
    const r = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "imap.verify", id: draft.id }),
    });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    setNote(
      r.ok
        ? { tone: "ok", text: `连接成功：${d.email || draft.email} 的收件箱里有 ${d.messages ?? 0} 封信，授权码可用。` }
        : { tone: "bad", text: d.error || "收件连接验证失败" },
    );
  };

  return (
    <MailCardFrame
      title={`收件 #${index + 1}`}
      badge={<Badge tone={hasSecret ? "green" : "amber"} dot>{hasSecret ? "已配置授权码" : "缺授权码"}</Badge>}
      canDelete={Boolean(box.id)}
      onDelete={onDelete}
      onCancel={isNew ? onCancel : undefined}
      actions={
        <>
          <Button
            variant="primary"
            icon={<Save className="size-4" />}
            disabled={busy}
            onClick={async () => { setBusy(true); await onSave(draft).finally(() => setBusy(false)); }}
          >
            保存收件配置
          </Button>
          <Button
            icon={<PlugZap className="size-4" />}
            disabled={busy || !box.id}
            title={box.id ? "真实登录 IMAP 服务器并打开收件箱" : "先保存，再验证连接"}
            onClick={verifyConnection}
          >
            验证收件连接
          </Button>
        </>
      }
      note={
        note ? (
          <p className={cx("mx-3.5 mb-2.5 rounded-lg px-2.5 py-1.5 text-[12px] leading-relaxed", note.tone === "ok" ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-700")}>
            {note.text}
          </p>
        ) : null
      }
    >
      <Field label="备注名称">
        <Input value={draft.name} maxLength={80} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder={`邮箱 ${index + 1} 收件`} />
      </Field>
      <Field label="收件邮箱 / 登录账号" hint={preset ? `${preset.label}：服务器已自动填好` : undefined}>
        <Input
          type="email"
          icon={<AtSign />}
          value={draft.email}
          onChange={(e) => {
            const email = e.target.value;
            const pre = mailPreset(email);
            const follow = !draft.user || draft.user === draft.email;
            setDraft({ ...draft, email, user: follow ? email : draft.user, ...(pre ? { host: pre.imapHost } : {}) });
          }}
          placeholder="you@client023.test"
        />
      </Field>
      <Field label="IMAP 服务器">
        <Input icon={<Server />} value={draft.host} onChange={(e) => setDraft({ ...draft, host: e.target.value })} placeholder="imap.client023.test" />
      </Field>
      <Field label="端口">
        <Input value={draft.port} readOnly disabled />
      </Field>
      <Field label="密码 / 授权码" hint="一般和发件邮箱是同一个授权码" className="sm:col-span-2">
        <Input
          type="password"
          icon={<KeyRound />}
          value={draft.secret ?? ""}
          onChange={(e) => setDraft({ ...draft, secret: e.target.value })}
          placeholder={hasSecret ? "已保存，留空表示不修改" : "邮箱后台生成的授权码"}
          autoComplete="new-password"
        />
      </Field>
      <div className="sm:col-span-2">
        <span className="mb-1.5 block text-xs font-medium text-neutral-700">绑定公司（可多选）</span>
        <CompanyChoices companies={companies} value={draft.companyIds} onChange={(companyIds) => setDraft({ ...draft, companyIds })} />
        <span className="mt-1 block text-xs text-neutral-500">收到来信时按这里决定归哪家公司，留空则按发件邮箱的绑定兜底</span>
      </div>
    </MailCardFrame>
  );
}

function SettingsInner() {  const cached = readCache<SettingsCache>("settings");
  const { currentCompanyId, refreshCompanies } = useCurrentCompany();
  const [companies, setCompanies] = useState<Company[]>(() => (cached?.companies ?? []).map(asCompany));
  const [smtp, setSmtp] = useState<Smtp[]>(cached?.smtp ?? []);
  const [imap, setImap] = useState<Imap[]>(cached?.imap ?? []);
  const [canManageWarmup, setCanManageWarmup] = useState(false);
  const [msg, setMsg] = useState("");
  /** 页内页签：公司档案（默认）/ 邮箱配置。跟 SohoGPT 一样把两块分开，地址不变。 */
  const [tab, setTab] = useState<"company" | "mail">("company");
  /** 点「添加公司」后先渲染一张空白卡，保存成功才进列表 */
  const [adding, setAdding] = useState(false);
  /** 添加邮箱账号：同样是先渲染一张空白卡（对齐 sohogpt 的「添加发件/收件账号」） */
  const [addingSmtp, setAddingSmtp] = useState(false);
  const [addingImap, setAddingImap] = useState(false);
  /** 每次从服务端拿到新数据就 +1，用来重挂载公司卡（否则卡片里还是保存前的草稿） */
  const [rev, setRev] = useState(0);
  const [intakeOpen, setIntakeOpen] = useState(false);

  async function load() {
    const r = await fetch("/api/settings", { cache: "no-store" });
    const d = await r.json();
    setCanManageWarmup(d.canManageWarmup === true);
    const nextCompanies: Company[] = (d.companies ?? []).map(asCompany);
    const nextSmtp: Smtp[] = d.smtpAccounts ?? [];
    const nextImap: Imap[] = d.imapAccounts ?? [];
    setCompanies(nextCompanies);
    setSmtp(nextSmtp);
    setImap(nextImap);
    setRev((n) => n + 1);
    writeCache("settings", { companies: nextCompanies, smtp: nextSmtp, imap: nextImap });
  }
  useEffect(() => { load(); }, []);

  async function post(body: unknown) {
    const r = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const d = await r.json();
    if (!r.ok) { setMsg(d.error || "保存失败"); return null; }
    setMsg("已保存");
    await load();
    // 侧栏的公司选择器读的是同一个接口，存完顺手刷一下，免得名字改了侧栏还是旧的
    void refreshCompanies();
    return d;
  }

  const saveSmtp = async (next: Smtp) => {
    const d = await post({ action: "smtp.save", ...next, id: next.id || undefined });
    if (d && !next.id) setAddingSmtp(false);
    return Boolean(d);
  };

  const saveImap = async (next: Imap) => {
    const d = await post({ action: "imap.save", ...next, id: next.id || undefined });
    if (d && !next.id) setAddingImap(false);
    return Boolean(d);
  };

  /** 添加账号的入口：虚线横条，点一下就地长出一张空白卡（样式对齐 sohogpt 的 .settings-add） */
  const addButton = (label: string, onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-[#cbd6d0] bg-white text-[12px] text-[#65766e] transition-colors hover:border-[#77aa93] hover:bg-[#f6fbf8] hover:text-[#2f7a59]"
    >
      <Plus className="size-3.5" aria-hidden /> {label}
    </button>
  );

  /** 就绪度看「当前公司」（侧栏选中的那家），侧栏还没选就退到第一家；口径全在 lib/company-completeness.ts */
  const watching = companies.find((x) => x.id === currentCompanyId) ?? companies[0] ?? null;
  const readiness = companyCompleteness(watching);
  /** 邮箱数按地址去重：同一个邮箱既发信又收信只算一个 */
  const mailboxCount = new Set([...smtp.map((x) => x.email), ...imap.map((x) => x.email)].map((x) => x.trim().toLowerCase()).filter(Boolean)).size;

  const tabButton = (id: "company" | "mail", label: string, count: number) => {
    const active = tab === id;
    return (
      <button
        key={id}
        type="button"
        role="tab"
        aria-selected={active}
        onClick={() => setTab(id)}
        className={cx(
          "relative -mb-px flex items-center gap-1.5 pb-2.5 text-[13px] transition-colors",
          active ? "font-semibold text-[#0f5c46]" : "text-[#667780] hover:text-[#182331]",
        )}
      >
        {label}
        <span className={cx("rounded px-1 text-[11px] leading-4 tabular-nums", active ? "bg-[#e4f0eb] text-[#0f5c46]" : "bg-[#f0f0ec] text-[#8a97a6]")}>{count}</span>
        {active && <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-[#0f5c46]" aria-hidden />}
      </button>
    );
  };

  const saveCompany = async (company: Company) => {
    const d = await post({
      action: "company.save",
      ...company,
      // 新建时不要传空 id，否则接口会当成「改一个 id 为空的公司」
      id: company.id || undefined,
    });
    if (d && !company.id) setAdding(false);
    return Boolean(d);
  };

  const intakeDone = async (result: IntakeResponse) => {
    setIntakeOpen(false);
    const head = result.mode === "create" ? `已按资料新建「${result.name}」` : `已填入当前公司「${result.name}」`;
    const tail = result.filled.length ? `：补全 ${result.filled.length} 项（${result.filled.slice(0, 6).join("、")}${result.filled.length > 6 ? "…" : ""}）` : "：没有空白字段可填";
    const skipped = result.skipped.length ? `，${result.skipped.length} 项已有内容未覆盖` : "";
    // 官网遍历与扫描件识别的结果要跟着一起说，否则用户不知道档案里为什么多了几项
    const site = result.site ? (result.site.ok ? `，顺带遍历官网 ${result.site.pages} 页` : `，${result.site.note}`) : "";
    const note = result.note ? `（${result.note}）` : "";
    setMsg(`${head}${tail}${skipped}${site}${note}`);
    await load();
    void refreshCompanies();
  };

  return (
    <main className="mx-auto max-w-6xl space-y-5 p-6">
      <PageHeader title="公司管理" description="AI写开发信/项目对话/客户背调/客户搜索/市场调查等场景会自动读取这里的公司资料" />
      {msg && <Notice tone={toneOf(msg)} onClose={() => setMsg("")}>{msg}</Notice>}

      <div role="tablist" aria-label="公司管理视图" className="flex items-center gap-7 border-b border-[var(--border)]">
        {tabButton("company", "公司管理", companies.length)}
        {tabButton("mail", "邮箱配置", mailboxCount)}
      </div>

      {tab === "company" ? (
        <>
          <div className="flex items-start gap-2 rounded-xl border border-[#e6eaf0] bg-[#f8fafc] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[#5b6775]">
            <FileText className="mt-px size-3.5 shrink-0 text-[#8d99a8]" aria-hidden />
            <span>支持配置多个公司。AI 编写开发信时会根据绑定的邮箱选择对应公司信息。</span>
          </div>

          <Card className="px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <p className="text-[13px] font-semibold text-neutral-900">公司档案就绪度 {readiness.percent}%</p>
              <p className="text-[11px] text-neutral-500">{readiness.note}</p>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#eceae4]" aria-label={`公司档案就绪度 ${readiness.percent}%`}>
              <div className="h-full rounded-full bg-emerald-600 transition-[width] duration-500 ease-out" style={{ width: `${readiness.percent}%` }} />
            </div>
          </Card>

          {/* 导入资料的入口就贴在就绪度下面：看到百分比不够，下一步就是「补资料」 */}
          <button
            type="button"
            onClick={() => setIntakeOpen(true)}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-[#cfe3da] bg-[#f1f7f4] py-2.5 text-[13px] font-medium text-[#0f5c46] transition-colors hover:border-[#0f5c46] hover:bg-[#e8f2ed]"
          >
            <Sparkles className="size-4" aria-hidden />
            填入 / 导入公司资料自动填写
          </button>

          <div className="space-y-3">
            {companies.map((company, index) => (
              <CompanyCard
                key={`${company.id}:${rev}`}
                index={index}
                value={company}
                isCurrent={company.id === currentCompanyId}
                canDelete={companies.length > 1}
                onSave={saveCompany}
                onDelete={() => { if (confirm(`确定删除「${company.name || "这家公司"}」？`)) void post({ action: "company.delete", id: company.id }); }}
              />
            ))}

            {adding ? (
              <CompanyCard
                key="new"
                index={companies.length}
                value={emptyCompany()}
                isCurrent={false}
                canDelete={false}
                onSave={saveCompany}
                onCancel={() => setAdding(false)}
              />
            ) : (
              <button
                type="button"
                onClick={() => setAdding(true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-[#d6d3ca] bg-[#fbfaf7] py-2.5 text-[13px] text-[#667780] transition-colors hover:border-[#0f5c46] hover:text-[#0f5c46]"
              >
                <Plus className="size-4" aria-hidden /> 添加公司
              </button>
            )}
          </div>

        </>
      ) : (
        <>
          <MailGuide />

          {/* 发件（SMTP）账号：一个账号一张卡，卡片下方是添加入口 */}
          <Card>
            {canManageWarmup && smtp.map(box => <WarmupForm key={`${box.id}:${box.skipWarmup}:${box.overrideDailyLimit}`} box={box} onSave={post} />)}
            <CardHeader icon={<Send />} title="发件（SMTP）账号" description="可添加多个发件账号，分别绑定公司与每日上限。授权码加密保存，页面上不会再显示。" />
            <div className="space-y-3 p-4">
              {smtp.map((box, index) => (
                <SmtpCard
                  key={`${box.id}:${rev}`}
                  index={index}
                  box={{ ...box, secret: "" }}
                  companies={companies}
                  onSave={saveSmtp}
                  onPause={() => post({ action: "smtp.pause", id: box.id, paused: !box.paused })}
                  onDelete={() => { if (confirm(`确定删除发件账号「${box.email}」？`)) void post({ action: "smtp.delete", id: box.id }); }}
                />
              ))}
              {addingSmtp ? (
                <SmtpCard key="new-smtp" index={smtp.length} box={emptySmtp()} companies={companies} onSave={saveSmtp} onCancel={() => setAddingSmtp(false)} />
              ) : (
                addButton("添加发件（SMTP）账号", () => setAddingSmtp(true))
              )}
            </div>
          </Card>

          <div className="flex items-start gap-2 rounded-xl border border-[#dce8f5] bg-[#f4f8fd] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[#5b6775]">
            <Inbox className="mt-px size-3.5 shrink-0 text-[#8d99a8]" aria-hidden />
            <span>
              <b className="font-semibold text-[#3f4c5a]">收件（IMAP）：</b>配置与发件分开保存。保存授权码后可点「验证收件连接」真实登录服务器并读取收件箱——托管模式的启动前检查会用这次验证的结果。
            </span>
          </div>

          {/* 收件（IMAP）账号 */}
          <Card>
            <CardHeader icon={<Inbox />} title="收件（IMAP）账号" description="发件账号勾选「同时用这个邮箱收信」会自动出现在这里，也可以单独添加。" />
            <div className="space-y-3 p-4">
              {imap.map((box, index) => (
                <ImapCard
                  key={`${box.id}:${rev}`}
                  index={index}
                  box={{ ...box, secret: "" }}
                  companies={companies}
                  onSave={saveImap}
                  onDelete={() => { if (confirm(`确定删除收件账号「${box.email}」？`)) void post({ action: "imap.delete", id: box.id }); }}
                />
              ))}
              {addingImap ? (
                <ImapCard key="new-imap" index={imap.length} box={emptyImap()} companies={companies} onSave={saveImap} onCancel={() => setAddingImap(false)} />
              ) : (
                addButton("添加收件（IMAP）账号", () => setAddingImap(true))
              )}
            </div>
          </Card>
        </>
      )}

      <IntakeModal open={intakeOpen} onClose={() => setIntakeOpen(false)} companyId={currentCompanyId} onDone={intakeDone} />
    </main>
  );
}


export default function SettingsPage() {
  return <SettingsInner />;
}
