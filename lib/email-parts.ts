import { outboundBody } from "./personalization-note";
import { optOutIndex, stripOptOut } from "./email-closing";

const normal = (s: string) => s.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

/** 优先使用这封信保存的签名；旧信使用独立退订段之后的尾部，最后才猜短签名。 */
export function emailParts(text: string, sellerName = "", signatureText = "") {
  const body = normal(outboundBody(text));
  const saved = normal(signatureText);
  let prose = body, signature = "";
  if (saved && body.endsWith("\n\n" + saved)) {
    signature = saved;
    prose = body.slice(0, -saved.length).trim();
  } else {
    const paragraphs = body.split(/\n[ \t]*\n/);
    const at = paragraphs.findLastIndex(p => optOutIndex(p) !== null);
    if (at >= 0 && at < paragraphs.length - 1) {
      prose = paragraphs.slice(0, at + 1).join("\n\n");
      signature = paragraphs.slice(at + 1).join("\n\n");
    } else {
      const lines = body.split("\n");
      const company = sellerName.trim().toLowerCase();
      const at = company ? lines.findLastIndex(l => l.trim().toLowerCase() === company || (l.toLowerCase().includes(company) && !/[.!?。！？]$/.test(l.trim()))) : -1;
      if (at >= 0 && at >= lines.length - 8) {
        let start = at;
        while (start > 0 && lines[start - 1]!.trim() && !/[.!?。！？]$/.test(lines[start - 1]!.trim())) start--;
        signature = lines.slice(start).join("\n").trim();
        prose = lines.slice(0, start).join("\n").trim();
      }
    }
  }
  // 问候、退订和内部说明都不属于个性化正文。
  prose = prose.replace(/^(?:(?:hi|hello|dear|hola|bonjour|hallo|liebe[rs]?|ciao|gentile)\b[^\n]*|[^\n]{0,40}(?:您好|你好)[，,:：]?)\n+/i, "");
  return { prose: prose.trim(), signature, comparable: stripOptOut(prose).trim() };
}
