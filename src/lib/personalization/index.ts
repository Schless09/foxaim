/**
 * Personalization variables: {{first_name}}, {{last_name}}, {{company}},
 * {{job_title}}, {{linkedin_url}} and any custom CSV field {{custom_key}}.
 *
 * Messages are never sent with unresolved variables: `renderMessage` reports
 * missing variables and the caller decides (skip prospect or use fallbacks).
 */
import { renderSpintax, seedFromString, seededRandom, validateSpintax, type Random } from "@/lib/spintax";

export const STANDARD_VARIABLES = ["first_name", "last_name", "company", "job_title", "linkedin_url"] as const;
export type StandardVariable = (typeof STANDARD_VARIABLES)[number];

const VAR_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export type ProspectVariables = {
  first_name?: string | null;
  last_name?: string | null;
  company?: string | null;
  job_title?: string | null;
  linkedin_url?: string | null;
  custom?: Record<string, string | null | undefined>;
};

export function extractVariables(template: string): string[] {
  const found = new Set<string>();
  for (const m of template.matchAll(VAR_RE)) found.add(m[1].toLowerCase());
  return [...found];
}

export function normalizeVariableKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
}

function lookup(vars: ProspectVariables, key: string): string | undefined {
  const k = key.toLowerCase();
  const std = (vars as Record<string, unknown>)[k];
  const value = typeof std === "string" ? std : vars.custom?.[k];
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : undefined;
}

export type RenderOptions = {
  /** Values used when a variable is empty (only applied when policy = "fallback"). */
  fallbacks?: Record<string, string>;
  policy?: "skip" | "fallback";
  random?: Random;
  /** Deterministic seed (e.g. campaign_prospect_id + step_id) */
  seed?: string;
};

export type RenderResult =
  | { ok: true; text: string; usedFallbacks: string[] }
  | { ok: false; reason: "missing_variables"; missing: string[] }
  | { ok: false; reason: "invalid_spintax"; errors: string[] };

/**
 * Spintax is resolved FIRST, then variables, so `{SPIN}Hi {{first_name}}|Hey{ENDSPIN}`
 * only requires first_name when that option is chosen.
 */
export function renderMessage(template: string, vars: ProspectVariables, opts: RenderOptions = {}): RenderResult {
  const validation = validateSpintax(template);
  if (!validation.valid) {
    return { ok: false, reason: "invalid_spintax", errors: validation.errors.map((e) => e.message) };
  }
  const random = opts.random ?? (opts.seed ? seededRandom(seedFromString(opts.seed)) : Math.random);
  const spun = renderSpintax(template, random);

  const missing: string[] = [];
  const usedFallbacks: string[] = [];
  const text = spun.replace(VAR_RE, (_m, rawKey: string) => {
    const key = rawKey.toLowerCase();
    const value = lookup(vars, key);
    if (value !== undefined) return value;
    const fb = opts.policy === "fallback" ? opts.fallbacks?.[key] : undefined;
    if (fb !== undefined && fb.trim().length > 0) {
      usedFallbacks.push(key);
      return fb.trim();
    }
    missing.push(key);
    return "";
  });

  if (missing.length > 0) return { ok: false, reason: "missing_variables", missing: [...new Set(missing)] };
  return { ok: true, text: text, usedFallbacks: [...new Set(usedFallbacks)] };
}

/** Which variables does a template reference that are absent for a given prospect? */
export function missingVariablesFor(template: string, vars: ProspectVariables): string[] {
  return extractVariables(template).filter((k) => lookup(vars, k) === undefined);
}

export const SAMPLE_PROSPECT: ProspectVariables = {
  first_name: "Alex",
  last_name: "Morgan",
  company: "Northwind",
  job_title: "Head of Growth",
  linkedin_url: "https://www.linkedin.com/in/alex-morgan",
  custom: {},
};
