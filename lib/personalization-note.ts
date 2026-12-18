/**
 * 开发信里“个性化说明”的存法（只给自己看，绝不发给客户）。纯函数，前后端都能用。
 * 库里存成：正文 + PERSONALIZATION_MARK + 说明；发送、评分、显示时用 splitPersonalization 拆开。
 */
export const PERSONALIZATION_MARK = "\n\n---\n个性化说明：";

// 用户编辑时把分隔线删了、多了空格，也要认得出内部说明（0057）
const LOOSE_NOTE = /\n[ \t]*-{3,}[ \t]*\n\s*个性化说明[:：]|\n\s*个性化说明[:：]/;

/** 把库里存的信拆成“发给客户的正文”和“只给自己看的个性化说明” */
export function splitPersonalization(text: string): { body: string; note: string } {
  const i = text.indexOf(PERSONALIZATION_MARK);
  if (i >= 0) return { body: text.slice(0, i).trim(), note: text.slice(i + PERSONALIZATION_MARK.length).trim() };
  const m = LOOSE_NOTE.exec(text);
  if (m) return { body: text.slice(0, m.index).trim(), note: text.slice(m.index + m[0].length).trim() };
  return { body: text.trim(), note: "" };
}

/** 真正发出去的正文：去掉个性化说明 */
export function outboundBody(text: string) {
  return splitPersonalization(text).body;
}

/** The editor shows the prose while the preview keeps the saved company footer. */
export function editableOutreachBody(text: string, signature?: string) {
  const body = outboundBody(text).replace(/\r\n/g, "\n");
  const footer = signature?.replace(/\r\n/g, "\n").trim();
  if (footer && body.endsWith("\n\n" + footer)) return body.slice(0, -footer.length).trimEnd();
  return body;
}

export function withPersonalization(body: string, note: string) {
  const clean = outboundBody(body);
  return note.trim() ? `${clean}${PERSONALIZATION_MARK}${note.trim()}` : clean;
}
