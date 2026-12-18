/** @jsxRuntime automatic */
/**
 * 极简 Markdown 渲染（任务 11）：直接生成 React 元素，不使用 innerHTML，天然防 XSS。
 * 支持：# 标题、段落、- / 1. 列表、> 引用、``` 代码块、| 表格 |、**粗体**、*斜体*、`代码`、[链接](url)。
 */
import type { ReactNode } from "react";

function inline(text: string, key = 0): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\)|\*[^*]+\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const k = `${key}-${i++}`;
    if (t.startsWith("**")) out.push(<strong key={k} className="font-semibold text-neutral-900">{t.slice(2, -2)}</strong>);
    else if (t.startsWith("`")) out.push(<code key={k} className="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[0.9em]">{t.slice(1, -1)}</code>);
    else if (t.startsWith("[")) {
      const lm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t)!;
      const href = lm[2]!;
      const safe = /^(https?:\/\/|\/|#)/.test(href) ? href : "#";
      out.push(<a key={k} href={safe} className="text-teal-700 underline" {...(safe.startsWith("http") ? { target: "_blank", rel: "noreferrer" } : {})}>{lm[1]}</a>);
    } else out.push(<em key={k}>{t.slice(1, -1)}</em>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export default function Markdown({ source }: { source: string }) {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i++]!);
      i++;
      blocks.push(<pre key={k++} className="overflow-x-auto rounded-lg bg-[#171717] p-4 text-xs leading-relaxed text-[#f5f5f5] dark:bg-black/40 dark:ring-1 dark:ring-neutral-200"><code>{code.join("\n")}</code></pre>);
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      const cls = level === 1 ? "text-2xl font-semibold text-neutral-900" : level === 2 ? "mt-8 text-lg font-semibold text-neutral-900" : "mt-6 text-base font-semibold text-neutral-900";
      const Tag = (`h${level}` as "h1" | "h2" | "h3");
      blocks.push(<Tag key={k++} className={cls}>{inline(h[2]!, k)}</Tag>);
      i++;
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.startsWith("|")) {
        const cells = lines[i]!.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      const [head, ...body] = rows;
      blocks.push(
        <div key={k++} className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            {head && <thead><tr>{head.map((c, j) => <th key={j} className="border-b bg-neutral-50 px-3 py-2 text-left font-medium text-neutral-700">{inline(c, j)}</th>)}</tr></thead>}
            <tbody>{body.map((r, ri) => <tr key={ri}>{r.map((c, j) => <td key={j} className="border-b px-3 py-2 align-top text-neutral-700">{inline(c, j)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^>\s?/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) q.push(lines[i++]!.replace(/^>\s?/, ""));
      blocks.push(<blockquote key={k++} className="border-l-4 border-teal-200 bg-teal-50/50 px-4 py-2 text-neutral-700">{inline(q.join(" "), k)}</blockquote>);
      continue;
    }
    const ul = /^\s*[-*]\s+/;
    const ol = /^\s*\d+\.\s+/;
    if (ul.test(line) || ol.test(line)) {
      const ordered = ol.test(line);
      const re = ordered ? ol : ul;
      const items: string[] = [];
      while (i < lines.length && re.test(lines[i]!)) items.push(lines[i++]!.replace(re, ""));
      const cls = `space-y-1 pl-5 text-neutral-700 ${ordered ? "list-decimal" : "list-disc"}`;
      const children = items.map((t, j) => <li key={j}>{inline(t, j)}</li>);
      blocks.push(ordered ? <ol key={k++} className={cls}>{children}</ol> : <ul key={k++} className={cls}>{children}</ul>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,3}\s|```|\||>|\s*[-*]\s|\s*\d+\.\s)/.test(lines[i]!)) para.push(lines[i++]!);
    blocks.push(<p key={k++} className="leading-7 text-neutral-700">{inline(para.join(" "), k)}</p>);
  }
  return <div className="space-y-4">{blocks}</div>;
}
