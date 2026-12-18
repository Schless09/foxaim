/**
 * Layoff events grouped by company for the Layoffs page: one WARN notice per
 * site means a company can have many rows, and layoffs.fyi may report the
 * same layoff too. Pure.
 */
import type { LayoffSource } from "./types";

export type LayoffRow = {
  id: string;
  source: LayoffSource;
  company: string;
  company_key: string;
  matched_company_id: string | null;
  announced_on: string;
  effective_on: string | null;
  employees: number | null;
  percent: number | null;
  kind: string | null;
  county: string | null;
  address: string | null;
  industry: string | null;
  bay_area: boolean | null;
  source_url: string | null;
  about: string | null;
};

export type LayoffGroup = {
  key: string;
  company: string;
  /** Most recent announcement. */
  latest: string;
  /** Earliest effective date still to come or most recent one (WARN). */
  effective: string | null;
  /** WARN headcounts summed across sites; else the largest reported count. */
  employees: number | null;
  percent: number | null;
  notices: number;
  places: string[];
  bayArea: boolean;
  industry: string | null;
  about: string | null;
  sources: { source: LayoffSource; url: string | null }[];
  matchedCompanyIds: string[];
};

/** "Los Angeles County" -> "Los Angeles"; the city from a WARN address ("1 DNA Way  South San Francisco CA 94080"). */
function placeOf(r: LayoffRow): string | null {
  const city = r.address?.match(/\s{2,}(.+?)\s+CA\s+\d{5}/)?.[1]?.trim();
  if (city) return city;
  return r.county ? r.county.replace(/\s+county\s*$/i, "") : null;
}

/** Industry text without its NAICS code ("51 Information" -> "Information"). */
const industryText = (s: string | null) => (s ? s.replace(/^\s*[\d-]+\s+/, "").trim() || null : null);

export function groupLayoffs(rows: LayoffRow[]): LayoffGroup[] {
  const by = new Map<string, LayoffRow[]>();
  for (const r of rows) by.set(r.company_key, [...(by.get(r.company_key) ?? []), r]);
  const groups: LayoffGroup[] = [];
  for (const [key, rs] of by) {
    const warn = rs.filter((r) => r.source === "ca_warn");
    const fyi = rs.filter((r) => r.source === "layoffs_fyi");
    const warnSum = warn.reduce((n, r) => n + (r.employees ?? 0), 0);
    const fyiMax = Math.max(0, ...fyi.map((r) => r.employees ?? 0));
    const effective = warn.map((r) => r.effective_on).filter((d): d is string => !!d).sort();
    const sources: LayoffGroup["sources"] = [];
    for (const src of ["ca_warn", "layoffs_fyi"] as const) {
      const first = rs.find((r) => r.source === src);
      if (first) sources.push({ source: src, url: rs.find((r) => r.source === src && r.source_url)?.source_url ?? null });
    }
    const latest = rs.map((r) => r.announced_on).sort().at(-1)!;
    const named = rs.find((r) => r.source === "layoffs_fyi") ?? rs[0];
    groups.push({
      key,
      company: named.company,
      latest,
      effective: effective.at(-1) ?? null,
      employees: Math.max(warnSum, fyiMax) || null,
      percent: Math.max(0, ...rs.map((r) => r.percent ?? 0)) || null,
      notices: warn.length,
      places: [...new Set(warn.map(placeOf).filter((p): p is string => !!p))],
      bayArea: rs.some((r) => r.bay_area),
      industry: industryText(rs.find((r) => r.industry)?.industry ?? null),
      about: rs.find((r) => r.about)?.about ?? null,
      sources,
      matchedCompanyIds: [...new Set(rs.map((r) => r.matched_company_id).filter((x): x is string => !!x))],
    });
  }
  return groups.sort((a, b) => b.latest.localeCompare(a.latest) || (b.employees ?? 0) - (a.employees ?? 0));
}
