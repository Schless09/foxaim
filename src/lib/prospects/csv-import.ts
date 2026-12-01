/**
 * CSV import pipeline (pure): parse -> map columns -> validate -> dedupe.
 * Persisting happens in the server action; this module has no I/O so it can be
 * unit-tested and reused for the in-browser preview.
 */
import Papa from "papaparse";
import { z } from "zod";
import { normalizeVariableKey } from "@/lib/personalization";
import { parseLinkedInProfileUrl } from "./linkedin-url";

export const STANDARD_FIELDS = ["first_name", "last_name", "linkedin_url", "company", "job_title", "email"] as const;
export type StandardField = (typeof STANDARD_FIELDS)[number];

/** column header -> standard field | "custom:<key>" | "ignore" */
export type ColumnMapping = Record<string, StandardField | `custom:${string}` | "ignore">;

export const MAX_IMPORT_ROWS = 10_000;

export type ParsedCsv = { headers: string[]; rows: Record<string, string>[]; parseErrors: string[] };

export function parseCsv(text: string): ParsedCsv {
  const result = Papa.parse<Record<string, string>>(text.replace(/^﻿/, ""), {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.trim(),
  });
  const headers = (result.meta.fields ?? []).filter((h) => h.length > 0);
  return {
    headers,
    rows: result.data.slice(0, MAX_IMPORT_ROWS),
    parseErrors: result.errors.slice(0, 20).map((e) => `Row ${(e.row ?? 0) + 2}: ${e.message}`),
  };
}

const HEADER_ALIASES: Record<StandardField, string[]> = {
  first_name: ["first name", "firstname", "first", "given name", "prenom", "prénom"],
  last_name: ["last name", "lastname", "last", "surname", "family name", "nom"],
  linkedin_url: ["linkedin", "linkedin url", "linkedin profile", "profile url", "linkedin_profile_url", "url", "profile"],
  company: ["company", "company name", "organization", "organisation", "account", "employer"],
  job_title: ["title", "job title", "position", "role", "headline", "jobtitle"],
  email: ["email", "email address", "e-mail", "mail", "work email"],
};

export function suggestMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  const used = new Set<StandardField>();
  for (const h of headers) {
    const norm = h.toLowerCase().replace(/[_-]+/g, " ").trim();
    const match = STANDARD_FIELDS.find(
      (f) => !used.has(f) && (norm === f.replace("_", " ") || HEADER_ALIASES[f].includes(norm)),
    );
    if (match) {
      mapping[h] = match;
      used.add(match);
    } else {
      const key = normalizeVariableKey(h);
      mapping[h] = key ? `custom:${key}` : "ignore";
    }
  }
  return mapping;
}

export type ImportCandidate = {
  first_name: string | null;
  last_name: string | null;
  linkedin_url: string;
  linkedin_url_normalized: string;
  public_identifier: string;
  company: string | null;
  job_title: string | null;
  email: string | null;
  custom: Record<string, string>;
};

export type RowError = { row: number; error: string };

export type ImportPlan = {
  valid: ImportCandidate[];
  errors: RowError[];
  duplicatesInFile: { row: number; linkedin_url: string }[];
  total: number;
};

const emailSchema = z.string().email();

function clean(v: string | undefined, max = 200): string | null {
  const t = (v ?? "").trim();
  return t ? t.slice(0, max) : null;
}

export function buildImportPlan(rows: Record<string, string>[], mapping: ColumnMapping): ImportPlan {
  const mappedFields = Object.values(mapping);
  if (!mappedFields.includes("linkedin_url")) {
    return { valid: [], errors: [{ row: 0, error: "Map a column to “LinkedIn URL” to import." }], duplicatesInFile: [], total: rows.length };
  }
  const valid: ImportCandidate[] = [];
  const errors: RowError[] = [];
  const duplicatesInFile: ImportPlan["duplicatesInFile"] = [];
  const seen = new Set<string>();

  rows.forEach((raw, idx) => {
    const rowNum = idx + 2; // header is row 1
    const out: ImportCandidate = {
      first_name: null, last_name: null, linkedin_url: "", linkedin_url_normalized: "", public_identifier: "",
      company: null, job_title: null, email: null, custom: {},
    };
    for (const [header, target] of Object.entries(mapping)) {
      const value = raw[header];
      if (target === "ignore") continue;
      if (target.startsWith("custom:")) {
        const key = target.slice(7);
        const c = clean(value, 1000);
        if (c && key) out.custom[key] = c;
        continue;
      }
      const f = target as StandardField;
      if (f === "linkedin_url") out.linkedin_url = (value ?? "").trim();
      else out[f] = clean(value);
    }

    const parsed = parseLinkedInProfileUrl(out.linkedin_url);
    if (!parsed.ok) {
      errors.push({ row: rowNum, error: `${parsed.error}${out.linkedin_url ? `: ${out.linkedin_url.slice(0, 80)}` : ""}` });
      return;
    }
    if (out.email && !emailSchema.safeParse(out.email).success) {
      errors.push({ row: rowNum, error: `Invalid email: ${out.email}` });
      return;
    }
    if (seen.has(parsed.normalized)) {
      duplicatesInFile.push({ row: rowNum, linkedin_url: parsed.normalized });
      return;
    }
    seen.add(parsed.normalized);
    out.linkedin_url_normalized = parsed.normalized;
    out.public_identifier = parsed.publicIdentifier;
    valid.push(out);
  });

  return { valid, errors, duplicatesInFile, total: rows.length };
}
