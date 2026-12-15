import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocsLayout } from "@/src/components/docs/docs-layout";
import { DocsMarkdown } from "@/src/components/docs/docs-markdown";
import { loadDocPage } from "@/src/lib/docs-content";
import { getDocsFlatNav } from "@/src/lib/docs-nav";

type Props = { params: Promise<{ slug?: string[] }> };

export async function generateStaticParams(): Promise<{ slug?: string[] }[]> {
  const flat = getDocsFlatNav();
  return [{ slug: undefined }, ...flat.map((item) => ({ slug: item.slug }))];
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug: segments } = await params;
  const slug = segments ?? [];
  const doc = await loadDocPage(slug);
  if (!doc) return { title: "Not found — Flux" };
  const title = doc.frontmatter.title ?? "Documentation";
  return {
    title: `${title} — Flux`,
    description: doc.frontmatter.description,
  };
}

export default async function DocsPage({ params }: Props) {
  const { slug: segments } = await params;
  const slug = segments ?? [];
  const doc = await loadDocPage(slug);
  if (!doc) notFound();

  return (
    <DocsLayout slug={slug}>
      <DocsMarkdown markdown={doc.body} />
    </DocsLayout>
  );
}
