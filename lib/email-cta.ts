import { stripOptOut } from "./email-closing";

export function isActionRequest(text: string) {
  return /[?？]|^(?:please\s+)?(?:reply|send|share|confirm|book|call|let me send)\b|\b(?:shall|may|can|could|would)\s+(?:i|we|you)\b/i.test(text);
}

/** 写信、人工草稿检查和质量审核共用。退订句不算行动请求。 */
export function actionRequests(text: string): string[] {
  return stripOptOut(String(text ?? ""))
    .replace(/？/g, "?").replace(/¿/g, "")
    .replace(/\s+/g, " ")
    .split(/(?<=[?。！？；])\s*|(?<=[.!])\s+/)
    .map(s => s.trim()).filter(Boolean)
    .filter(isActionRequest);
}
