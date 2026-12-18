import Link from "next/link";
import type { ReactNode } from "react";
import type { Doc } from "@/lib/docs";

export default function DocsLayout({ docs, active, children }: { docs: Doc[]; active?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-full">
      <nav className="hidden w-60 shrink-0 border-r border-neutral-200 bg-surface p-4 md:block" aria-label="使用指南">
        <p className="px-2 text-xs font-semibold text-neutral-400">使用指南</p>
        <ul className="mt-2 space-y-1">
          {docs.map((d) => (
            <li key={d.slug}>
              <Link href={`/docs/${d.slug}`}
                className={`block rounded-lg px-2.5 py-2 text-sm transition-colors ${active === d.slug ? "bg-teal-50 font-medium text-teal-800" : "text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900"}`}>
                {d.title}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <main className="min-w-0 flex-1 px-8 py-8">
        <div className="mx-auto max-w-3xl">{children}</div>
      </main>
    </div>
  );
}
