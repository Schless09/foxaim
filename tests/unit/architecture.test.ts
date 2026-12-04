/**
 * Guards the "global sending protection" invariant: only the executor may call
 * LinkedIn-mutating Unipile methods, and the executor always claims first.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "../../src");
const MUTATING = /\.(sendInvitation|cancelInvitation|startChat|sendMessage|visitProfile|sendEmail)\s*\(/;
const ALLOWED = new Set(["lib/engine/executor.ts", "lib/unipile/client.ts", "lib/unipile/mock.ts"]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
  });
}

describe("architecture", () => {
  it("only the executor calls mutating Unipile methods (LinkedIn and email)", () => {
    const offenders = walk(SRC).filter((f) => !ALLOWED.has(path.relative(SRC, f)) && MUTATING.test(readFileSync(f, "utf8")));
    expect(offenders.map((f) => path.relative(SRC, f))).toEqual([]);
  });

  it("the executor claims through the safety gate before acting", () => {
    const src = readFileSync(path.join(SRC, "lib/engine/executor.ts"), "utf8");
    const claimAt = src.search(/await claimJob\(jobId[,)]/);
    const firstAction = src.search(MUTATING);
    expect(claimAt).toBeGreaterThan(-1);
    expect(claimAt).toBeLessThan(firstAction);
  });

  it("service-role client and secrets never reach client components", () => {
    const offenders = walk(SRC).filter((f) => {
      const s = readFileSync(f, "utf8");
      return /^["']use client["']/.test(s.trimStart()) && /(supabase\/admin|SUPABASE_SERVICE_ROLE_KEY|UNIPILE_API_KEY|lib\/env)/.test(s);
    });
    expect(offenders).toEqual([]);
  });

  it("server-only modules are marked server-only", () => {
    for (const f of ["lib/supabase/admin.ts", "lib/env.ts", "lib/unipile/index.ts", "lib/engine/executor.ts", "lib/sync/webhooks.ts"]) {
      expect(readFileSync(path.join(SRC, f), "utf8")).toContain('import "server-only"');
    }
  });
});
