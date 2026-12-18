import { splitPersonalization } from "@/lib/personalization-note";
import { cx } from "./ui";

/**
 * 显示一封开发信：上面是发给客户的正文，下面灰框是只给自己看的个性化说明（发送时自动去掉）。
 * 以前两段连在一起显示，看起来像说明也会发出去（0057）。
 */
export function MailSignatureImage({ id }: { id?: string }) {
  if (!id) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={`/api/files/${encodeURIComponent(id)}`} alt="邮件签名图片" className="mt-2 max-w-full h-auto" />;
}

export default function LetterBody({ text, signatureImageId, className }: { text: string; signatureImageId?: string; className?: string }) {
  const { body, note } = splitPersonalization(text);
  return (
    <>
      <div className={cx("whitespace-pre-wrap", className)}>{body || "（无正文）"}</div>
      <MailSignatureImage id={signatureImageId} />
      {note && (
        <aside className="mt-6 rounded-xl bg-neutral-50 px-4 py-3 text-[13px] leading-relaxed text-neutral-600 ring-1 ring-neutral-200 ring-inset">
          <p className="mb-1 text-xs font-medium text-neutral-500">个性化说明 · 只给你看，不会发给客户</p>
          <p className="whitespace-pre-wrap">{note}</p>
        </aside>
      )}
    </>
  );
}
