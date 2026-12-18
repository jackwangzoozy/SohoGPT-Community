"use client";

import { TriangleAlert } from "lucide-react";
import { Button, Modal } from "../components/ui";

export type QualityPrompt = { error: string; score: number; issues: string[] };

/** 质量分不达标时的二次确认：列出问题，由用户决定返回修改还是仍然发送。 */
export default function QualityConfirm({
  prompt,
  busy,
  onCancel,
  onConfirm,
}: {
  prompt: QualityPrompt | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open={Boolean(prompt)}
      onClose={onCancel}
      title={`这封信质量分 ${prompt?.score ?? ""}，确定要发吗？`}
      description={prompt?.error.replace(/确认仍要发送吗？$/, "")}
      footer={
        <>
          <Button onClick={onCancel}>返回修改</Button>
          <Button variant="primary" loading={busy} onClick={onConfirm}>仍然发送</Button>
        </>
      }
    >
      {prompt && prompt.issues.length > 0 && (
        <div className="space-y-2">
          <p className="flex items-center gap-1.5 text-xs font-medium text-neutral-700">
            <TriangleAlert className="size-3.5 text-amber-600" aria-hidden />
            系统发现的问题（仅供参考，发不发由你决定）
          </p>
          <ul className="space-y-1.5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-neutral-800">
            {prompt.issues.map((it) => (
              <li key={it} className="leading-relaxed">· {it}</li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}
