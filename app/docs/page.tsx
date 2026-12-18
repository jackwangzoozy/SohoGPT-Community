import Link from "next/link";
import { listDocs } from "@/lib/docs";
import DocsLayout from "./DocsLayout";

export const dynamic = "force-static";

export default function DocsIndex() {
  const docs = listDocs();
  return (
    <DocsLayout docs={docs}>
      <h1 className="text-2xl font-semibold text-neutral-900">文档中心</h1>
      <p className="mt-2 text-sm text-neutral-500">从建公司、配邮箱，到托管跑单、看懂积分，常见操作都在这里。</p>
      <p className="mt-1 text-sm text-neutral-500">第一次用先看《快速开始》；想看全景和「为什么这么设计」，翻《使用手册》（随版本更新）。</p>
      <ul className="mt-6 grid gap-3 sm:grid-cols-2">
        {docs.map((d) => (
          <li key={d.slug}>
            <Link href={`/docs/${d.slug}`} className="block h-full rounded-xl border border-neutral-200 bg-surface p-4 shadow-sm transition hover:border-teal-400 hover:shadow-md">
              <p className="font-medium text-neutral-900">{d.title}</p>
              <p className="mt-1 text-sm text-neutral-500">{d.summary}</p>
            </Link>
          </li>
        ))}
      </ul>
    </DocsLayout>
  );
}
