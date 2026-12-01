import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Markdown } from "@/components/docs/markdown";
import { DOCS } from "@/lib/docs";
import { loadDoc } from "@/lib/docs/load";

// Rendered at build time from /docs/*.md; unknown slugs 404.
export const dynamicParams = false;
export const generateStaticParams = () => DOCS.map((d) => ({ slug: d.slug }));

export async function generateMetadata({ params }: PageProps<"/docs/[slug]">): Promise<Metadata> {
  const doc = await loadDoc((await params).slug);
  return doc ? { title: `${doc.title} · Docs`, description: doc.description } : {};
}

export default async function DocPage({ params }: PageProps<"/docs/[slug]">) {
  const doc = await loadDoc((await params).slug);
  if (!doc) notFound();
  return (
    <div className="mx-auto flex max-w-6xl gap-12 px-4 py-10 sm:px-8">
      <article className="min-w-0 flex-1">
        <h1 className="text-3xl font-semibold tracking-tight">{doc.heading}</h1>
        <Markdown source={doc.body} />
      </article>
      {doc.toc.length > 0 && (
        <aside className="hidden w-56 shrink-0 lg:block">
          <nav aria-label="On this page" className="sticky top-20 text-sm">
            <p className="mb-2 font-medium">On this page</p>
            <ul className="space-y-1.5 border-l">
              {doc.toc.map((t) => (
                <li key={t.id}>
                  <a href={`#${t.id}`} className={`-ml-px block border-l border-transparent text-muted-foreground hover:border-foreground hover:text-foreground ${t.depth === 3 ? "pl-6" : "pl-3"}`}>
                    {t.text}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </aside>
      )}
    </div>
  );
}
