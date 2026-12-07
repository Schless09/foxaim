import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Bot, Code2 } from "lucide-react";
import { DOCS } from "@/lib/docs";

export const metadata: Metadata = {
  title: "Developer docs",
  description: "Connect AI assistants and scripts to Recruitcha GTM: MCP server and REST API.",
};

const ICONS = { mcp: Bot, api: Code2 } as const;

export default function DocsIndex() {
  return (
    <main className="mx-auto max-w-6xl px-4 py-14 sm:px-8">
      <h1 className="text-3xl font-semibold tracking-tight">Developer docs</h1>
      <p className="mt-2 max-w-2xl text-muted-foreground">
        Let Claude, Cursor, Codex or your own scripts read your Recruitcha GTM campaigns and add LinkedIn prospects to them.
      </p>
      <div className="mt-10 grid gap-4 sm:grid-cols-2">
        {DOCS.map((d) => {
          const Icon = ICONS[d.slug];
          return (
            <Link key={d.slug} href={`/docs/${d.slug}`} className="group rounded-xl border bg-card p-6 transition-colors hover:border-foreground/30">
              <div className="mb-4 grid size-10 place-items-center rounded-full bg-brand/10 text-brand">
                <Icon className="size-5" />
              </div>
              <h2 className="flex items-center gap-1.5 font-semibold">
                {d.title}
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">{d.description}</p>
            </Link>
          );
        })}
      </div>
    </main>
  );
}
