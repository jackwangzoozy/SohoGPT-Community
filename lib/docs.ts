/**
 * 文档中心（任务 11）：读取 content/docs/*.md（构建时静态生成）。
 * 文件头用简单的 frontmatter：title / summary。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Doc = { slug: string; title: string; summary: string; body: string };

const DIR = () => join(process.cwd(), "content", "docs");

function parse(file: string): Doc {
  const raw = readFileSync(join(DIR(), file), "utf8").replace(/\r\n/g, "\n");
  const slug = file.replace(/^\d+-/, "").replace(/\.md$/, "");
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  const meta: Record<string, string> = {};
  if (m) {
    for (const line of m[1]!.split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return { slug, title: meta.title ?? slug, summary: meta.summary ?? "", body: m ? raw.slice(m[0].length) : raw };
}

export function listDocs(): Doc[] {
  return readdirSync(DIR())
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map(parse);
}

export function getDoc(slug: string): Doc | undefined {
  return listDocs().find((d) => d.slug === slug);
}
