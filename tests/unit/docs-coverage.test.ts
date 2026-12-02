/**
 * Keeps the internal docs (docs/*.md besides the public api.md and mcp.md) in
 * step with the code. Each check fails when the code gains something the docs
 * never mention: a migration, table, env var, npm script, page, cron job or
 * lib module. If this fails, update the doc named in the message; see
 * "Keeping docs current" in AGENTS.md.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const doc = (name: string) => read(`docs/${name}`);
const allDocs = () =>
  [read("README.md"), ...readdirSync(path.join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map(doc)].join("\n");
const mentions = (text: string, word: string) => new RegExp(`(^|[^\\w-])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`, "m").test(text);
const missing = (text: string, words: string[]) => words.filter((w) => !mentions(text, w));

const migrations = () => readdirSync(path.join(ROOT, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort();

describe("internal docs cover the code", () => {
  it("DATABASE.md lists every migration", () => {
    expect(missing(doc("DATABASE.md"), migrations()), "add these to the Migrations table in docs/DATABASE.md").toEqual([]);
  });

  it("DATABASE.md mentions every table and view", () => {
    const sql = migrations().map((f) => read(`supabase/migrations/${f}`)).join("\n");
    const names = [...sql.matchAll(/create (?:table|(?:or replace )?view) (?:if not exists )?public\.(\w+)/gi)].map((m) => m[1]);
    expect(missing(doc("DATABASE.md"), [...new Set(names)]), "describe these in docs/DATABASE.md").toEqual([]);
  });

  it("DEVELOPMENT.md documents every environment variable", () => {
    const fromSchema = [...read("src/lib/env.ts").matchAll(/^\s+([A-Z][A-Z0-9_]+): z\./gm)].map((m) => m[1]);
    const fromExample = [...read(".env.example").matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);
    const vars = [...new Set([...fromSchema, ...fromExample])];
    expect(vars.length).toBeGreaterThan(5);
    expect(missing(doc("DEVELOPMENT.md"), vars), "add these to the env var table in docs/DEVELOPMENT.md").toEqual([]);
  });

  it("every npm script is documented", () => {
    const scripts = Object.keys(JSON.parse(read("package.json")).scripts as Record<string, string>);
    expect(missing(allDocs(), scripts), "document these npm scripts (usually docs/DEVELOPMENT.md)").toEqual([]);
  });

  it("PRODUCT.md lists every app page", () => {
    const base = path.join(ROOT, "src/app/(app)");
    const routes: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = path.join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (f === "page.tsx") {
          const route = "/" + path.relative(base, dir).split(path.sep).filter((s) => !/^\(.*\)$/.test(s)).join("/");
          if (!route.includes("[")) routes.push(route);
        }
      }
    };
    walk(base);
    expect(routes.length).toBeGreaterThan(5);
    expect(missing(doc("PRODUCT.md"), routes), "add these routes to the Pages table in docs/PRODUCT.md").toEqual([]);
  });

  it("ARCHITECTURE.md lists every cron job and lib module", () => {
    const arch = doc("ARCHITECTURE.md");
    const crons = (JSON.parse(read("vercel.json")).crons as { path: string }[]).map((c) => c.path);
    expect(missing(arch, crons), "add these to Background work in docs/ARCHITECTURE.md").toEqual([]);
    const lib = path.join(ROOT, "src/lib");
    const modules = readdirSync(lib)
      .filter((f) => statSync(path.join(lib, f)).isDirectory() || (f.endsWith(".ts") && !f.endsWith(".test.ts")))
      .map((f) => `lib/${f.replace(/\.ts$/, "")}`)
      .filter((m) => !["lib/utils"].includes(m));
    const archNoExt = arch.replace(/(lib\/[\w-]+)\.ts/g, "$1");
    expect(missing(archNoExt, modules), "add these to Code layout in docs/ARCHITECTURE.md").toEqual([]);
  });

  it("docs only link to files that exist", () => {
    const files = ["README.md", "CLAUDE.md", ...readdirSync(path.join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];
    const broken: string[] = [];
    for (const f of files) {
      for (const [, href] of read(f).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
        if (/^[a-z]+:/i.test(href)) continue;
        if (!existsSync(path.join(ROOT, path.dirname(f), href))) broken.push(`${f} -> ${href}`);
      }
    }
    expect(broken).toEqual([]);
  });
});
