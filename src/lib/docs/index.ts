/**
 * Public documentation. The Markdown files in /docs are the single source of
 * truth: they're rendered at build time into /docs/<slug> and stay readable on
 * GitHub. Pure helpers live here; file reading is in ./load.ts.
 */
import GithubSlugger from "github-slugger";

export const DOCS = [
  {
    slug: "mcp",
    file: "mcp.md",
    title: "MCP server",
    description: "Connect Claude, Cursor, Codex and other AI assistants to Recruitcha GTM with one click or an API key.",
  },
  {
    slug: "api",
    file: "api.md",
    title: "REST API",
    description: "Read campaigns and add LinkedIn prospects from scripts and automation tools.",
  },
] as const;

export type DocSlug = (typeof DOCS)[number]["slug"];
export const docBySlug = (slug: string) => DOCS.find((d) => d.slug === slug);

export type TocItem = { depth: 2 | 3; text: string; id: string };

/** Strips inline Markdown so heading text matches what's rendered. */
export function plainHeading(raw: string): string {
  return raw
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, "$1")
    .trim();
}

/** ## and ### headings (outside code fences), with GitHub-style ids. */
export function extractToc(markdown: string): TocItem[] {
  const slugger = new GithubSlugger();
  const items: TocItem[] = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const text = plainHeading(m[2]);
    const id = slugger.slug(text);
    if (m[1].length >= 2) items.push({ depth: m[1].length as 2 | 3, text, id });
  }
  return items;
}

/** Links between docs files ("mcp.md", "api.md#errors") become site routes. */
export function rewriteDocHref(href: string | undefined): string | undefined {
  if (!href) return href;
  const m = /^(?:\.\/)?([a-z0-9-]+)\.md(#.*)?$/i.exec(href);
  if (!m) return href;
  const doc = DOCS.find((d) => d.file === `${m[1]}.md`);
  return doc ? `/docs/${doc.slug}${m[2] ?? ""}` : href;
}

/** First H1 and the body without it (the page renders its own title). */
export function splitTitle(markdown: string): { title: string | null; body: string } {
  const m = /^#\s+(.+)\n+/m.exec(markdown);
  if (!m || markdown.slice(0, m.index).trim()) return { title: null, body: markdown };
  return { title: plainHeading(m[1]), body: markdown.slice(m.index + m[0].length) };
}
