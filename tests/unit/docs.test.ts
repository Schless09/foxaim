import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS, extractToc, rewriteDocHref, splitTitle } from "@/lib/docs";
import { Markdown } from "@/components/docs/markdown";

const read = (file: string) => readFileSync(path.resolve(import.meta.dirname, "../../docs", file), "utf8");

describe("docs helpers", () => {
  it("builds a table of contents with GitHub-style ids, skipping code fences", () => {
    const md = "# Title\n\n## Setup with `OAuth`\n\n### Claude Code\n\n```bash\n## not a heading\n```\n\n## Setup with `OAuth`\n";
    expect(extractToc(md)).toEqual([
      { depth: 2, text: "Setup with OAuth", id: "setup-with-oauth" },
      { depth: 3, text: "Claude Code", id: "claude-code" },
      { depth: 2, text: "Setup with OAuth", id: "setup-with-oauth-1" },
    ]);
  });
  it("rewrites links between docs files to site routes", () => {
    expect(rewriteDocHref("mcp.md")).toBe("/docs/mcp");
    expect(rewriteDocHref("./api.md#errors")).toBe("/docs/api#errors");
    expect(rewriteDocHref("other.md")).toBe("other.md");
    expect(rewriteDocHref("https://example.com")).toBe("https://example.com");
  });
  it("splits the leading H1 from the body", () => {
    expect(splitTitle("# FoxAim API\n\nBody")).toEqual({ title: "FoxAim API", body: "Body" });
    expect(splitTitle("Intro\n# Late")).toEqual({ title: null, body: "Intro\n# Late" });
  });
});

describe.each(DOCS)("docs/$file renders", (doc) => {
  const { body } = splitTitle(read(doc.file));
  const html = renderToStaticMarkup(createElement(Markdown, { source: body }));
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));

  it("every contents entry points at a rendered heading", () => {
    const toc = extractToc(body);
    expect(toc.length).toBeGreaterThan(2);
    for (const t of toc) expect(ids, t.id).toContain(t.id);
  });

  it("internal links resolve and nothing renders raw HTML", () => {
    const routes = new Set(["/docs", ...DOCS.map((d) => `/docs/${d.slug}`)]);
    for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
      if (href.startsWith("/")) expect(routes, href).toContain(href.split("#")[0]);
      if (href.startsWith("#")) expect(ids, href).toContain(href.slice(1));
      expect(href).not.toMatch(/\.md(#|$)/);
    }
    expect(html).not.toContain("<script");
    expect(html).toContain("<table");
  });
});
