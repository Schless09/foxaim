/**
 * Keeps the public API / MCP in step with the app:
 *   - every server action is either exposed (an operation's `covers`) or listed
 *     in INTERNAL_ONLY with a reason
 *   - every operation is well-formed and documented
 * If this fails after you added a feature, see AGENTS.md ("Public API and MCP").
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/context", () => ({ ForbiddenError: class extends Error {}, AuthError: class extends Error {} }));
const { OPERATIONS, pathParams } = await import("@/lib/api/operations");
const { INTERNAL_ONLY } = await import("@/lib/api/internal-actions");
const { buildOpenApi } = await import("@/lib/api/openapi");
const { API_KEY_SCOPES } = await import("@/lib/db/types");

const ROOT = path.resolve(import.meta.dirname, "../..");
const SRC = path.join(ROOT, "src");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
  });
}

/** Exported server actions: `export const x = action(` or `export async function x` in "use server" files. */
function serverActions(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of walk(SRC)) {
    const src = readFileSync(file, "utf8");
    if (!/^\s*["']use server["']/.test(src)) continue;
    for (const m of src.matchAll(/^export (?:const (\w+)\s*=\s*action\(|async function (\w+))/gm)) {
      found.set(m[1] ?? m[2], path.relative(ROOT, file));
    }
  }
  return found;
}

describe("API coverage", () => {
  const actions = serverActions();
  const covered = new Map<string, string>();
  for (const op of OPERATIONS) for (const a of op.covers) covered.set(a, op.name);

  it("finds the app's server actions", () => {
    expect(actions.size).toBeGreaterThan(40);
  });

  it("every server action is exposed or explicitly internal", () => {
    const undecided = [...actions].filter(([name]) => !covered.has(name) && !INTERNAL_ONLY[name]).map(([name, file]) => `${name} (${file})`);
    expect(
      undecided,
      "New server action(s) without an API decision. Expose each through an operation in src/lib/api/operations.ts (list it in `covers`), or add it to INTERNAL_ONLY in src/lib/api/internal-actions.ts with a reason.",
    ).toEqual([]);
  });

  it("no action is both exposed and internal", () => {
    expect([...covered.keys()].filter((a) => INTERNAL_ONLY[a])).toEqual([]);
  });

  it("no stale names in covers or INTERNAL_ONLY", () => {
    expect([...covered.keys()].filter((a) => !actions.has(a)), "covers lists actions that don't exist").toEqual([]);
    expect(Object.keys(INTERNAL_ONLY).filter((a) => !actions.has(a)), "INTERNAL_ONLY lists actions that don't exist").toEqual([]);
  });

  it("every internal action has a real reason", () => {
    for (const [name, r] of Object.entries(INTERNAL_ONLY)) expect(r.reason.length, name).toBeGreaterThan(15);
  });
});

describe("operations registry", () => {
  it("has unique snake_case names and unique routes", () => {
    const names = OPERATIONS.map((o) => o.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]{2,63}$/);
    const routes = OPERATIONS.map((o) => `${o.method} ${o.path}`);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it.each(OPERATIONS.map((o) => [o.name, o] as const))("%s is well-formed", (_name, op) => {
    expect(op.path).toMatch(/^\/[a-z0-9_/{}-]*$/);
    for (const p of pathParams(op.path)) expect(Object.keys(op.input.shape), `path param ${p}`).toContain(p);
    expect(op.title.length).toBeGreaterThan(3);
    expect(op.description.length, "describe it for developers and AI assistants").toBeGreaterThan(60);
    if (op.scope) expect(API_KEY_SCOPES).toContain(op.scope);
    if (!op.annotations.readOnlyHint) expect(op.scope, "operations that change data need a scope").not.toBeNull();
    if (op.method === "GET") expect(op.annotations.readOnlyHint, "GET must be read-only").toBe(true);
  });

  it("generates an OpenAPI document with every operation", () => {
    const spec = buildOpenApi("https://foxaim.example");
    const ids = Object.values(spec.paths).flatMap((methods) => Object.values(methods).map((m) => (m as { operationId: string }).operationId));
    expect(ids.sort()).toEqual(OPERATIONS.map((o) => o.name).sort());
    expect(JSON.parse(JSON.stringify(spec)).openapi).toBe("3.1.0");
  });
});

describe("docs cover every operation", () => {
  const api = readFileSync(path.join(ROOT, "docs/api.md"), "utf8");
  const mcp = readFileSync(path.join(ROOT, "docs/mcp.md"), "utf8");
  const norm = (s: string) => s.replace(/\{[a-z_]+\}|:[a-z_]+/g, "{}");

  it.each(OPERATIONS.map((o) => [`${o.method} ${o.path}`, o] as const))("docs/api.md documents %s", (_route, op) => {
    expect(norm(api)).toContain(norm(`${op.method} /${op.path.replace(/^\//, "")}`));
  });

  it.each(OPERATIONS.filter((o) => o.mcp !== false).map((o) => [o.name] as const))("docs/mcp.md documents the %s tool", (name) => {
    expect(mcp).toContain(`\`${name}\``);
  });
});
