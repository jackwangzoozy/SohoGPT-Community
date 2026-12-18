import { notFound } from "next/navigation";
import { getDoc, listDocs } from "@/lib/docs";
import DocsLayout from "../DocsLayout";
import Markdown from "../Markdown";

export const dynamicParams = false;

export function generateStaticParams() {
  return listDocs().map((d) => ({ slug: d.slug }));
}

export default async function DocPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const doc = getDoc(slug);
  if (!doc) notFound();
  return (
    <DocsLayout docs={listDocs()} active={doc.slug}>
      <article>
        <Markdown source={doc.body} />
      </article>
    </DocsLayout>
  );
}
