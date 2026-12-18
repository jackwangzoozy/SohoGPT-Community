import type { EmailContactView } from "@/lib/email-contact-review";

type ResearchStage = "no_official_site" | "awaiting_official_evidence" | "category_observed" | "listing_observed";
export type LeadEvidenceView = {
  autoContact: boolean; demofeedBrand: boolean; buyerUrl: string; buyerExcerpt: string; buyerCapturedAt: string;
  sku: string; catalogPage: number | null; productUrl: string; productVerified: boolean; evidenceReady: boolean;
  buyerResearch: { stage: ResearchStage; categories: string[]; categoryUrls: string[]; listingCount: number;
    retailBand: { currency: string; min: number; max: number; median: number; count: number } | null } | null;
  contact: EmailContactView | null;
  candidates?: { name: string; title: string; email: string; source: string; relationship: string; addressStatus: string }[];
};
const stageLabel: Record<ResearchStage, string> = {
  no_official_site: "未确认买家官网",
  awaiting_official_evidence: "官网品类待核对",
  category_observed: "官网已见相关品类，具体商品待核对",
  listing_observed: "官网已见相关商品",
};

function Link({ href, children }: { href: string; children: string }) {
  try {
    const u = new URL(href);
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password) return null;
    return <a href={u.href} target="_blank" rel="noopener noreferrer" className="font-medium text-teal-700 underline">{children}</a>;
  } catch { return null; }
}
const displayDate = (iso: string) => /^\d{4}-\d{2}-\d{2}T/.test(iso) ? iso.slice(0, 10) : "";

export default function LeadEvidence({ view, name, hasDraft }: { view: LeadEvidenceView; name?: string; hasDraft: boolean }) {
  const contact = view.contact;
  const stage = view.buyerResearch;
  const band = stage?.retailBand;
  return (
    <section aria-label="可核验客户卡" className="space-y-3 rounded-xl border border-neutral-200 p-3 text-xs leading-relaxed text-neutral-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">可核验客户卡</h3>
        {view.evidenceReady && <span className="rounded bg-teal-50 px-2 py-0.5 font-medium text-teal-800">证据齐全 · 仍需通过发送检查</span>}
      </div>
      <dl className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <dt className="font-semibold">负责人和工作邮箱</dt>
          <dd>{name || "尚无负责人姓名"}{contact?.address ? " · " + contact.address : ""}</dd>
          <dd>{view.autoContact ? "负责人和邮箱已核验" : contact?.coldRecipient?.reason || "待核对公司、岗位及邮箱归属"}</dd>
          {contact && <dd className="text-neutral-600">{contact.provider} · {view.autoContact ? "已通过逐地址验证" : contact.verification}</dd>}
          {contact?.sourceUrls.slice(0, 3).map((url, i) => <dd key={url}><Link href={url}>{"邮箱来源 " + (i + 1)}</Link></dd>)}
        </div>
        <div className="space-y-1">
          <dt className="font-semibold">买家官网与我方单品</dt>
          <dd>{stage ? stageLabel[stage.stage] : view.buyerUrl ? "有写信依据" : "待提取买家官网商品证据"}</dd>
          {stage?.categoryUrls.slice(0, 2).map((url, i) => <dd key={url}><Link href={url}>{"买家官网来源 " + (i + 1)}</Link></dd>)}
          {stage?.categories.length ? <dd>相关类别：{stage.categories.join("、")}</dd> : null}
          {band && <dd>买家公开零售价：{band.currency} {band.min}–{band.max}（{band.count} 个观测，不代表采购预算）</dd>}
          {view.buyerUrl && <dd><Link href={view.buyerUrl}>{view.demofeedBrand ? "查看买家商品原页" : "查看写信依据"}</Link>{view.buyerCapturedAt ? " · " + displayDate(view.buyerCapturedAt) : ""}</dd>}
          {view.buyerExcerpt && <dd className="line-clamp-3 text-neutral-600">{view.buyerExcerpt}</dd>}
          {view.demofeedBrand && <dd>{view.sku ? view.sku + (view.catalogPage ? " · V7.0 第 " + view.catalogPage + " 页" : "") : "暂无精确 SKU"} · {view.productVerified ? "KB-B、官网及当前正文已核对" : "未通过完整双源及草稿核对"}</dd>}
          {view.productUrl && <dd><Link href={view.productUrl}>查看 DemoFeed 商品页</Link></dd>}
        </div>
      </dl>
      {!!view.candidates?.length && <div className="border-t border-neutral-200 pt-2">
        <p className="font-semibold">待人工核对的候选人</p>
        <ul className="mt-1 space-y-1">{view.candidates.slice(0, 3).map((c, i) => (
          <li key={c.name + i}>{[c.name, c.title, c.email].filter(Boolean).join(" · ")} <Link href={c.source}>来源</Link></li>
        ))}</ul>
      </div>}
      {!view.evidenceReady && hasDraft && <p className="text-neutral-600">此卡不替代发送审核。可以在「待确认」查看邮件、补录正式依据或单独核验邮箱。</p>}
    </section>
  );
}
